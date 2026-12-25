// Standalone unit test for the credential-reset rules (lib/upstream/reset-rules.ts)
// and the Xgodo driver against a stubbed fetch. Run: npx tsx scripts/test-upstream-reset.ts
import {
  xgodoRef, xgodoLinkId, xgodoRotateUrl, nextResetStep, RESET_STEPS, RESET_DONE,
  releasedProxyData, resetDoneData, resetDue, resetState, RESET_FAST_ATTEMPTS, RESET_FAST_MS, RESET_SLOW_MS,
  resetLeased, resetQueueWhere, needsResetBeforePool, manualOptions, xgodoLinkShapeError,
  RESET_LEASE_MS, RESET_RUN_BUDGET_MS, RESET_BATCH_BUDGET_MS,
} from '../src/lib/upstream/reset-rules';
type R = Record<string, unknown>;
import * as X from '../src/lib/upstream/xgodo';
import { proxyBulkEligible, proxyBulkSummary } from '../src/lib/proxy-bulk';
import { shouldRemindResets, formatResetReminder, RESET_REMINDER_MS } from '../src/lib/sweep-guard';
import { passwordHash } from '../src/lib/upstream/release';

let pass = 0, fail = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++; else { fail++; console.error(`FAIL ${name}\n  got:  ${JSON.stringify(got)}\n  want: ${JSON.stringify(want)}`); }
};

const LINK = 'a'.repeat(24);
// ── which proxies the API can reset ────────────────────────────────────────
eq('link id from a rotation URL', xgodoLinkId(`https://xgodo.com/ip-rotate/${LINK}`), LINK);
eq('trailing slash is fine', xgodoLinkId(`https://xgodo.com/ip-rotate/${LINK}/`), LINK);
eq('http is refused', xgodoLinkId(`http://xgodo.com/ip-rotate/${LINK}`), null);
eq('another host is refused', xgodoLinkId(`https://xgodo.com.evil.io/ip-rotate/${LINK}`), null);
eq('another path is refused', xgodoLinkId(`https://xgodo.com/x/ip-rotate/${LINK}`), null);
eq('a short id is refused', xgodoLinkId('https://xgodo.com/ip-rotate/abc'), null);
eq('not a URL', xgodoLinkId('rotate me'), null);
eq('no URL', xgodoLinkId(null), null);
eq('url round trip', xgodoLinkId(xgodoRotateUrl(LINK)), LINK);
eq('Xgodo proxy with a link', xgodoRef({ username: 'abcd12345678', rotationUrl: `https://xgodo.com/ip-rotate/${LINK}` }), { connectionId: 'abcd12345678', linkId: LINK });
eq('Xgodo proxy without a link', xgodoRef({ username: 'abcd12345678', rotationUrl: null }), { connectionId: 'abcd12345678', linkId: null });
eq('another login shape → manual', xgodoRef({ username: 'user_1', rotationUrl: null }), null);
eq('Xgodo login with a foreign link → manual', xgodoRef({ username: 'abcd12345678', rotationUrl: 'https://iproxy.online/api-rt/changeip/x/y' }), null);

// ── step order ─────────────────────────────────────────────────────────────
eq('steps in order', [0, 1, 2].map(nextResetStep), ['password', 'link', 'cut']);
eq('nothing after the last', [nextResetStep(RESET_DONE), nextResetStep(9), nextResetStep(-1)], [null, null, null]);
eq('the password changes before the sessions are cut (else the old password re-opens them)', RESET_STEPS.indexOf('password') < RESET_STEPS.indexOf('cut'), true);
eq('the cut goes through the NEW link: link before cut, cut is last', [RESET_STEPS.indexOf('link') < RESET_STEPS.indexOf('cut'), RESET_STEPS[RESET_STEPS.length - 1]], [true, 'cut']);
eq('three provider steps', RESET_DONE, 3);

