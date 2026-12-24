// Pure rules behind two admin actions (audit OPS-02, OPS-03):
// the Extend date (one rule for the dialog preview and the server) and the
// notice a client gets when a faulty proxy is marked healthy.
import { extendedExpiry, extendStartsFreshTerm, extendPeriodOptions, healNotice, renewalBase } from '../src/lib/renewal';

let pass = 0, fail = 0;
function eq(label: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++; else { fail++; console.error(`✗ ${label}\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`); }
}
const DAY = 86_400_000;
const now = new Date('2026-12-24T12:00:00Z');
const at = (d: number) => new Date(now.getTime() + d * DAY);
const iso = (d: Date) => d.toISOString();

// ── Extend: which orders start a fresh term ──
eq('expired, no proxies → fresh term', extendStartsFreshTerm('EXPIRED', 0), true);
eq('expired, still holds a proxy → plain extension', extendStartsFreshTerm('EXPIRED', 1), false);
eq('active, no proxies → plain extension', extendStartsFreshTerm('ACTIVE', 0), false);

// ── Extend: the date ──
eq('active, 10 days left, +7 → from the current expiry', iso(extendedExpiry({ status: 'ACTIVE', expiresAt: at(10), liveAssignments: 2 }, 7, now)), iso(at(17)));
eq('grace (expired 2 days ago), +7 → anchored on the old expiry, not on now', iso(extendedExpiry({ status: 'ACTIVE', expiresAt: at(-2), liveAssignments: 2 }, 7, now)), iso(at(5)));
eq('the old preview rule would have shown 2 days more', iso(new Date(Math.max(at(-2).getTime(), now.getTime()) + 7 * DAY)), iso(at(7)));
eq('grace longer than the grant (expired 9 days ago), +7 → from now', iso(extendedExpiry({ status: 'ACTIVE', expiresAt: at(-9), liveAssignments: 1 }, 7, now)), iso(at(7)));
eq('expired 3 days ago, no proxies, +7 → 7 days from now (not the plan term)', iso(extendedExpiry({ status: 'EXPIRED', expiresAt: at(-3), liveAssignments: 0 }, 7, now)), iso(at(7)));
eq('expired 3 days ago, no proxies, +30 → 30 days from now', iso(extendedExpiry({ status: 'EXPIRED', expiresAt: at(-3), liveAssignments: 0 }, 30, now)), iso(at(30)));
eq('expired 3 days ago but still holds a proxy, +30 → from the old expiry', iso(extendedExpiry({ status: 'EXPIRED', expiresAt: at(-3), liveAssignments: 1 }, 30, now)), iso(at(27)));
eq('no expiry at all → from now', iso(extendedExpiry({ status: 'ACTIVE', expiresAt: null, liveAssignments: 1 }, 30, now)), iso(at(30)));
eq('plain extension is renewalBase + days', iso(extendedExpiry({ status: 'ACTIVE', expiresAt: at(4), liveAssignments: 1 }, 90, now)), iso(new Date(renewalBase(at(4), 90, now).getTime() + 90 * DAY)));
for (const d of [1, 7, 30, 90, 365]) {
  for (const off of [-400, -31, -8, -1, 0, 1, 50]) {
    for (const st of ['ACTIVE', 'EXPIRED']) for (const live of [0, 3]) {
      const e = extendedExpiry({ status: st, expiresAt: at(off), liveAssignments: live }, d, now);
      if (e.getTime() <= now.getTime()) eq(`never lands in the past (${st} live=${live} off=${off} +${d})`, iso(e), '> now');
    }
  }
}
pass++; // the loop above only reports failures

// ── Extend: offered periods ──
eq('30-day plan', extendPeriodOptions(30), [7, 30, 90]);
eq('14-day plan gets its own term', extendPeriodOptions(14), [7, 14, 30, 90]);
eq('180-day plan', extendPeriodOptions(180), [7, 30, 90, 180]);
eq('broken plan value is dropped', extendPeriodOptions(0), [7, 30, 90]);

// ── Mark healthy: what the client is told ──
const base = { proxyId: 'PX-1', orderId: 'ORD-1', orderStatus: 'ACTIVE', exception: 'REPLACEMENT_PENDING' as string | null, clientRequest: false };
const H = 'Proxy PX-1 on order ORD-1 is healthy again';
eq('order was not flagged → nothing', healNotice({ ...base, exception: null, live: 2, qty: 2 }), null);
eq('unrelated exception → nothing', healNotice({ ...base, exception: 'RENEWAL_NOT_EXTENDED', live: 1, qty: 2 }), null);
eq('suspended order → nothing', healNotice({ ...base, orderStatus: 'SUSPENDED', live: 1, qty: 2 }), null);
eq('expired order → nothing', healNotice({ ...base, orderStatus: 'EXPIRED', live: 2, qty: 2 }), null);
eq('all serving again', [healNotice({ ...base, live: 2, qty: 2 })?.level, healNotice({ ...base, live: 2, qty: 2 })?.text], ['SUCCESS', `${H} — no replacement needed`]);
const part = healNotice({ ...base, live: 1, qty: 2 });
eq('another proxy is still down', [part?.level, part?.text], ['INFO', `${H} — 1/2 proxies working, a replacement for the rest is still being arranged`]);
eq('…email line', part?.emailLine, 'Proxy <strong>PX-1</strong> on order <strong>ORD-1</strong> is healthy again. 1 of 2 proxies are working — a replacement for the rest is still being arranged.');
const req = healNotice({ ...base, clientRequest: true, live: 2, qty: 2 });
eq('client\'s own request: told the proxy works, request stays open', [req?.level, req?.text], ['INFO', `${H} — your replacement request is still open`]);
const pnp = healNotice({ ...base, orderStatus: 'PROVISIONING', exception: 'PAID_NOT_PROVISIONED', live: 1, qty: 3 });
eq('never-delivered proxies are "provisioned", not "replaced"', pnp?.text, `${H} — 1/3 proxies working, the remaining proxies are still being provisioned`);
eq('PAID_NOT_PROVISIONED, all serve', healNotice({ ...base, exception: 'PAID_NOT_PROVISIONED', live: 3, qty: 3 })?.level, 'SUCCESS');

console.log(`extend + heal rules: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
