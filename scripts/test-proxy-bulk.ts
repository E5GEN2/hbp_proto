// Pure rules: bulk actions on the admin Proxies list, the plans a client may
// buy (audit PUR-03) and the checkout auto-renew preset (audit PUR-02).
import {
  PROXY_BULK_KINDS, PROXY_BULK_MAX, proxyBulkEligible, checkProxyBulkInput, proxyBulkSummary, proxyPageSize,
  PROXY_BULK_NEEDS_REASON, proxyBulkChunks, type ProxyBulkKind,
} from '../src/lib/proxy-bulk';
import { planOpenToClients, autoExtendChoiceFromUrl } from '../src/lib/checkout-policy';

let pass = 0, fail = 0;
function eq(label: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++; else { fail++; console.error(`✗ ${label}\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`); }
}
const thrown = (fn: () => unknown) => { try { fn(); return null; } catch (e) { return (e as Error).message; } };

// ── eligibility: every status against every action ──
const STATUSES = ['AVAILABLE', 'ASSIGNED', 'PROVISIONING', 'FAULTY', 'MAINTENANCE', 'RELEASED'];
const table: Record<ProxyBulkKind, string[]> = {
  returnToPool: ['RELEASED'],
  markHealthy: ['FAULTY'],
  maintenanceOn: ['AVAILABLE', 'ASSIGNED'],
  maintenanceOff: ['MAINTENANCE'],
  release: ['ASSIGNED', 'FAULTY'],
  markFaulty: ['AVAILABLE', 'ASSIGNED', 'PROVISIONING', 'MAINTENANCE', 'RELEASED'],
  delete: ['AVAILABLE', 'FAULTY', 'MAINTENANCE', 'RELEASED'],
};
for (const kind of PROXY_BULK_KINDS) {
  eq(`${kind}: statuses it applies to (no order attached)`, STATUSES.filter(st => proxyBulkEligible(kind, { id: 'P', status: st, currentOrderId: null })), table[kind]);
}
eq('delete: never a proxy attached to an order, whatever its status', STATUSES.filter(st => proxyBulkEligible('delete', { id: 'P', status: st, currentOrderId: 'ORD-1' })), []);
eq('maintenance on: an attached ASSIGNED proxy is allowed', proxyBulkEligible('maintenanceOn', { id: 'P', status: 'ASSIGNED', currentOrderId: 'ORD-1' }), true);
eq('reason needed for exactly: mark faulty, delete', PROXY_BULK_KINDS.filter(k => PROXY_BULK_NEEDS_REASON[k]), ['markFaulty', 'delete']);

// ── input check of the server action ──
eq('good input', checkProxyBulkInput('delete', ['PXY-1', ' PXY-2 ', 'PXY-1'], '  retired modems '), { kind: 'delete', ids: ['PXY-1', 'PXY-2'], reason: 'retired modems' });
eq('unknown action', thrown(() => checkProxyBulkInput('dropAll', ['PXY-1'], 'x')), 'Unknown bulk action');
eq('prototype key is not an action', thrown(() => checkProxyBulkInput('constructor', ['PXY-1'], 'x')), 'Unknown bulk action');
eq('ids not an array', thrown(() => checkProxyBulkInput('release', 'PXY-1', '')), 'Bad proxy list');
eq('non-string id', thrown(() => checkProxyBulkInput('release', ['PXY-1', 7], '')), 'Bad proxy list');
eq('blank id', thrown(() => checkProxyBulkInput('release', ['  '], '')), 'Bad proxy list');
eq('empty list', thrown(() => checkProxyBulkInput('release', [], '')), 'No proxies selected');
eq('too many', thrown(() => checkProxyBulkInput('release', Array.from({ length: PROXY_BULK_MAX + 1 }, (_, i) => `PXY-${i}`), '')), `At most ${PROXY_BULK_MAX} proxies per bulk action`);
eq('exactly the maximum is fine', checkProxyBulkInput('release', Array.from({ length: PROXY_BULK_MAX }, (_, i) => `PXY-${i}`), undefined).ids.length, PROXY_BULK_MAX);
eq('delete without a reason', thrown(() => checkProxyBulkInput('delete', ['PXY-1'], '   ')), 'A reason is required');
eq('mark faulty without a reason', thrown(() => checkProxyBulkInput('markFaulty', ['PXY-1'], undefined)), 'A reason is required');
eq('release needs no reason', checkProxyBulkInput('release', ['PXY-1'], undefined).reason, '');
eq('reason is capped', checkProxyBulkInput('delete', ['PXY-1'], 'x'.repeat(900)).reason.length, 500);

eq('summary, all done', proxyBulkSummary('delete', { ok: ['a', 'b'], failed: [] }), 'Deleted · 2/2 done');
eq('summary, some refused', proxyBulkSummary('release', { ok: ['a'], failed: [{ id: 'b', error: 'x' }] }), 'Released · 1/2 done · 1 not done');

const hundred = Array.from({ length: 100 }, (_, i) => `PXY-${i}`);
eq('chunks: 100 rows → 5 calls of 20', proxyBulkChunks(hundred).map(c => c.length), [20, 20, 20, 20, 20]);
eq('chunks: 41 rows → 20, 20, 1', proxyBulkChunks(hundred.slice(0, 41)).map(c => c.length), [20, 20, 1]);
eq('chunks: keep every id once, in order', proxyBulkChunks(hundred).flat(), hundred);
eq('chunks: empty', proxyBulkChunks([]), []);

eq('page size: default, allowed, junk', [proxyPageSize(undefined), proxyPageSize('50'), proxyPageSize('100'), proxyPageSize('1000'), proxyPageSize('abc'), proxyPageSize('-5')], [12, 50, 100, 12, 12, 12]);

// ── PUR-03: plans a client may buy ──
const live = new Set(['New York', 'Texas']);
const plan = { active: true, deletedAt: null as Date | null, visibility: 'PUBLIC', region: 'Texas' };
eq('public, active, live region', planOpenToClients(plan, live), true);
eq('INTERNAL plan is refused', planOpenToClients({ ...plan, visibility: 'INTERNAL' }, live), false);
eq('removed location is refused', planOpenToClients({ ...plan, region: 'Ohio' }, live), false);
eq('disabled plan', planOpenToClients({ ...plan, active: false }, live), false);
eq('deleted plan', planOpenToClients({ ...plan, deletedAt: new Date() }, live), false);
eq('missing plan', planOpenToClients(null, live), false);
eq('no live regions at all', planOpenToClients(plan, new Set()), false);

// ── PUR-02: the auto-renew preset ──
eq('URL choice', [autoExtendChoiceFromUrl('1'), autoExtendChoiceFromUrl('0')], [true, false]);
eq('no choice → plan default applies', [autoExtendChoiceFromUrl(undefined), autoExtendChoiceFromUrl(''), autoExtendChoiceFromUrl('true'), autoExtendChoiceFromUrl('yes')], [null, null, null, null]);

console.log(`proxy bulk + checkout rules: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