// ── what a release writes ──────────────────────────────────────────────────
const now = new Date('2026-12-26T10:00:00Z');
const off = releasedProxyData(now, false, true)!;
eq('switch off: back to the pool at once, as before', [off.status, off.health, off.currentOrderId, 'upstreamResetPending' in off], ['AVAILABLE', 'HEALTHY', null, false]);
eq('switch off, not a pool path: caller keeps its own write', releasedProxyData(now, false, false), null);
const on = releasedProxyData(now, true, true)!;
eq('switch on: parked, never AVAILABLE', [on.status, (on as R).upstreamResetPending, (on as R).upstreamResetReturn, (on as R).upstreamResetStep], ['RELEASED', true, true, 0]);
eq('switch on: no reset markers before the reset happened', ['securityResetAt', 'passwordRotatedAt', 'ipRotatedAt'].some(k => k in on), false);
eq('switch on, admin path: stays released after', (releasedProxyData(now, true, false) as R).upstreamResetReturn, false);
eq('a new release restarts the step count and clears the old error', [(on as R).upstreamResetAttempts, (on as R).upstreamResetError, (on as R).upstreamResetClaimedAt], [0, null, null]);
const doneToPool = resetDoneData(now, true), doneStay = resetDoneData(now, false);
eq('done → pool', [(doneToPool as R).status, doneToPool.upstreamResetPending, doneToPool.securityResetAt], ['AVAILABLE', false, now]);
eq('done → stays', ['status' in doneStay, doneStay.upstreamResetPending], [false, false]);

// ── retry pace ─────────────────────────────────────────────────────────────
const t = now.getTime();
eq('never tried → due', resetDue({ upstreamResetAttempts: 0, upstreamResetClaimedAt: null }, t), true);
eq('tried a moment ago → not due (also the in-flight lock)', resetDue({ upstreamResetAttempts: 1, upstreamResetClaimedAt: new Date(t - 30_000) }, t), false);
eq('fast phase: due on the next 5-minute run', resetDue({ upstreamResetAttempts: 3, upstreamResetClaimedAt: new Date(t - 5 * 60_000) }, t), true);
eq('fast phase boundary', resetDue({ upstreamResetAttempts: 3, upstreamResetClaimedAt: new Date(t - RESET_FAST_MS + 1) }, t), false);
eq('slow phase: not due after 5 minutes', resetDue({ upstreamResetAttempts: RESET_FAST_ATTEMPTS, upstreamResetClaimedAt: new Date(t - 5 * 60_000) }, t), false);
eq('slow phase: due after an hour', resetDue({ upstreamResetAttempts: RESET_FAST_ATTEMPTS, upstreamResetClaimedAt: new Date(t - RESET_SLOW_MS) }, t), true);

// ── lease, time budgets, queue filter ──────────────────────────────────────
eq('never claimed → no lease', resetLeased({ upstreamResetClaimedAt: null, upstreamResetError: null }, t), false);
eq('claimed a minute ago, no result yet → leased (Retry and Confirm must wait)', resetLeased({ upstreamResetClaimedAt: new Date(t - 60_000), upstreamResetError: null }, t), true);
eq('the run failed → it let go at once', resetLeased({ upstreamResetClaimedAt: new Date(t - 60_000), upstreamResetError: 'HTTP 502' }, t), false);
eq('a run that died without a word → lease runs out', resetLeased({ upstreamResetClaimedAt: new Date(t - RESET_LEASE_MS), upstreamResetError: null }, t), false);
eq('one run ends inside its lease; the lease ends before the next retry; the step fits in a sweep', [RESET_RUN_BUDGET_MS < RESET_LEASE_MS, RESET_LEASE_MS < RESET_FAST_MS, RESET_BATCH_BUDGET_MS < 5 * 60_000], [true, true, true]);
const qw = resetQueueWhere(t);
eq('queue: only pending rows the system may retry', [qw.upstreamResetPending, qw.upstreamResetManual], [true, false]);
eq('queue: never tried, or due at the fast pace, or due at the slow pace', [
  qw.OR[0], qw.OR[1].upstreamResetAttempts, (qw.OR[1].upstreamResetClaimedAt as { lte: Date }).lte.getTime(),
  qw.OR[2].upstreamResetAttempts, (qw.OR[2].upstreamResetClaimedAt as { lte: Date }).lte.getTime(),
], [{ upstreamResetClaimedAt: null }, { lt: RESET_FAST_ATTEMPTS }, t - RESET_FAST_MS, { gte: RESET_FAST_ATTEMPTS }, t - RESET_SLOW_MS]);

