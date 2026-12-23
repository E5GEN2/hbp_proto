// Standalone assertion test (no test runner in the repo) for the audit
// 2026-12 fixes LC-04 / LC-05 / MON-01 / MON-02.
// Run: pnpm exec tsx scripts/test-renewal-charge.ts
import {
  fundsSignal, isRenewalInFlight, blocksBalanceRenewal, isAbandonable, holdsPastGrace,
  HOLD_AFTER_GRACE_MS, NO_TRANSFER_HOLD_MS, LATE_CHARGE_MARGIN_MS, GRACE_END_HOLD_MS, tooLateForNewCharge, type ChargeLike,
} from '../src/lib/renewal-charge';
import { resolveDepositCredit, parseReceivedInput } from '../src/lib/deposit-received';
import { errorMessage, errorSignature, shouldAlert, formatSweepAlert, rotate, REPEAT_ALERT_MS, MIN_ALERT_GAP_MS, type SweepError } from '../src/lib/sweep-guard';

let pass = 0, fail = 0;
function eq(label: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; } else { fail++; console.error(`✗ ${label}\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`); }
}
function throws(label: string, fn: () => unknown, part: string) {
  try { fn(); fail++; console.error(`✗ ${label}\n    did not throw`); }
  catch (e) { const m = e instanceof Error ? e.message : String(e); if (m.includes(part)) pass++; else { fail++; console.error(`✗ ${label}\n    threw "${m}"`); } }
}

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0); // grace end in the scenarios below
const charge = (over: Partial<ChargeLike> = {}): ChargeLike => ({
  status: 'AWAITING', npStatus: null, createdAt: new Date(T0 - H), renewalDiscountApplied: false, ...over,
});

// ── fundsSignal ─────────────────────────────────────────────────────────────
for (const s of ['confirming', 'confirmed', 'sending', 'partially_paid', 'finished']) eq(`funds signal: ${s}`, fundsSignal(s), true);
for (const s of [null, undefined, '', 'waiting', 'expired', 'failed', 'refunded']) eq(`no funds signal: ${String(s)}`, fundsSignal(s), false);

// ── isRenewalInFlight ───────────────────────────────────────────────────────
eq('awaiting renewal charge (stamped false) is in flight', isRenewalInFlight(charge()), true);
eq('awaiting renewal charge (stamped true) is in flight', isRenewalInFlight(charge({ renewalDiscountApplied: true })), true);
eq('awaiting PURCHASE charge (unstamped) is not a renewal in flight', isRenewalInFlight(charge({ renewalDiscountApplied: null })), false);
eq('MANUAL_REVIEW is in flight whatever the stamp', isRenewalInFlight(charge({ status: 'MANUAL_REVIEW', renewalDiscountApplied: null })), true);
for (const st of ['CONFIRMED', 'FAILED', 'CANCELLED', 'REFUNDED', 'REFUND_IN_PROGRESS']) eq(`${st} is not in flight`, isRenewalInFlight(charge({ status: st })), false);

// ── MON-02: what blocks a renewal from the balance, what may be retired ─────
eq('abandoned charge (never polled) does not block', blocksBalanceRenewal(charge()), false);
eq('abandoned charge (waiting) does not block', blocksBalanceRenewal(charge({ npStatus: 'waiting' })), false);
eq('abandoned charge (expired, no funds) does not block', blocksBalanceRenewal(charge({ npStatus: 'expired' })), false);
eq('confirming charge blocks', blocksBalanceRenewal(charge({ npStatus: 'confirming' })), true);
eq('partially paid charge blocks', blocksBalanceRenewal(charge({ npStatus: 'partially_paid' })), true);
eq('finished-not-yet-settled charge blocks', blocksBalanceRenewal(charge({ npStatus: 'finished' })), true);
eq('MANUAL_REVIEW blocks', blocksBalanceRenewal(charge({ status: 'MANUAL_REVIEW' })), true);
eq('awaiting PURCHASE charge never blocks a renewal', blocksBalanceRenewal(charge({ renewalDiscountApplied: null, npStatus: 'confirming' })), false);
eq('abandoned charge is retirable', isAbandonable(charge({ npStatus: 'waiting' })), true);
eq('never-polled charge is retirable', isAbandonable(charge()), true);
eq('confirming charge is NOT retirable', isAbandonable(charge({ npStatus: 'confirming' })), false);
eq('partially paid charge is NOT retirable', isAbandonable(charge({ npStatus: 'partially_paid' })), false);
eq('MANUAL_REVIEW is NOT retirable', isAbandonable(charge({ status: 'MANUAL_REVIEW' })), false);
eq('PURCHASE charge is NOT retirable by a renewal', isAbandonable(charge({ renewalDiscountApplied: null })), false);
// A charge is never both: retire and block are exclusive, and together cover every in-flight AWAITING charge.
for (const np of [null, 'waiting', 'expired', 'failed', 'confirming', 'confirmed', 'sending', 'partially_paid', 'finished']) {
  const c = charge({ npStatus: np });
  eq(`exactly one of block / retire for npStatus ${String(np)}`, blocksBalanceRenewal(c) !== isAbandonable(c), true);
}

