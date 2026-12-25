// Standalone assertion test for the time-horizon order signal (status revision
// phase 1) — no test runner in the repo, same pattern as test-grace.ts.
// Run: pnpm exec tsx scripts/test-order-signals.ts
import { orderTimeSignal, timeSignalChip, msToShort, targetBucket, orderBucket, bucketQueueWhere, renewedQueueWhere, liveWindowWhere, BUCKET_CLOCK_STATUSES, RENEWED_QUEUE_STATUSES, type OrderTimeSignal, type LiveWindow } from '../src/lib/order-signals';
import { DEFAULT_TIER_GRACE_HOURS } from '../src/lib/grace';
import { fmtAdminStamp } from '../src/lib/date';

let pass = 0, fail = 0;
function eq(label: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; } else { fail++; console.error(`✗ ${label}\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`); }
}
function kindOf(label: string, got: OrderTimeSignal | null, wantKind: OrderTimeSignal['kind'] | null) {
  eq(label, got === null ? null : got.kind, wantKind);
}

const NOW = Date.UTC(2026, 7, 26, 12, 0, 0); // fixed clock
const H = 3_600_000;
const std = { tier: 'STANDARD' as const, graceHoursOverride: null }; // 24h grace
const vip = { tier: 'VIP' as const, graceHoursOverride: null };      // 72h grace
const TG = DEFAULT_TIER_GRACE_HOURS;

const ord = (status: 'ACTIVE' | 'EXPIRED' | 'SUSPENDED' | 'CANCELLED' | 'NEW' | 'PROVISIONING' | 'PENDING_RENEWAL', hoursToExpiry: number | null, bucket: 'RENEWED' | 'H24' | null = null) => ({
  status: status as any,
  expiresAt: hoursToExpiry === null ? null : new Date(NOW + hoursToExpiry * H),
  renewalBucket: bucket as any,
  plan: { promo: false },
});

// ── expiring windows (ACTIVE, future expiry) — sweep targetBucket boundaries ──
kindOf('5h left → 24h window', orderTimeSignal(ord('ACTIVE', 5), 2, std, TG, NOW), 'expiring24');
kindOf('exactly 24h → 24h window', orderTimeSignal(ord('ACTIVE', 24), 2, std, TG, NOW), 'expiring24');
kindOf('25h → 3d window', orderTimeSignal(ord('ACTIVE', 25), 2, std, TG, NOW), 'expiring3d');
kindOf('exactly 72h → 3d window', orderTimeSignal(ord('ACTIVE', 72), 2, std, TG, NOW), 'expiring3d');
kindOf('100h → 7d window', orderTimeSignal(ord('ACTIVE', 100), 2, std, TG, NOW), 'expiring7d');
kindOf('exactly 168h → 7d window', orderTimeSignal(ord('ACTIVE', 168), 2, std, TG, NOW), 'expiring7d');
kindOf('169h, no bucket → quiet', orderTimeSignal(ord('ACTIVE', 169), 2, std, TG, NOW), null);
// A recent renewal is a PAST event, not a status (owner decision 2026-08-27):
// beyond 7d out there is NO signal even with the sticky RENEWED bucket — the
// order is simply Active; the "Renewal paid" board tab (bucket-based) still
// groups it. Its NEXT window still shows normally once it arrives.
kindOf('169h, RENEWED sticky → no signal (renewed is not a status)', orderTimeSignal(ord('ACTIVE', 169, 'RENEWED'), 2, std, TG, NOW), null);
kindOf('20h + RENEWED → 24h window wins', orderTimeSignal(ord('ACTIVE', 20, 'RENEWED'), 2, std, TG, NOW), 'expiring24');

// ── grace (clock-based, works on EXPIRED and on ACTIVE lagging the sweep) ──
kindOf('EXPIRED 5h ago, std 24h grace → grace', orderTimeSignal(ord('EXPIRED', -5), 2, std, TG, NOW), 'grace');
kindOf('ACTIVE 1h past expiry (sweep lag) → grace', orderTimeSignal(ord('ACTIVE', -1), 2, std, TG, NOW), 'grace');
kindOf('boundary instant counts as grace', orderTimeSignal(ord('EXPIRED', -24), 2, std, TG, NOW), 'grace');
kindOf('VIP 30h past expiry (72h grace) → still grace', orderTimeSignal(ord('EXPIRED', -30), 2, vip, TG, NOW), 'grace');
// grace end honours the per-client override
kindOf('override 1h: 2h past → beyond grace', orderTimeSignal(ord('EXPIRED', -2), 0, { tier: 'VIP', graceHoursOverride: 1 }, TG, NOW), 'renewalClosed');
{
  const s = orderTimeSignal(ord('EXPIRED', -5), 2, std, TG, NOW)!;
  eq('grace until = expiry + grace hours', s.until?.getTime(), NOW - 5 * H + 24 * H);
}