// ── return to pool of a proxy released before the reset existed ────────────
const rel = new Date('2026-12-20T10:00:00Z');
eq('never served a client → no reset needed', needsResetBeforePool(null, null), false);
eq('served, never reset → reset first', needsResetBeforePool(rel, null), true);
eq('marker stamped at the release itself (old behaviour) is not a reset', needsResetBeforePool(rel, rel), true);
eq('reset before the last rental → reset first', needsResetBeforePool(rel, new Date(rel.getTime() - 1)), true);
eq('reset after the last rental → may return', needsResetBeforePool(rel, new Date(rel.getTime() + 1)), false);

// ── what an admin may do by hand ───────────────────────────────────────────
eq('not an Xgodo proxy → the admin closes it; no override needed', manualOptions({ xgodo: false, canRun: false, step: 0, hasLink: true }), { close: true, handover: false, override: false });
eq('Xgodo, untouched, token set → admin may change the password, system does the rest; override exists', manualOptions({ xgodo: true, canRun: true, step: 0, hasLink: true }), { close: false, handover: true, override: true });
eq('Xgodo, system already changed the password → no handover (nothing to change by hand)', [1, 2].map(step => manualOptions({ xgodo: true, canRun: true, step, hasLink: true }).handover), [false, false]);
eq('Xgodo is NEVER a plain close — whatever the token state (a detached proxy must not reach the pool by a click)', [0, 1, 2].flatMap(step => [true, false].map(canRun => manualOptions({ xgodo: true, canRun, step, hasLink: true }).close)), Array(6).fill(false));
eq('Xgodo without a rotation link → no handover (the system could not do the rest), override stays', manualOptions({ xgodo: true, canRun: true, step: 0, hasLink: false }), { close: false, handover: false, override: true });
eq('Xgodo without a token → only the override (stays released)', manualOptions({ xgodo: true, canRun: false, step: 2, hasLink: true }), { close: false, handover: false, override: true });
eq('the system already worked on it, then an Edit made it look non-Xgodo → still no plain close, no handover', [1, 2].map(step => manualOptions({ xgodo: false, canRun: false, step, hasLink: true })), Array(2).fill({ close: false, handover: false, override: true }));

// ── a rotation link that would silently unlink the proxy ───────────────────
eq('canonical link ok', xgodoLinkShapeError(`https://xgodo.com/ip-rotate/${LINK}`), null);
eq('another provider ok', xgodoLinkShapeError('https://other.example/rot/6'), null);
eq('empty ok', xgodoLinkShapeError(null), null);
eq('http / www / query / short id at Xgodo → refused', ['http://xgodo.com/ip-rotate/' + LINK, 'https://www.xgodo.com/ip-rotate/' + LINK, 'https://xgodo.com/ip-rotate/abc', 'https://xgodo.com/x/' + LINK].map(u => !!xgodoLinkShapeError(u)), [true, true, true, true]);

// ── the reminder for proxies that wait for a person ────────────────────────
eq('nobody waits → no reminder', shouldRemindResets(null, [], t), false);
eq('first one → at once', shouldRemindResets(null, ['A'], t), true);
eq('same proxies, 10 minutes later → quiet', shouldRemindResets({ ids: ['A', 'B'], at: t - 600_000 }, ['B', 'A'], t), false);
eq('a new proxy → at once', shouldRemindResets({ ids: ['A', 'B'], at: t - 600_000 }, ['A', 'B', 'C'], t), true);
eq('fewer → quiet', shouldRemindResets({ ids: ['A', 'B'], at: t - 600_000 }, ['A'], t), false);
eq('four closed, three NEW ones stuck (the number is lower, the proxies are new) → at once', shouldRemindResets({ ids: ['A', 'B', 'C', 'D', 'E'], at: t - 600_000 }, ['A', 'X', 'Y', 'Z'], t), true);
eq('still waiting after the interval → again', shouldRemindResets({ ids: ['A'], at: t - RESET_REMINDER_MS }, ['A'], t), true);
const rem = formatResetReminder(['PXY-1', 'PXY-2'], ['PXY-7', 'PXY-8', 'PXY-9']);
eq('reminder names both causes, never says "retried"', [/2 proxies wait for an admin/.test(rem), /3 Xgodo proxies wait because XGODO_API_TOKEN/.test(rem), /retried on the next run/.test(rem), /Nothing was changed/.test(rem)], [true, true, false, false]);
eq('reminder for one', /1 proxy waits for an admin/.test(formatResetReminder(['PXY-1'], [])), true);