// ── LC-04: the hold past grace ──────────────────────────────────────────────
// The audit scenario: crypto renewal opened 10 minutes before grace end.
const lastMinute = charge({ createdAt: new Date(T0 - 10 * 60_000) });
eq('charge opened 10 min before grace end holds at grace end', holdsPastGrace(lastMinute, T0, T0 + 1), true);
eq('…still holds 1 h later with no transfer seen', holdsPastGrace(lastMinute, T0, T0 + H), true);
eq('…stops holding 2 h after it was opened if no transfer was seen', holdsPastGrace(lastMinute, T0, lastMinute.createdAt.getTime() + NO_TRANSFER_HOLD_MS), false);
eq('…keeps holding past 2 h once the transfer is confirming', holdsPastGrace({ ...lastMinute, npStatus: 'confirming' }, T0, T0 + 10 * H), true);
eq('partially paid holds', holdsPastGrace({ ...lastMinute, npStatus: 'partially_paid' }, T0, T0 + 30 * H), true);
eq('MANUAL_REVIEW holds', holdsPastGrace(charge({ status: 'MANUAL_REVIEW' }), T0, T0 + 30 * H), true);
// Hard bound, counted from grace end — nothing holds beyond it.
eq('confirming stops holding at grace end + 72 h', holdsPastGrace({ ...lastMinute, npStatus: 'confirming' }, T0, T0 + HOLD_AFTER_GRACE_MS), false);
eq('MANUAL_REVIEW stops holding at grace end + 72 h', holdsPastGrace(charge({ status: 'MANUAL_REVIEW' }), T0, T0 + HOLD_AFTER_GRACE_MS), false);
eq('confirming holds 1 ms before the bound', holdsPastGrace({ ...lastMinute, npStatus: 'confirming' }, T0, T0 + HOLD_AFTER_GRACE_MS - 1), true);
// Re-opening a charge cannot restart the clock past the bound.
eq('a fresh charge opened after the bound does not hold', holdsPastGrace(charge({ createdAt: new Date(T0 + HOLD_AFTER_GRACE_MS + 60_000) }), T0, T0 + HOLD_AFTER_GRACE_MS + 120_000), false);
// LC04-1 (review): repay re-issues a charge on demand — a re-issue after grace end must not restart the 2 h clock.
eq('no-transfer charge re-issued 1 h 55 min after grace end holds only to grace end + 2 h', holdsPastGrace(charge({ createdAt: new Date(T0 + 115 * 60_000) }), T0, T0 + 119 * 60_000), true);
eq('…and not one minute past grace end + 2 h', holdsPastGrace(charge({ createdAt: new Date(T0 + 115 * 60_000) }), T0, T0 + NO_TRANSFER_HOLD_MS), false);
eq('no-transfer charge opened 10 h after grace end does not hold at all', holdsPastGrace(charge({ createdAt: new Date(T0 + 10 * H) }), T0, T0 + 10 * H + 1), false);
eq('…but holds once its transfer is confirming (inside the 72 h bound)', holdsPastGrace(charge({ createdAt: new Date(T0 + 10 * H), npStatus: 'confirming' }), T0, T0 + 11 * H), true);
// Inside grace (the sweep uses the same predicate to hold the "auto-renew failed" notice).
eq('in grace: charge opened 3 min ago holds the failure notice', holdsPastGrace(charge({ createdAt: new Date(T0 - 20 * H) }), T0, T0 - 20 * H + 3 * 60_000), true);
eq('in grace: charge unpaid for 2 h no longer holds it', holdsPastGrace(charge({ createdAt: new Date(T0 - 20 * H) }), T0, T0 - 18 * H), false);
eq('in grace: confirming charge holds', holdsPastGrace(charge({ createdAt: new Date(T0 - 20 * H), npStatus: 'confirming' }), T0, T0 - 5 * H), true);
eq('new charge 1 h after grace end is still allowed', tooLateForNewCharge(T0, T0 + 1 * H), false);
eq('new charge 30 min before the no-transfer bound is refused', tooLateForNewCharge(T0, T0 + NO_TRANSFER_HOLD_MS - LATE_CHARGE_MARGIN_MS), true);
eq('new charge inside grace is allowed', tooLateForNewCharge(T0, T0 - 1), false);
// Short fixed hold from grace end for a charge of any age (coins sent in the last minutes of grace).
eq('charge opened 3 h before grace end still holds at grace end', holdsPastGrace(charge({ createdAt: new Date(T0 - 3 * H) }), T0, T0), true);
eq('…and for 30 min after it', holdsPastGrace(charge({ createdAt: new Date(T0 - 3 * H) }), T0, T0 + GRACE_END_HOLD_MS - 1), true);
eq('…and no longer', holdsPastGrace(charge({ createdAt: new Date(T0 - 3 * H) }), T0, T0 + GRACE_END_HOLD_MS), false);
eq('…but it does not hold a notice 1 min before grace end', holdsPastGrace(charge({ createdAt: new Date(T0 - 3 * H) }), T0, T0 - 60_000), false);
// Things that never hold.
eq('an old abandoned charge does not hold past the short grace-end window', holdsPastGrace(charge({ createdAt: new Date(T0 - 20 * H), npStatus: 'waiting' }), T0, T0 + GRACE_END_HOLD_MS), false);
eq('a PURCHASE charge does not hold', holdsPastGrace(charge({ renewalDiscountApplied: null, createdAt: new Date(T0) }), T0, T0 + 1), false);
eq('a FAILED charge does not hold', holdsPastGrace(charge({ status: 'FAILED', createdAt: new Date(T0) }), T0, T0 + 1), false);
eq('a CONFIRMED charge does not hold', holdsPastGrace(charge({ status: 'CONFIRMED', npStatus: 'finished', createdAt: new Date(T0) }), T0, T0 + 1), false);
eq('grace 0: a charge opened just before expiry holds', holdsPastGrace(charge({ createdAt: new Date(T0 - 60_000) }), T0, T0 + 5 * 60_000), true);
eq('the hold constants are 72 h and 2 h', [HOLD_AFTER_GRACE_MS / H, NO_TRANSFER_HOLD_MS / H], [72, 2]);