// ── past grace: released vs held ──
kindOf('past grace, 0 live → renewal closed', orderTimeSignal(ord('EXPIRED', -30), 0, std, TG, NOW), 'renewalClosed');
kindOf('past grace, proxies still bound → held (loud)', orderTimeSignal(ord('EXPIRED', -30), 2, std, TG, NOW), 'pastGraceHeld');

// ── statuses whose clock is off ──
kindOf('SUSPENDED → no signal (frozen)', orderTimeSignal(ord('SUSPENDED', 5, 'H24'), 2, std, TG, NOW), null);
kindOf('CANCELLED → no signal', orderTimeSignal(ord('CANCELLED', -30), 0, std, TG, NOW), null);
kindOf('NEW, no term → no signal', orderTimeSignal(ord('NEW', null), 0, std, TG, NOW), null);
kindOf('PROVISIONING (clock held) → no signal', orderTimeSignal(ord('PROVISIONING', null), 0, std, TG, NOW), null);
kindOf('PENDING_RENEWAL → no signal', orderTimeSignal(ord('PENDING_RENEWAL', 5), 2, std, TG, NOW), null);
kindOf('ACTIVE without expiresAt → no signal', orderTimeSignal(ord('ACTIVE', null), 2, std, TG, NOW), null);

// ── vocabulary invariants: label/tone/href fixed per kind ──
{
  const s = orderTimeSignal(ord('ACTIVE', 5), 2, std, TG, NOW)!;
  eq('24h chip contract', { label: s.label, tone: s.tone, href: s.href, untilPassed: s.untilPassed }, { label: 'Expiring · 24h', tone: 'danger', href: '/admin/renewals?view=24h', untilPassed: false });
  const g = orderTimeSignal(ord('EXPIRED', -5), 2, std, TG, NOW)!;
  eq('grace chip contract', { label: g.label, tone: g.tone, href: g.href, untilPassed: g.untilPassed }, { label: 'In grace', tone: 'warning', href: '/admin/renewals?view=grace', untilPassed: false });
  // A far-future RENEWED order has NO status signal (owner decision
  // 2026-08-27 — renewed is a past event, not a status).
  eq('far-future RENEWED → no signal', orderTimeSignal(ord('ACTIVE', 200, 'RENEWED'), 2, std, TG, NOW), null);
  // Past-grace kinds carry a PASSED boundary — surfaces must word it "grace
  // ended", never "until" (review find: "until <past date>" inverts meaning).
  const c = orderTimeSignal(ord('EXPIRED', -30), 0, std, TG, NOW)!;
  eq('renewalClosed boundary is passed', c.untilPassed, true);
  const h = orderTimeSignal(ord('EXPIRED', -30), 2, std, TG, NOW)!;
  eq('pastGraceHeld boundary is passed', h.untilPassed, true);
}

// ── timeSignalChip (serializable form for the list tables, phase 2) ──
{
  eq('chip of null is null', timeSignalChip(null), null);
  const s = orderTimeSignal(ord('ACTIVE', 5), 2, std, TG, NOW)!;
  eq('future boundary tip says "until"', timeSignalChip(s), {
    label: 'Expiring · 24h', tone: 'danger', href: '/admin/renewals?view=24h',
    tip: `until ${fmtAdminStamp(new Date(NOW + 5 * H))}`,
  });
  const c = orderTimeSignal(ord('EXPIRED', -30), 0, std, TG, NOW)!;
  eq('passed boundary tip says "grace ended"', timeSignalChip(c), {
    label: 'Renewal closed', tone: 'muted', href: '/admin/renewals?view=expired',
    tip: `grace ended ${fmtAdminStamp(new Date(NOW - 30 * H + 24 * H))}`,
  });
  // timeSignalChip(null) already covered above; a far-future RENEWED order
  // now yields a null signal → null chip (no "Renewed" chip anywhere).
  eq('far-future RENEWED → null chip', timeSignalChip(orderTimeSignal(ord('ACTIVE', 200, 'RENEWED'), 2, std, TG, NOW)), null);
}

