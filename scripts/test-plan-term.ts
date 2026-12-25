// Standalone unit test for lib/plan-term.ts — the one place a plan becomes a
// term (promo plan PR). Run: npx tsx scripts/test-plan-term.ts
import { planTermMs, termLabel, planTitle, termShort, isPromoPlan, HOUR_MS, DAY_MS } from '../src/lib/plan-term';
import { renewalBase, renewalBaseMs } from '../src/lib/renewal';
import { applyCustomExpiry } from '../src/lib/new-order-policy';
import { orderGraceHours, DEFAULT_TIER_GRACE_HOURS } from '../src/lib/grace';

let pass = 0, fail = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++; else { fail++; console.error(`FAIL ${name}\n  got:  ${JSON.stringify(got)}\n  want: ${JSON.stringify(want)}`); }
};
const throws = (name: string, fn: () => unknown, needle: string) => {
  try { fn(); fail++; console.error(`FAIL ${name} — did not throw`); }
  catch (e) { const m = e instanceof Error ? e.message : String(e); if (m.includes(needle)) pass++; else { fail++; console.error(`FAIL ${name} — wrong error: ${m}`); } }
};

const d30 = { durationDays: 30, promo: false, termHours: null };
const d7 = { durationDays: 7 };
const trial1h = { durationDays: 0, promo: true, termHours: 1 };
const trial3h = { durationDays: 0, promo: true, termHours: 3 };

// ── term length ────────────────────────────────────────────────────────────
eq('30-day plan = 30 days', planTermMs(d30), 30 * DAY_MS);
eq('7-day plan without promo fields = 7 days', planTermMs(d7), 7 * DAY_MS);
eq('1-hour trial = 1 hour', planTermMs(trial1h), HOUR_MS);
eq('3-hour trial = 3 hours', planTermMs(trial3h), 3 * HOUR_MS);
eq('a normal plan ignores a stray termHours', planTermMs({ durationDays: 30, promo: false, termHours: 5 }), 30 * DAY_MS);
eq('a trial ignores a stray durationDays', planTermMs({ durationDays: 30, promo: true, termHours: 1 }), HOUR_MS);
// A paid order must never be activated with a term that ends at once.
throws('promo plan without hours → refused, not a zero term', () => planTermMs({ durationDays: 0, promo: true, termHours: null }), 'no term');
throws('promo plan with 0 hours → refused', () => planTermMs({ durationDays: 0, promo: true, termHours: 0 }), 'no term');
throws('normal plan with 0 days → refused', () => planTermMs({ durationDays: 0 }), 'no term');
throws('negative days → refused', () => planTermMs({ durationDays: -3 }), 'no term');
throws('NaN hours → refused', () => planTermMs({ durationDays: 0, promo: true, termHours: NaN }), 'no term');

// ── labels ─────────────────────────────────────────────────────────────────
eq('isPromoPlan true', isPromoPlan(trial1h), true);
eq('isPromoPlan false', isPromoPlan(d30), false);
eq('isPromoPlan null plan', isPromoPlan(null), false);
eq('label 1 hour', termLabel(trial1h), '1 hour');
eq('label 3 hours', termLabel(trial3h), '3 hours');
eq('label 30 days', termLabel(d30), '30 days');
eq('title trial', planTitle(trial1h), 'Trial · 1 hour');
eq('title normal keeps the canon', planTitle(d30), '30 days · Mobile');
eq('short trial', termShort(trial1h), '1h');
eq('short normal', termShort(d30), '30d');
eq('a trial is never called "0 days"', /0 days/.test(termLabel(trial1h) + planTitle(trial1h) + termShort(trial1h)), false);

// ── the helpers the money paths call with planTermMs ───────────────────────
const now = new Date('2026-12-25T12:00:00Z');
const at = (ms: number) => new Date(now.getTime() + ms);
eq('renewalBaseMs equals renewalBase for whole days (in grace)', renewalBaseMs(at(-2 * DAY_MS), 30 * DAY_MS, now).getTime(), renewalBase(at(-2 * DAY_MS), 30, now).getTime());
eq('renewalBaseMs equals renewalBase (term fully elapsed → now)', renewalBaseMs(at(-9 * DAY_MS), 7 * DAY_MS, now).getTime(), renewalBase(at(-9 * DAY_MS), 7, now).getTime());
eq('renewalBaseMs, future expiry → the expiry', renewalBaseMs(at(DAY_MS), planTermMs(d30), now).getTime(), at(DAY_MS).getTime());
eq('renewalBaseMs, null → now', renewalBaseMs(null, planTermMs(d30), now).getTime(), now.getTime());
eq('activation of a trial: now + 1 hour', applyCustomExpiry(null, planTermMs(trial1h), now).expiresAt.getTime(), now.getTime() + HOUR_MS);
eq('activation of a 30-day plan: now + 30 days', applyCustomExpiry(null, planTermMs(d30), now).expiresAt.getTime(), now.getTime() + 30 * DAY_MS);

// ── grace of one order ─────────────────────────────────────────────────────
const TG = DEFAULT_TIER_GRACE_HOURS;
eq('trial: no grace for a Standard client', orderGraceHours({ promo: true }, { tier: 'STANDARD', graceHoursOverride: null }, TG), 0);
eq('trial: no grace for a VIP client', orderGraceHours({ promo: true }, { tier: 'VIP', graceHoursOverride: null }, TG), 0);
eq('trial: no grace even with a client override', orderGraceHours({ promo: true }, { tier: 'STANDARD', graceHoursOverride: 96 }, TG), 0);
eq('normal plan: tier grace', orderGraceHours({ promo: false }, { tier: 'PRO', graceHoursOverride: null }, TG), 48);
eq('normal plan: client override', orderGraceHours({ promo: false }, { tier: 'PRO', graceHoursOverride: 5 }, TG), 5);
eq('no plan loaded: client grace (never silently 0)', orderGraceHours(null, { tier: 'STANDARD', graceHoursOverride: null }, TG), 24);

console.log(`\nplan-term: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
