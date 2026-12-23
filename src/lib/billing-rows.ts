// Amount and date shown for one payment row on the client Billing page.
// Pure (no Prisma, no React) so the money figure is unit-tested
// (scripts/test-billing-rows.ts).
//
// Audit CLI-01: the page printed the full payment (`gross`) for every refunded
// row, so a partial refund ($30 of $90) read "+ $90". The order page, the
// dashboard and the bell use `refundedAmount ?? gross`; the ledger now does
// too. initiateRefund bounds the stored amount to (0, gross], so the
// out-of-range fallback below only ever meets legacy rows.
import { money } from './money';

export type BillingRowInput = {
  status: string;
  gross: number;
  refundedAmount: number | null;
  createdAt: Date;
  refundedAt: Date | null;
  /** Pass it when known. A refund of a payment that was NEVER confirmed
      (returned from manual review, e.g. a part-paid deposit) has no "of $X
      paid" note: the client did not pay the invoiced $X. */
  confirmedAt?: Date | null;
};

export type BillingRowView = {
  /** Main figure of the Amount cell, e.g. "+ $30". */
  amount: string;
  /** Green: money that has actually come back to the client. */
  positive: boolean;
  /** Second line of the Amount cell for a partial refund, e.g. "of $90 paid". */
  amountNote: string | null;
  /** Set for a completed refund: when the refund was recorded. The Date cell
   *  keeps the payment date on its first line. */
  refundedAt: Date | null;
};

/** A stored refund amount is used only when it is a real part of the payment
 *  (0 < x <= gross). Anything else falls back to the full payment, which is
 *  what a legacy row with no stored amount means. */
function refundPortion(gross: number, refundedAmount: number | null): number {
  if (refundedAmount == null || !Number.isFinite(refundedAmount)) return gross;
  if (refundedAmount <= 0 || refundedAmount > gross) return gross;
  return refundedAmount;
}

export function billingRowView(p: BillingRowInput): BillingRowView {
  const refunded = p.status === 'REFUNDED';
  const refunding = p.status === 'REFUND_IN_PROGRESS';
  if (!refunded && !refunding) {
    return { amount: money(p.gross), positive: false, amountNote: null, refundedAt: null };
  }
  const part = refundPortion(p.gross, p.refundedAmount);
  // Compare in cents: 30.00 vs 30.000000001 must not read as partial.
  const partial = Math.round(part * 100) < Math.round(p.gross * 100);
  return {
    // "+" only once the money is back; while the refund is in progress the
    // figure is the amount being returned, not yet received.
    amount: (refunded ? '+ ' : '') + money(part),
    positive: refunded,
    amountNote: partial && p.confirmedAt !== null ? `of ${money(p.gross)} paid` : null,
    refundedAt: refunded ? p.refundedAt : null,
  };
}
