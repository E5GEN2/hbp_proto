// Refund rules shared by the order cancel, the refund completion, the admin
// order page and the tests. Pure file: no database, no env.

/** Payment statuses that keep a refund case open on an order: a client asked
 *  for a refund, a refund is being sent, or funds arrived and are not accepted
 *  yet. A payment that is simply CONFIRMED does not: it is money that was
 *  received and kept (an earlier term of a renewed order, for example). */
export const REFUND_CASE_OPEN = ['REFUND_REQUESTED', 'REFUND_IN_PROGRESS', 'MANUAL_REVIEW'] as const;

/** Statuses of a payment whose money reached us at some point. */
const MONEY_RECEIVED = ['CONFIRMED', 'PAID', 'REFUND_REQUESTED', 'REFUND_IN_PROGRESS', 'REFUNDED', 'MANUAL_REVIEW'];

type Num = number | string | { toString(): string } | null | undefined;
type Pay = { status: string; createdAt: Date | string; gross?: Num; refundedAmount?: Num };
const cents = (v: Num) => Math.round(Number(v) * 100);

/** A refunded payment whose refund was smaller than the charge. */
export function partlyRefunded(p: Pay): boolean {
  return (p.status === 'REFUNDED' || p.status === 'REFUND_IN_PROGRESS')
    && p.refundedAmount != null && p.gross != null && cents(p.refundedAmount) < cents(p.gross);
}

/** The newest payment of the order whose money reached us, or null. */
export function newestReceived<P extends Pay>(payments: P[]): P | null {
  let best: P | null = null;
  for (const p of payments) {
    if (!MONEY_RECEIVED.includes(p.status)) continue;
    if (!best || new Date(p.createdAt).getTime() > new Date(best.createdAt).getTime()) best = p;
  }
  return best;
}

/** Does cancelling this order leave a refund question open?
 *  Yes when the order is paid, unless the newest payment that reached us was
 *  already refunded or its refund is being sent: then the money of the present
 *  term is handled, and raising "refund pending" again would invite a second
 *  refund of an older payment. A paid order with no payment row (a comp or an
 *  admin override) keeps the old answer: yes. */
export function cancelLeavesRefundQuestion(orderPaid: boolean, payments: Pay[]): boolean {
  if (!orderPaid) return false;
  const newest = newestReceived(payments);
  if (!newest || !(newest.status === 'REFUNDED' || newest.status === 'REFUND_IN_PROGRESS')) return true;
  // A part refund leaves the rest of the charge undecided: the question stays.
  return partlyRefunded(newest);
}

/** After a refund is completed: is the refund case of the order still open?
 *  `others` are the order's other payments. Open while one of them is under a
 *  request, a refund in progress or manual review; and while a payment that
 *  was received AFTER the refunded one is still kept — the refund of an older
 *  term does not answer the question about the present term. */
export function refundCaseStillOpen(others: { status: string; createdAt?: Date | string }[], refundedAt?: Date | string): boolean {
  const t = refundedAt === undefined ? null : new Date(refundedAt).getTime();
  return others.some(p => (REFUND_CASE_OPEN as readonly string[]).includes(p.status)
    || (t !== null && p.createdAt !== undefined && (p.status === 'CONFIRMED' || p.status === 'PAID') && new Date(p.createdAt).getTime() > t));
}

/** Statuses of a payment that can still pay for, or is paying for, a NEW
 *  order. While one exists the order must stay; with none left after a
 *  refund the order is dead and only holds seats. */
export const KEEPS_NEW_ORDER = ['AWAITING', 'PENDING', 'CONFIRMED', 'PAID', 'MANUAL_REVIEW', 'REFUND_REQUESTED', 'REFUND_IN_PROGRESS'] as const;
export function refundEndsNewOrder(orderStatus: string, others: { status: string }[]): boolean {
  return orderStatus === 'NEW' && !others.some(p => (KEEPS_NEW_ORDER as readonly string[]).includes(p.status));
}

/** Mark paid: the reference an admin types must never replace the id of the
 *  charge at the payment provider (the webhook and the reconciler find the
 *  charge by it). It is stored only when the row has no reference yet. */
export function markPaidExternalRef(existing: string | null | undefined, typed: string | null | undefined): string | undefined {
  const t = typed?.trim();
  if (existing && existing.trim()) return undefined; // keep what is there
  return t || undefined;
}
