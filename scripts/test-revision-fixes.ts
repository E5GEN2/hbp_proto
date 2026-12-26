// Standalone unit test for the fixes of the 2026-12-26 two-day revision.
// Run: npx tsx scripts/test-revision-fixes.ts
import { repeatOrderAction, deadTrialOrder } from '../src/lib/bot-order-rules';
import { validClientEvent, sanitizeProps, FixedWindow, MAX_PROP_NUMBER, TRACK_GLOBAL_LIMIT, TRACK_RATE_LIMIT } from '../src/lib/track-events';
import { acquisitionFromLink } from '../src/lib/acquisition';
import { registerOrderLine } from '../src/lib/register-order-line';
import { planTermHours } from '../src/lib/plan-term';

let pass = 0, fail = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++; else { fail++; console.error(`FAIL ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`); }
};

// ── Bot: a repeated request for the same plan ───────────────────────────────
const now = new Date('2026-12-26T12:00:00Z');
const later = new Date('2026-12-27T12:00:00Z'), past = new Date('2026-12-26T11:00:00Z');
const live = { payCurrency: 'USDTTRC20', payAddress: 'T-addr', npStatus: 'waiting', payExpiresAt: later };
eq('same coin, same qty, live charge: the same address again', repeatOrderAction(live, { qty: 1 }, { coin: 'USDTTRC20', qty: 1 }, now), 'resume');
eq('coin code case does not matter', repeatOrderAction(live, { qty: 1 }, { coin: 'usdttrc20', qty: 1 }, now), 'resume');
eq('no status from the processor yet: still resumed', repeatOrderAction({ ...live, npStatus: null }, { qty: 1 }, { coin: 'USDTTRC20', qty: 1 }, now), 'resume');
eq('no expiry stored: still resumed', repeatOrderAction({ ...live, payExpiresAt: null }, { qty: 1 }, { coin: 'USDTTRC20', qty: 1 }, now), 'resume');
eq('another coin: replaced', repeatOrderAction(live, { qty: 1 }, { coin: 'LTC', qty: 1 }, now), 'replace');
eq('another quantity: replaced', repeatOrderAction(live, { qty: 1 }, { coin: 'USDTTRC20', qty: 2 }, now), 'replace');
eq('window passed: replaced', repeatOrderAction({ ...live, payExpiresAt: past }, { qty: 1 }, { coin: 'USDTTRC20', qty: 1 }, now), 'replace');
eq('window ends this instant: replaced', repeatOrderAction({ ...live, payExpiresAt: now }, { qty: 1 }, { coin: 'USDTTRC20', qty: 1 }, now), 'replace');
eq('processor says expired: replaced', repeatOrderAction({ ...live, npStatus: 'expired' }, { qty: 1 }, { coin: 'USDTTRC20', qty: 1 }, now), 'replace');
eq('processor says failed: replaced', repeatOrderAction({ ...live, npStatus: 'failed' }, { qty: 1 }, { coin: 'USDTTRC20', qty: 1 }, now), 'replace');
eq('no address: replaced', repeatOrderAction({ ...live, payAddress: null }, { qty: 1 }, { coin: 'USDTTRC20', qty: 1 }, now), 'replace');
eq('no charge at all: replaced', repeatOrderAction(null, { qty: 1 }, { coin: 'USDTTRC20', qty: 1 }, now), 'replace');
for (const st of ['confirming', 'confirmed', 'sending', 'partially_paid']) {
  eq(`money is moving (${st}): kept, even for another coin`, repeatOrderAction({ ...live, npStatus: st }, { qty: 1 }, { coin: 'LTC', qty: 3 }, now), 'resume');
  eq(`money is moving (${st}): kept, even after the window`, repeatOrderAction({ ...live, npStatus: st, payExpiresAt: past }, { qty: 1 }, { coin: 'USDTTRC20', qty: 1 }, now), 'resume');
}

eq('the processor says finished (settle not done yet): kept, even for another coin', repeatOrderAction({ ...live, npStatus: 'finished' }, { qty: 1 }, { coin: 'LTC', qty: 1 }, now), 'resume');

// ── Bot: "trial already used" for an order that never started ───────────────
const dead = (status: string, payments: { status: string; npStatus: string | null }[], activatedAt: Date | null = null) => deadTrialOrder({ status, activatedAt, payments });
eq('failed charge: may be cleared', dead('NEW', [{ status: 'FAILED', npStatus: 'failed' }]), true);
eq('cancelled charge: may be cleared', dead('NEW', [{ status: 'CANCELLED', npStatus: 'expired' }]), true);
eq('no charge: may be cleared', dead('NEW', []), true);
for (const s of ['AWAITING', 'PENDING', 'CONFIRMED', 'PAID', 'FREE', 'MANUAL_REVIEW', 'REFUND_REQUESTED', 'REFUND_IN_PROGRESS', 'REFUNDED', 'REPLACEMENT']) {
  eq(`a ${s} charge keeps the order`, dead('NEW', [{ status: 'FAILED', npStatus: null }, { status: s, npStatus: null }]), false);
}
eq('a failed charge with money seen keeps the order', dead('NEW', [{ status: 'FAILED', npStatus: 'partially_paid' }]), false);
eq('a failed charge the processor later calls finished keeps the order', dead('NEW', [{ status: 'FAILED', npStatus: 'finished' }]), false);
for (const s of ['ACTIVE', 'EXPIRED', 'PROVISIONING', 'CANCELLED', 'SUSPENDED']) eq(`a ${s} trial stays used`, dead(s, [{ status: 'FAILED', npStatus: null }]), false);
eq('an order that was ever active stays used', dead('NEW', [], now), false);

