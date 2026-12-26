// Refund rules (audit MON-03, MON-05, MON-06) and the bulk-confirm text (ODT-020).
import {
  cancelLeavesRefundQuestion, newestReceived, partlyRefunded, refundCaseStillOpen, refundEndsNewOrder, markPaidExternalRef,
} from '../src/lib/refund-rules';
import { bulkConfirmImpact } from '../src/lib/payment-bulk-rules';

let pass = 0, fail = 0;
function eq(name: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++; else { fail++; console.error(`FAIL ${name}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`); }
}
const d = (n: number) => new Date(Date.UTC(2026, 0, n));
const p = (status: string, day: number) => ({ status, createdAt: d(day) });

// MON-03 — cancel
eq('unpaid order: no refund question', cancelLeavesRefundQuestion(false, [p('AWAITING', 1)]), false);
eq('paid order, payment confirmed: question', cancelLeavesRefundQuestion(true, [p('CONFIRMED', 1)]), true);
eq('paid order, no payment row (comp / override): question, as before', cancelLeavesRefundQuestion(true, []), true);
eq('case A: the payment was refunded before the cancel: no question', cancelLeavesRefundQuestion(true, [p('REFUNDED', 1)]), false);
eq('a refund of the newest payment is being sent: no second question', cancelLeavesRefundQuestion(true, [p('CONFIRMED', 1), p('REFUND_IN_PROGRESS', 2)]), false);
eq('renewed order, newest term refunded, older term kept: no question', cancelLeavesRefundQuestion(true, [p('CONFIRMED', 1), p('REFUNDED', 2)]), false);
eq('older term refunded, newest term confirmed: question', cancelLeavesRefundQuestion(true, [p('REFUNDED', 1), p('CONFIRMED', 2)]), true);
eq('a newer charge that never received money does not hide the refund', cancelLeavesRefundQuestion(true, [p('REFUNDED', 1), p('FAILED', 2), p('CANCELLED', 3), p('AWAITING', 4)]), false);
eq('newest is in manual review: question', cancelLeavesRefundQuestion(true, [p('REFUNDED', 1), p('MANUAL_REVIEW', 2)]), true);
eq('client asked for a refund of the newest: question', cancelLeavesRefundQuestion(true, [p('REFUND_REQUESTED', 1)]), true);
eq('newestReceived: by date, not by position; string dates work', newestReceived([{ status: 'CONFIRMED', createdAt: '2026-01-05T00:00:00Z' }, p('REFUNDED', 9), p('AWAITING', 20)])?.status, 'REFUNDED');
eq('newestReceived: none', newestReceived([p('AWAITING', 1), p('FAILED', 2)]), null);

eq('a part refund of the newest payment keeps the question', [cancelLeavesRefundQuestion(true, [{ ...p('REFUNDED', 1), gross: 100, refundedAmount: 10 }]), cancelLeavesRefundQuestion(true, [{ ...p('REFUND_IN_PROGRESS', 1), gross: '100.00', refundedAmount: '99.99' }])], [true, true]);
eq('a full refund (or one with no amount stored) closes it', [cancelLeavesRefundQuestion(true, [{ ...p('REFUNDED', 1), gross: '25.00', refundedAmount: '25.00' }]), cancelLeavesRefundQuestion(true, [{ ...p('REFUNDED', 1), gross: 25, refundedAmount: null }])], [false, false]);
eq('partlyRefunded: only refunded rows', [partlyRefunded({ ...p('CONFIRMED', 1), gross: 25, refundedAmount: 5 }), partlyRefunded({ ...p('REFUNDED', 1), gross: 25, refundedAmount: 5 })], [false, true]);