// ── targetBucket (queue classifier, moved from sweep.ts in phase 3).
//    The pre-expiry windows are in lockstep with the display layer (parity
//    loop below); the grace-END instant deliberately diverges — display
//    counts it as still-grace (<=, isPastGrace semantics), the queue as
//    EXPIRED (the sweep's historical strict <) — pinned explicitly below so
//    a real drift can't hide behind the known one-instant difference. ──
{
  const tb = (hoursToExpiry: number | null, bucket: 'RENEWED' | null = null, graceHours = 24) =>
    targetBucket({ expiresAt: hoursToExpiry === null ? null : new Date(NOW + hoursToExpiry * H), renewalBucket: bucket as any, graceHours }, NOW);
  eq('no expiry → no bucket', tb(null), null);
  eq('5h → H24', tb(5), 'H24');
  eq('exactly 24h → H24', tb(24), 'H24');
  eq('25h → D3', tb(25), 'D3');
  eq('100h → D7', tb(100), 'D7');
  eq('exactly 168h → D7', tb(168), 'D7');
  eq('169h no sticky → null', tb(169), null);
  eq('169h RENEWED sticky survives', tb(169, 'RENEWED'), 'RENEWED');
  eq('5h past, 24h grace → GRACE', tb(-5), 'GRACE');
  eq('30h past, 24h grace → EXPIRED', tb(-30), 'EXPIRED');
  eq('30h past, 72h grace → GRACE', tb(-30, null, 72), 'GRACE');
  // Boundary parity with the display layer: both sides classify the same
  // instant into the same window (inclusive <=24/<=72/<=168 on hoursLeft).
  for (const h of [24, 25, 72, 73, 168]) {
    const sig = orderTimeSignal(ord('ACTIVE', h), 2, std, TG, NOW)!;
    const want = { expiring24: 'H24', expiring3d: 'D3', expiring7d: 'D7' }[sig.kind as string];
    eq(`window parity at ${h}h`, tb(h), want);
  }
  // The KNOWN one-instant divergence at the grace end (see targetBucket's
  // comment): display says still-grace, queue says EXPIRED. Pinned so a real
  // boundary drift on either side fails loudly instead of hiding behind it.
  eq('grace-end instant: display still grace', orderTimeSignal(ord('EXPIRED', -24), 2, std, TG, NOW)!.kind, 'grace');
  eq('grace-end instant: queue already EXPIRED', tb(-24), 'EXPIRED');
  eq('one ms before grace end: queue still GRACE', targetBucket({ expiresAt: new Date(NOW - 24 * H + 1), renewalBucket: null, graceHours: 24 }, NOW), 'GRACE');
}

// ── bucketQueueWhere (the one where-shape every bucket reader counts with) ──
eq('queue where carries the clock-status gate', bucketQueueWhere('H24'), {
  renewalBucket: 'H24', status: { in: ['ACTIVE', 'EXPIRED'] },
});
eq('clock statuses are exactly ACTIVE+EXPIRED', BUCKET_CLOCK_STATUSES, ['ACTIVE', 'EXPIRED']);
// RENEWED is a sticky marker, not a clock window: its queue additionally
// admits PROVISIONING — a paid renewal held for manual Assign after a short
// pool (reprovisionRenewedOrder) must stay on the Renewal-paid tab — while
// EXCLUDING any row that has aged back into the live ≤7d horizon (that row is
// on its live-window tab; the NOT keeps it off this one — review find, no
// double-listing until the sweep re-buckets).
eq('renewed queue admits reprovision + excludes the live 7d horizon', renewedQueueWhere(NOW), {
  renewalBucket: 'RENEWED', status: { in: ['ACTIVE', 'EXPIRED', 'PROVISIONING'] },
  NOT: { status: 'ACTIVE', expiresAt: { gt: new Date(NOW), lte: new Date(NOW + 168 * H) } },
});
eq('renewed statuses exclude frozen/terminal', RENEWED_QUEUE_STATUSES.includes('SUSPENDED' as any) || RENEWED_QUEUE_STATUSES.includes('CANCELLED' as any), false);
// The exclusion boundary matches the live 7d horizon exactly: an ACTIVE
// RENEWED row expiring within (now, now+168h] is excluded (belongs to a live
// window tab); one expiring beyond 168h, or PROVISIONING (null expiry), stays.
{
  const inLive7d = (expMs: number) => {
    const n = renewedQueueWhere(NOW).NOT;
    return expMs > n.expiresAt.gt.getTime() && expMs <= n.expiresAt.lte.getTime();
  };
  eq('renewed excludes a row aged into 7d (167h)', inLive7d(NOW + 167 * H), true);
  eq('renewed keeps a far-future sticky (200h)', inLive7d(NOW + 200 * H), false);
  eq('renewed exclusion boundary is exclusive at now', inLive7d(NOW), false);
  eq('renewed exclusion boundary is inclusive at 168h', inLive7d(NOW + 168 * H), true);
}