// ── Tracking: a scroll event must carry a real mark ─────────────────────────
for (const d of [25, 50, 75, 100]) eq(`scroll mark ${d} accepted`, validClientEvent({ name: 'scroll_depth', props: { depth: d } }), true);
for (const d of [25.5, 0, 26, 1e30, -25, '25', null, undefined, NaN, Infinity, [25], { v: 25 }]) eq(`scroll depth ${JSON.stringify(d) ?? String(d)} refused`, validClientEvent({ name: 'scroll_depth', props: { depth: d } }), false);
eq('scroll event without props refused', validClientEvent({ name: 'scroll_depth' }), false);
eq('scroll event with props = null refused', validClientEvent({ name: 'scroll_depth', props: null }), false);
eq('scroll event with props = text refused', validClientEvent({ name: 'scroll_depth', props: 'x' }), false);
eq('other events are not touched', validClientEvent({ name: 'page_view', props: { depth: 1.5 } }), true);
for (const v of [0, 3.5, 86400]) eq(`section time ${v} s accepted`, validClientEvent({ name: 'section_time', props: { section: 'hero', seconds: v } }), true);
for (const v of [-1, 86401, 1.7e306, '12', null, undefined, NaN]) eq(`section time ${String(v)} refused`, validClientEvent({ name: 'section_time', props: { section: 'hero', seconds: v } }), false);
eq('a number prop beyond the limit is dropped, the rest of the event stays', sanitizeProps({ seconds: 1.7e306, section: 'hero' }), { section: 'hero' });
eq('a number prop at the limit is kept', sanitizeProps({ seconds: MAX_PROP_NUMBER }), { seconds: MAX_PROP_NUMBER });
eq('a negative number beyond the limit is dropped', sanitizeProps({ seconds: -1e12 }), null);
eq('an ordinary number is kept and rounded', sanitizeProps({ seconds: 12.345 }), { seconds: 12.35 });

// ── Tracking: the site-wide cap ─────────────────────────────────────────────
const w = new FixedWindow(10, 60_000);
eq('under the cap', w.take(6, 1_000), true);
eq('a batch that does not fit is refused whole', w.take(5, 2_000), false);
eq('…and used nothing', w.take(4, 3_000), true);
eq('at the cap', w.take(1, 4_000), false);
eq('a new window opens after the old one', w.take(10, 61_000), true);
eq('the new window is full', w.take(1, 61_001), false);
eq('the site cap is well above one IP\'s cap', TRACK_GLOBAL_LIMIT >= TRACK_RATE_LIMIT * 10, true);

// ── Source tag of a sign-in / sign-up link ──────────────────────────────────
eq('own ?src= wins', acquisitionFromLink('tg', '/checkout?plan=X&src=ad'), 'tg');
eq('tag inside ?return=', acquisitionFromLink(null, '/checkout?plan=X&src=TG-Bot'), 'tg-bot');
eq('tag inside ?return= with a fragment', acquisitionFromLink(null, '/checkout?src=ad1#top'), 'ad1');
eq('no tag anywhere', acquisitionFromLink(null, '/checkout?plan=X'), null);
eq('return without a query', acquisitionFromLink(null, '/dashboard'), null);
eq('a bad tag inside ?return= is dropped', acquisitionFromLink(null, '/checkout?src=<script>'), null);
eq('a bad own tag falls back to the return tag', acquisitionFromLink('<b>', '/checkout?src=ok'), 'ok');
eq('return is not text', acquisitionFromLink(null, null), null);

// ── "Your order" line on the sign-up page ───────────────────────────────────
eq('trial line', registerOrderLine({ promo: true, termHours: 1, durationDays: 0, price: 1 }), '1 hour of a dedicated US 5G mobile proxy — $1');
eq('trial of 3 hours', registerOrderLine({ promo: true, termHours: 3, durationDays: 0, price: 2.5 }), '3 hours of a dedicated US 5G mobile proxy — $2.50');
eq('30-day line follows the plan price', registerOrderLine({ promo: false, termHours: null, durationDays: 30, price: 59 }), 'Dedicated US 5G mobile proxy, 30 days — $59');
eq('7-day line', registerOrderLine({ promo: false, termHours: null, durationDays: 7, price: 19 }), 'Dedicated US 5G mobile proxy, 7 days — $19');
eq('no line for a free plan', registerOrderLine({ promo: false, termHours: null, durationDays: 30, price: 0 }), null);

// ── Bot: the term of a plan in hours ────────────────────────────────────────
eq('trial: its hours', planTermHours({ promo: true, termHours: 1, durationDays: 0 }), 1);
eq('30-day plan: 720 hours', planTermHours({ promo: false, termHours: null, durationDays: 30 }), 720);

console.log(`\nrevision fixes: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