// ── MON-01: amount received on a deposit ────────────────────────────────────
eq('empty field → full invoiced amount', resolveDepositCredit(100, undefined), { amount: 100, partial: false });
eq('null → full invoiced amount', resolveDepositCredit(100, null), { amount: 100, partial: false });
eq('the audit case: 30 of 100', resolveDepositCredit(100, 30), { amount: 30, partial: true });
eq('equal to the invoice is not partial', resolveDepositCredit(100, 100), { amount: 100, partial: false });
eq('cents are kept', resolveDepositCredit(100, 30.55), { amount: 30.55, partial: true });
eq('sub-cent noise is rounded', resolveDepositCredit(100, 30.554999), { amount: 30.55, partial: true });
eq('float invoice 0.1+0.2 accepts 0.3 as full', resolveDepositCredit(0.1 + 0.2, 0.3), { amount: 0.3, partial: false });
throws('zero is refused', () => resolveDepositCredit(100, 0), 'more than $0');
throws('negative is refused', () => resolveDepositCredit(100, -5), 'more than $0');
throws('a sub-cent amount that rounds to $0 is refused', () => resolveDepositCredit(100, 0.004), 'more than $0');
throws('more than the invoice is refused (a typo must not mint balance)', () => resolveDepositCredit(100, 1000), 'no more than');
throws('one cent over is refused', () => resolveDepositCredit(100, 100.01), 'no more than');
throws('NaN is refused', () => resolveDepositCredit(100, NaN), 'more than $0');
throws('Infinity is refused', () => resolveDepositCredit(100, Infinity), 'no more than');
throws('a non-number from the wire is refused', () => resolveDepositCredit(100, 'abc' as unknown as number), 'more than $0');
eq('a numeric string from the wire is coerced, then bounded', resolveDepositCredit(100, '30' as unknown as number), { amount: 30, partial: true });