// ── liveWindowWhere (phase 4: the pre-expiry tabs/KPIs read live) ──
{
  const w24 = liveWindowWhere('24h', NOW);
  eq('24h window shape', w24, { status: 'ACTIVE', plan: { promo: false }, expiresAt: { gt: new Date(NOW), lte: new Date(NOW + 24 * H) } });

  // Promo plan (Trial): no time signal at any point of its life, and the live
  // windows exclude it — counter = list = chip.
  const trial = (status: 'ACTIVE' | 'EXPIRED', h: number) => ({ ...ord(status, h), plan: { promo: true } });
  eq('trial, 30 min left → no chip', orderTimeSignal(trial('ACTIVE', 0.5), 1, std, TG, NOW), null);
  eq('trial, just past its end, proxy still bound → no chip', orderTimeSignal(trial('ACTIVE', -0.05), 1, std, TG, NOW), null);
  eq('trial, expired, released → no chip', orderTimeSignal(trial('EXPIRED', -2), 0, std, TG, NOW), null);
  eq('a normal order with 30 min left still shows the 24h chip', orderTimeSignal(ord('ACTIVE', 0.5), 1, std, TG, NOW)?.kind, 'expiring24');
  eq('every live window excludes promo plans', (['24h', '3d', '7d'] as LiveWindow[]).every(w => liveWindowWhere(w, NOW).plan.promo === false), true);
  eq('3d window range', liveWindowWhere('3d', NOW).expiresAt, { gt: new Date(NOW + 24 * H), lte: new Date(NOW + 72 * H) });
  eq('7d window range', liveWindowWhere('7d', NOW).expiresAt, { gt: new Date(NOW + 72 * H), lte: new Date(NOW + 168 * H) });

  // Parity with the display layer at every boundary instant: an ACTIVE order
  // falls in a live window exactly when its chip shows that window. Windows
  // are half-open (gt, lte], so each instant belongs to exactly one place.
  const inWin = (win: LiveWindow, expiresAt: Date) => {
    const w = liveWindowWhere(win, NOW).expiresAt;
    return expiresAt.getTime() > w.gt.getTime() && expiresAt.getTime() <= w.lte.getTime();
  };
  const KIND_TO_WIN: Record<string, LiveWindow> = { expiring24: '24h', expiring3d: '3d', expiring7d: '7d' };
  for (const h of [0.5, 24, 24.5, 72, 100, 168]) {
    const exp = new Date(NOW + h * H);
    const sig = orderTimeSignal({ status: 'ACTIVE' as any, expiresAt: exp, renewalBucket: null, plan: { promo: false } }, 2, std, TG, NOW)!;
    const win = KIND_TO_WIN[sig.kind];
    eq(`live/display parity at +${h}h`, [inWin('24h', exp), inWin('3d', exp), inWin('7d', exp)],
      [win === '24h', win === '3d', win === '7d']);
  }
  // The exact instant `now`: not in any window (gt) — display agrees, that
  // order is already in grace, not "expiring".
  eq('expiry at now is in no window', [inWin('24h', new Date(NOW)), inWin('3d', new Date(NOW)), inWin('7d', new Date(NOW))], [false, false, false]);
  // …and the DISPLAY side agrees at that exact instant: msLeft == 0 falls to
  // the grace branch, NOT a window (review find — the parity comment claimed
  // this but no test pinned expiresAt == now on the display side; a `>` → `>=`
  // slip in orderTimeSignal would now fail loudly here).
  eq('expiry at now: display says grace, not expiring', orderTimeSignal(ord('ACTIVE', 0), 2, std, TG, NOW)!.kind, 'grace');
  eq('169h is beyond every window', inWin('7d', new Date(NOW + 169 * H)), false);
}

// ── msToShort ──
eq('sub-minute floors', msToShort(30_000), '<1m');
eq('minutes', msToShort(45 * 60_000), '45m');
eq('hours', msToShort(5 * H), '5h');
eq('hours + minutes', msToShort(5 * H + 30 * 60_000), '5h 30m');
eq('days + hours', msToShort(2 * 24 * H + 4 * H), '2d 4h');
eq('exact days', msToShort(3 * 24 * H), '3d');
eq('a week+ drops hours', msToShort(12 * 24 * H + 5 * H), '12d');

// ── one bucket rule for every writer (sweep, resume, End order now) ────────
{
  const T0 = Date.parse('2026-12-25T12:00:00Z');
  const past = { expiresAt: new Date(T0 - 60_000), renewalBucket: null, graceHours: 0 };
  eq('trial past due: no renewal queue', orderBucket({ promo: true }, past, T0), null);
  eq('trial with time left: no renewal queue', orderBucket({ promo: true }, { ...past, expiresAt: new Date(T0 + 600_000) }, T0), null);
  eq('normal plan past due, zero grace: EXPIRED queue', orderBucket({ promo: false }, past, T0), 'EXPIRED');
  eq('no plan loaded: classified as a normal order', orderBucket(null, past, T0), 'EXPIRED');
}

console.log(`\norder signals: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