// ── password fingerprint ───────────────────────────────────────────────────
eq('same password → same fingerprint; another → another; never the password itself', [passwordHash('pw1', 'P1') === passwordHash('pw1', 'P1'), passwordHash('pw1', 'P1') === passwordHash('pw2', 'P1'), passwordHash('pw1', 'P1').includes('pw1'), passwordHash('pw1', 'P1').length], [true, false, false, 64]);
eq('the same password on another proxy → another fingerprint', passwordHash('pw1', 'P1') === passwordHash('pw1', 'P2'), false);
{ const t0 = Date.now(); for (let i = 0; i < 200; i++) passwordHash('pw' + i, 'P1'); eq('200 fingerprints (one big order) stay under 3 s', Date.now() - t0 < 3000, true); }
eq('a release keeps the fingerprint; a finished reset drops it', [(releasedProxyData(now, true, true, 'abc') as R).upstreamResetPwHash, (releasedProxyData(now, true, true, 'abc') as R).upstreamResetManual, (resetDoneData(now, true) as R).upstreamResetPwHash, (resetDoneData(now, true) as R).upstreamResetManual], ['abc', false, null, false]);
eq('bulk delete: refused while the reset waits', [proxyBulkEligible('delete', { id: 'P', status: 'RELEASED', currentOrderId: null, resetPending: true }), proxyBulkEligible('delete', { id: 'P', status: 'RELEASED', currentOrderId: null })], [false, true]);

// ── admin state + bulk ─────────────────────────────────────────────────────
eq('state none', resetState({ upstreamResetPending: false, upstreamResetError: 'old' }), 'none');
eq('state pending', resetState({ upstreamResetPending: true, upstreamResetError: null }), 'pending');
eq('state failed', resetState({ upstreamResetPending: true, upstreamResetError: 'x' }), 'failed');
eq('bulk return to pool: refused while the reset waits', proxyBulkEligible('returnToPool', { id: 'P', status: 'RELEASED', currentOrderId: null, resetPending: true }), false);
eq('bulk return to pool: allowed otherwise', proxyBulkEligible('returnToPool', { id: 'P', status: 'RELEASED', currentOrderId: null }), true);

eq('bulk summary, nothing queued: the old text', proxyBulkSummary('returnToPool', { ok: ['A', 'B'], failed: [] }), 'Returned to pool · 2/2 done');
eq('bulk summary tells the queued ones apart', proxyBulkSummary('returnToPool', { ok: ['A', 'B', 'C'], failed: [{ id: 'D', error: 'x' }], queued: ['B'] }), 'Returned to pool · 3/4 done · 1 of them wait for the credential reset first · 1 not done');

