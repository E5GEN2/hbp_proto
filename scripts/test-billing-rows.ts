// Standalone assertion test for the client Billing row figures and the proxy
// Release wording (no test runner in the repo — same pattern as test-grace.ts).
// Run: pnpm exec tsx scripts/test-billing-rows.ts
import { billingRowView } from '../src/lib/billing-rows';
import { RELEASE_PROXY_COPY, FAULTY_REPLACED_NOTE } from '../src/lib/proxy-copy';

let pass = 0, fail = 0;
function eq(label: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; } else { fail++; console.error(`✗ ${label}\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`); }
}

const paid = new Date('2026-12-01T10:00:00Z');
const back = new Date('2026-12-05T15:30:00Z');
const row = (o: Partial<Parameters<typeof billingRowView>[0]>) =>
  billingRowView({ status: 'CONFIRMED', gross: 90, refundedAmount: null, createdAt: paid, refundedAt: null, ...o });

// ── Ordinary rows are untouched ─────────────────────────────────────────────
for (const status of ['CONFIRMED', 'AWAITING', 'FAILED', 'CANCELLED', 'MANUAL_REVIEW', 'REFUND_REQUESTED']) {
  eq(`${status}: full amount, no sign, no note`, row({ status }), { amount: '$90', positive: false, amountNote: null, refundedAt: null });
}
eq('a stray refundedAmount on a non-refund row is ignored', row({ status: 'CONFIRMED', refundedAmount: 30 }).amount, '$90');

// ── Completed refund ────────────────────────────────────────────────────────
eq('partial refund shows the refunded part, not the payment (CLI-01)',
  row({ status: 'REFUNDED', refundedAmount: 30, refundedAt: back }),
  { amount: '+ $30', positive: true, amountNote: 'of $90 paid', refundedAt: back });
eq('refund of a never-confirmed payment: no "of … paid" note (MON-01)',
  row({ status: 'REFUNDED', refundedAmount: 30, refundedAt: paid, confirmedAt: null }).amountNote, null);
eq('refund of a confirmed payment keeps the note',
  row({ status: 'REFUNDED', refundedAmount: 30, refundedAt: paid, confirmedAt: paid }).amountNote, 'of $90 paid');
eq('full refund: no "of … paid" note',
  row({ status: 'REFUNDED', refundedAmount: 90, refundedAt: back }),
  { amount: '+ $90', positive: true, amountNote: null, refundedAt: back });
eq('legacy refund with no stored amount = full payment',
  row({ status: 'REFUNDED', refundedAmount: null, refundedAt: back }).amount, '+ $90');
eq('legacy refund with no stored amount: no note',
  row({ status: 'REFUNDED', refundedAmount: null }).amountNote, null);
eq('refund with no refundedAt keeps a null stamp', row({ status: 'REFUNDED', refundedAmount: 30 }).refundedAt, null);
eq('cents are kept', row({ status: 'REFUNDED', gross: 89.99, refundedAmount: 22.5 }).amount, '+ $22.50');
eq('cents note', row({ status: 'REFUNDED', gross: 89.99, refundedAmount: 22.5 }).amountNote, 'of $89.99 paid');
eq('one cent short is partial', row({ status: 'REFUNDED', gross: 90, refundedAmount: 89.99 }).amountNote, 'of $90 paid');
eq('float noise is not partial', row({ status: 'REFUNDED', gross: 0.3, refundedAmount: 0.1 + 0.2 }).amountNote, null);

// ── Bad stored values never invent a figure ────────────────────────────────
for (const bad of [0, -5, 120, NaN, Infinity]) {
  eq(`refundedAmount ${bad} falls back to the full payment`,
    row({ status: 'REFUNDED', refundedAmount: bad }), { amount: '+ $90', positive: true, amountNote: null, refundedAt: null });
}

// ── Refund in progress ──────────────────────────────────────────────────────
eq('in progress: the amount being returned, no "+", not green',
  row({ status: 'REFUND_IN_PROGRESS', refundedAmount: 30 }),
  { amount: '$30', positive: false, amountNote: 'of $90 paid', refundedAt: null });
eq('in progress, full: plain payment amount',
  row({ status: 'REFUND_IN_PROGRESS', refundedAmount: 90 }),
  { amount: '$90', positive: false, amountNote: null, refundedAt: null });
eq('in progress never shows a refund stamp', row({ status: 'REFUND_IN_PROGRESS', refundedAmount: 30, refundedAt: back }).refundedAt, null);

// ── Release wording (OPS-01) ────────────────────────────────────────────────
const releaseText = [RELEASE_PROXY_COPY.single, RELEASE_PROXY_COPY.bulk, ...RELEASE_PROXY_COPY.impact].join(' | ');
eq('release copy never promises the available pool', /available pool/i.test(releaseText), false);
eq('release copy never promises status AVAILABLE', /→\s*AVAILABLE/.test(releaseText), false);
eq('release copy names the real status', /→ RELEASED/.test(releaseText), true);
eq('single dialog names the second step', /Return to pool/.test(RELEASE_PROXY_COPY.single), true);
eq('bulk dialog names the second step', /Return to pool/.test(RELEASE_PROXY_COPY.bulk), true);
eq('release copy does not state an order detach as a fact', /if it serves an order/.test(RELEASE_PROXY_COPY.single) && /any that serve an order/.test(RELEASE_PROXY_COPY.bulk), true);
eq('release copy: assignment line is conditional', RELEASE_PROXY_COPY.impact.some(l => /Open assignment, if any/.test(l)), true);
eq('faulty + replaced note names the parked state', /Released/.test(FAULTY_REPLACED_NOTE) && /Return to pool/.test(FAULTY_REPLACED_NOTE), true);

console.log(`billing rows + release copy: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