// MON-03 — after a completed refund
eq('an older term was refunded, the present term is still kept: case stays open', refundCaseStillOpen([p('CONFIRMED', 8)], d(1)), true);
eq('the present term was refunded, an older term is kept: closed', refundCaseStillOpen([p('CONFIRMED', 1)], d(8)), false);
eq('a newer charge that received nothing does not keep it open', refundCaseStillOpen([p('AWAITING', 9), p('FAILED', 10), p('REFUNDED', 11)], d(8)), false);
eq('case B: an earlier term that is simply confirmed does not keep the case open', refundCaseStillOpen([{ status: 'CONFIRMED' }, { status: 'PAID' }]), false);
eq('unpaid and dead charges do not keep it open', refundCaseStillOpen([{ status: 'AWAITING' }, { status: 'PENDING' }, { status: 'FAILED' }, { status: 'CANCELLED' }, { status: 'REFUNDED' }]), false);
eq('another request, refund in progress or manual review keeps it open', ['REFUND_REQUESTED', 'REFUND_IN_PROGRESS', 'MANUAL_REVIEW'].map(s => refundCaseStillOpen([{ status: s }])), [true, true, true]);
eq('no other payment: closed', refundCaseStillOpen([]), false);

// MON-06 — a NEW order after its money was returned
eq('NEW order, nothing else: ends', refundEndsNewOrder('NEW', []), true);
eq('NEW order, only dead charges left: ends', refundEndsNewOrder('NEW', [{ status: 'FAILED' }, { status: 'CANCELLED' }, { status: 'REFUNDED' }]), true);
eq('NEW order with a live or received charge stays', ['AWAITING', 'PENDING', 'CONFIRMED', 'PAID', 'MANUAL_REVIEW', 'REFUND_REQUESTED', 'REFUND_IN_PROGRESS'].map(s => refundEndsNewOrder('NEW', [{ status: s }])), [false, false, false, false, false, false, false]);
eq('an order that is not NEW is never ended by a refund', ['ACTIVE', 'PROVISIONING', 'SUSPENDED', 'EXPIRED', 'CANCELLED', 'PENDING_RENEWAL'].map(s => refundEndsNewOrder(s, [])), [false, false, false, false, false, false]);

// MON-05 — Mark paid reference
eq('the provider charge id is never replaced', [markPaidExternalRef('5301234567', '0xabc'), markPaidExternalRef('5301234567', undefined), markPaidExternalRef('5301234567', '')], [undefined, undefined, undefined]);
eq('a row without a reference takes the typed one, trimmed', [markPaidExternalRef(null, ' wire-7 '), markPaidExternalRef(undefined, 'r1'), markPaidExternalRef('  ', 'r2')], ['wire-7', 'r1', 'r2']);
eq('nothing typed, nothing stored: no write', [markPaidExternalRef(null, undefined), markPaidExternalRef(null, '   ')], [undefined, undefined]);

// ODT-020 — bulk confirm text
const money = (n: number) => `$${n.toFixed(2)}`;
const rows = [
  { id: 'PAY-1', kind: 'ORDER', orderId: 'ORD-1', gross: 25, status: 'AWAITING' },
  { id: 'PAY-2', kind: 'TOPUP', orderId: null, gross: 10.5, status: 'MANUAL_REVIEW' },
  { id: 'PAY-3', kind: 'ORDER', orderId: 'ORD-2', gross: 60, status: 'FAILED' },
];
const imp = bulkConfirmImpact(rows, money);
eq('bulk text: count and total first', imp[0], '3 payments, $95.50 in total');
eq('bulk text: orders, top-ups, review and failed are each named', [imp.some(l => l.startsWith('2 order payments')), imp.some(l => l.startsWith('1 top-up:')), imp.some(l => l.startsWith('1 payment is in manual review')), imp.some(l => l.startsWith('1 payment has the status Failed'))], [true, true, true, true]);
eq('bulk text: one plain awaiting top-up has no warning lines', bulkConfirmImpact([{ id: 'PAY-9', kind: 'TOPUP', orderId: null, gross: 5, status: 'AWAITING' }], money), ['1 payment, $5.00 in total', "1 top-up: the full invoiced amount is added to the client's balance", 'This cannot be undone here: a wrong confirmation is corrected by a refund or a balance adjustment']);

console.log(`refund-rules: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