// ── driver against a stubbed fetch ─────────────────────────────────────────
(async () => {
  const calls: { url: string; auth: string | null; body: unknown }[] = [];
  let answer: (path: string) => { status: number; json?: unknown; throwIt?: boolean } = () => ({ status: 200, json: { success: true } });
  (globalThis as unknown as { fetch: unknown }).fetch = async (url: string, init: { headers: Record<string, string>; body: string }) => {
    const path = new URL(url).pathname;
    calls.push({ url, auth: init.headers.authorization ?? null, body: JSON.parse(init.body) });
    const a = answer(path);
    if (a.throwIt) throw Object.assign(new Error('boom'), { name: 'TimeoutError' });
    return { ok: a.status >= 200 && a.status < 300, status: a.status, text: async () => (a.json === undefined ? '<html>' : JSON.stringify(a.json)) };
  };
  const rejects = async (fn: () => Promise<unknown>) => { try { await fn(); return null; } catch (e) { return e as X.XgodoError; } };

  delete process.env.XGODO_API_TOKEN;
  eq('no token → not configured', X.xgodoConfigured(), false);
  const e0 = await rejects(() => X.rotatePassword('abcd12345678'));
  eq('no token → no HTTP call at all', [calls.length, e0?.retryable], [0, true]);

  process.env.XGODO_API_TOKEN = 'tok-test';
  answer = () => ({ status: 200, json: { success: true, password: 'NEWPASS12345' } });
  eq('password rotate returns the new password', await X.rotatePassword('abcd12345678'), 'NEWPASS12345');
  eq('call shape', [calls[0].url, calls[0].auth, calls[0].body], ['https://xgodo.com/api/v2/devices/connections/password/rotate', 'Bearer tok-test', { connection_id: 'abcd12345678' }]);

  answer = () => ({ status: 200, json: { success: true } });
  eq('password rotate without a password is an error, not a silent success', (await rejects(() => X.rotatePassword('abcd12345678')))?.retryable, false);

  answer = () => ({ status: 200, json: { success: true, link: { id: 'b'.repeat(24), url: `https://xgodo.com/ip-rotate/${'b'.repeat(24)}` } } });
  eq('link rotate (answer without a device id)', await X.rotateLink(LINK), { id: 'b'.repeat(24), url: `https://xgodo.com/ip-rotate/${'b'.repeat(24)}`, deviceId: null });
  answer = () => ({ status: 200, json: { success: true, link: { id: 'b'.repeat(24), device_id: 'dev-9', url: `https://xgodo.com/ip-rotate/${'b'.repeat(24)}` } } });
  eq('link rotate tells which phone the link belongs to', (await X.rotateLink(LINK)).deviceId, 'dev-9');

  answer = () => ({ status: 404, json: { success: false, message: 'Link not found' } });
  const e404 = await rejects(() => X.rotateLink(LINK));
  eq('404 is final and keeps the provider text', [e404?.status, e404?.retryable, /Link not found/.test(e404?.message ?? '')], [404, false, true]);
  answer = () => ({ status: 502, json: { success: false, message: 'Gost orchestrator unreachable' } });
  eq('502 can be retried', (await rejects(() => X.removeWhitelist('abcd12345678', '1.2.3.4')))?.retryable, true);
  answer = () => ({ status: 429, json: { message: 'slow down' } });
  eq('429 can be retried', (await rejects(() => X.listWhitelist('abcd12345678')))?.retryable, true);
  answer = () => ({ status: 200, json: { success: false, message: 'nope' } });
  eq('HTTP 200 with success:false is an error', (await rejects(() => X.removeWhitelist('abcd12345678', '1.2.3.4'))) instanceof X.XgodoError, true);
  answer = () => ({ status: 200, throwIt: true });
  const eNet = await rejects(() => X.listWhitelist('abcd12345678'));
  eq('no answer → retryable, no secret in the text', [eNet?.retryable, /tok-test/.test(eNet?.message ?? '')], [true, false]);

  answer = () => ({ status: 200, json: { success: true, connections: [{ connectionId: 'abcd12345678', password: 'SECRET', deviceId: 'dev-1', authMode: 'password', whitelistCount: 2 }] } });
  const conns = await X.listConnections();
  eq('list keeps ids, drops the password', [conns[0].connectionId, conns[0].deviceId, 'password' in conns[0]], ['abcd12345678', 'dev-1', false]);
  answer = () => ({ status: 200, json: { success: true, ips: ['203.0.113.5', '10.0.0.0/8', 7] } });
  eq('whitelist list keeps strings only', await X.listWhitelist('abcd12345678'), ['203.0.113.5', '10.0.0.0/8']);

  // HTTP 200 without JSON (a maintenance page) is not a success
  let page = '<html>maintenance</html>';
  (globalThis as unknown as { fetch: unknown }).fetch = async () => ({ ok: true, status: 200, text: async () => page });
  const eHtml = await rejects(() => X.removeWhitelist('abcd12345678', '1.2.3.4'));
  eq('200 with a page that is not JSON → error, retryable, treated as an outage (status 0)', [eHtml instanceof X.XgodoError, eHtml?.retryable, eHtml?.status], [true, true, 0]);
  page = '';
  eq('empty 200 on a call that returns nothing (whitelist remove) → success', await rejects(() => X.removeWhitelist('abcd12345678', '1.2.3.4')), null);
  eq('empty 200 on a call that must return data (password) → error', (await rejects(() => X.rotatePassword('abcd12345678'))) instanceof X.XgodoError, true);
  (globalThis as unknown as { fetch: unknown }).fetch = async (url: string, init: { headers: Record<string, string>; body: string }) => {
    calls.push({ url, auth: init.headers.authorization ?? null, body: JSON.parse(init.body) });
    return { ok: true, status: 200, text: async () => JSON.stringify({ success: true }) };
  };

  // production never follows a base override
  process.env.XGODO_API_BASE = 'http://127.0.0.1:9/api/v2';
  const env = process.env as Record<string, string | undefined>;
  const prev = env.NODE_ENV; env.NODE_ENV = 'production';
  calls.length = 0; answer = () => ({ status: 200, json: { success: true } });
  await X.removeWhitelist('abcd12345678', '1.2.3.4');
  eq('production ignores XGODO_API_BASE', calls[0].url.startsWith('https://xgodo.com/api/v2/'), true);

  // ── the IP change that cuts sessions ─────────────────────────────────────
  const gets: { url: string; init: Record<string, unknown> }[] = [];
  let rot: { ok: boolean; status: number; body: string } | 'throw' = { ok: true, status: 200, body: '{"success":true,"message":"Airplane mode triggered successfully"}' };
  (globalThis as unknown as { fetch: unknown }).fetch = async (url: string, init: Record<string, unknown>) => {
    gets.push({ url, init }); if (rot === 'throw') throw Object.assign(new Error('x'), { name: 'TimeoutError' });
    const r = rot; return { ok: r.ok, status: r.status, text: async () => r.body };
  };
  eq('IP change: success answer → done', await rejects(() => X.triggerRotation(LINK)), null);
  eq('IP change goes to the canonical Xgodo link in production, whatever the override; no token, no body, no redirect followed', [gets[0].url, 'headers' in gets[0].init, 'body' in gets[0].init, gets[0].init.redirect], [`https://xgodo.com/ip-rotate/${LINK}`, false, false, 'manual']);
  rot = { ok: false, status: 302, body: '' };
  const r302 = await rejects(() => X.triggerRotation(LINK));
  eq('IP change: a redirect is not followed and is NOT a cut', [r302?.status, r302?.retryable, /redirect/.test(r302?.message ?? '')], [302, true, true]);
  rot = { ok: false, status: 404, body: '{"success":false,"message":"Device not found"}' };
  const r404 = await rejects(() => X.triggerRotation(LINK));
  eq('IP change: 404 = the link is gone → not retried', [r404?.status, r404?.retryable], [404, false]);
  rot = { ok: false, status: 503, body: '{"success":false,"message":"Device offline"}' };
  const r503 = await rejects(() => X.triggerRotation(LINK));
  eq('IP change: phone offline / server error → retried, provider text kept', [r503?.status, r503?.retryable, /Device offline/.test(r503?.message ?? '')], [503, true, true]);
  rot = { ok: false, status: 400, body: '{"success":false,"message":"cooldown"}' };
  eq('IP change: any other refusal → retried (a cool-down passes)', (await rejects(() => X.triggerRotation(LINK)))?.retryable, true);
  rot = { ok: true, status: 200, body: '<html>ok</html>' };
  const rHtml = await rejects(() => X.triggerRotation(LINK));
  eq('IP change: 200 without a success answer is NOT a cut', [rHtml instanceof X.XgodoError, rHtml?.retryable, rHtml?.status], [true, true, 0]);
  rot = { ok: true, status: 200, body: '{"success":false,"message":"no"}' };
  eq('IP change: 200 with success:false is NOT a cut', (await rejects(() => X.triggerRotation(LINK))) instanceof X.XgodoError, true);
  rot = { ok: true, status: 200, body: '{"message":"queued"}' };
  eq('IP change: 200 without success:true is NOT a cut', (await rejects(() => X.triggerRotation(LINK))) instanceof X.XgodoError, true);
  rot = 'throw';
  const rNet = await rejects(() => X.triggerRotation(LINK));
  eq('IP change: no answer → retried, the link is not in the error text', [rNet?.retryable, rNet?.message.includes(LINK)], [true, false]);
  env.NODE_ENV = 'test'; process.env.XGODO_API_BASE = 'http://127.0.0.1:9/api/v2'; rot = { ok: true, status: 200, body: '{"success":true}' }; gets.length = 0;
  await X.triggerRotation(LINK);
  eq('outside production a stand may point the IP change at its mock', gets[0].url, `http://127.0.0.1:9/ip-rotate/${LINK}`);
  env.NODE_ENV = prev; delete process.env.XGODO_API_BASE;

  console.log(`upstream-reset: ${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
})();