eq('parse: empty', parseReceivedInput(''), { value: undefined, error: null });
eq('parse: spaces only', parseReceivedInput('   '), { value: undefined, error: null });
eq('parse: integer', parseReceivedInput('30'), { value: 30, error: null });
eq('parse: two decimals', parseReceivedInput('30.50'), { value: 30.5, error: null });
eq('parse: dollar sign', parseReceivedInput('$30'), { value: 30, error: null });
eq('parse: decimal comma', parseReceivedInput('30,5'), { value: 30.5, error: null });
eq('parse: three decimals refused', parseReceivedInput('30.555').error !== null, true);
eq('parse: letters refused', parseReceivedInput('abc').error !== null, true);
eq('parse: negative refused', parseReceivedInput('-5').error !== null, true);
eq('parse: scientific notation refused', parseReceivedInput('1e3').error !== null, true);
eq('parse: thousands separator refused (ambiguous)', parseReceivedInput('1,000.00').error !== null, true);

// ── LC-05: sweep error reporting ────────────────────────────────────────────
const errs: SweepError[] = [
  { step: '1d backfill', id: 'ORD-2', message: 'Unique constraint failed' },
  { step: '1 expire / auto-renew', id: 'ORD-1', message: 'boom' },
];
eq('signature is order-independent', errorSignature(errs), errorSignature([...errs].reverse()));
eq('signature differs for a different row', errorSignature(errs) === errorSignature([errs[0]]), false);
eq('signature ignores the message text', errorSignature([{ ...errs[0], message: 'other' }]), errorSignature([errs[0]]));
eq('signature of nothing is empty', errorSignature([]), '');
eq('no errors → no alert', shouldAlert(null, '', 0), false);
eq('first failure alerts', shouldAlert(null, 'a', 1000), true);
eq('same failure 5 min later stays quiet', shouldAlert({ signature: 'a', at: 0 }, 'a', 5 * 60_000), false);
eq('same failure an hour later alerts again', shouldAlert({ signature: 'a', at: 0 }, 'a', REPEAT_ALERT_MS), true);
eq('a different failure inside the 15 min floor stays quiet', shouldAlert({ signature: 'a', at: 0 }, 'b', 60_000), false);
eq('a different failure after the floor alerts', shouldAlert({ signature: 'a', at: 0 }, 'b', MIN_ALERT_GAP_MS), true);
eq('the same failure after the floor but inside the hour stays quiet', shouldAlert({ signature: 'a', at: 0 }, 'a', MIN_ALERT_GAP_MS), false);
eq('an old alert no longer throttles (entry aged out)', shouldAlert({ signature: 'a', at: 0 }, 'a', 5 * REPEAT_ALERT_MS), true);
eq('errorMessage: Error', errorMessage(new Error('x  y\n z')), 'x y z');
eq('errorMessage: non-Error', errorMessage('plain'), 'plain');
eq('errorMessage: empty', errorMessage(new Error('')), 'unknown error');
eq('errorMessage: capped at 200 chars', errorMessage(new Error('a'.repeat(500))).length, 200);
const alert = formatSweepAlert([{ step: '3 payment timeout', id: 'PAY-1', message: 'value <null> & more' }]);
eq('alert escapes HTML from DB errors', alert.includes('&lt;null&gt; &amp; more') && !alert.includes('<null>'), true);
eq('alert names the step and the row', alert.includes('3 payment timeout') && alert.includes('PAY-1'), true);
eq('alert is singular for one error', alert.includes('1 error this run'), true);
const many = formatSweepAlert(Array.from({ length: 11 }, (_, i) => ({ step: 's', id: `ORD-${i}`, message: 'm' })));
eq('alert lists at most 8 and counts the rest', many.includes('ORD-7') && !many.includes('ORD-8') && many.includes('and 3 more'), true);
eq('step-level error has no row id', formatSweepAlert([{ step: '2 bucket', id: null, message: 'm' }]).includes('• 2 bucket — m'), true);

// Late-remainder watch: the polled window rotates so no row is starved.
eq('rotate: fewer rows than the reserve → all of them', rotate([1, 2, 3], 5, 7), [1, 2, 3]);
eq('rotate: window moves one row per run', [rotate([1, 2, 3, 4, 5, 6, 7], 3, 0), rotate([1, 2, 3, 4, 5, 6, 7], 3, 1)], [[1, 2, 3], [2, 3, 4]]);
eq('rotate: wraps round', rotate([1, 2, 3, 4, 5, 6, 7], 3, 6), [7, 1, 2]);
eq('rotate: every row is polled within one cycle', [...new Set([0, 1, 2, 3, 4, 5, 6].flatMap(t => rotate([1, 2, 3, 4, 5, 6, 7], 3, t)))].sort(), [1, 2, 3, 4, 5, 6, 7]);

console.log(`renewal charge + deposit received + sweep guard: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
