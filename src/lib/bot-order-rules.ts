// Pure rules for the Telegram bot's order API (no database, no network), so
// they unit-test standalone.
import { transferDetected, serverWindowClosed } from './crypto-window';

// Money seen by the processor on a charge. 'finished' counts too: the webhook
// writes it on the row before the order is settled, and a settle that fails
// is repeated later, so for a moment a FAILED or AWAITING charge can carry it.
const moneySeen = (npStatus: string | null) => transferDetected(npStatus) || npStatus === 'finished';

export type UnpaidCharge = {
  payCurrency: string | null; payAddress: string | null;
  npStatus: string | null; payExpiresAt: Date | null;
};

/**
 * The bot asks for a plan the buyer already has an unpaid order for.
 *  'resume'  — answer with the charge that exists. Its address stays the one
 *              the buyer was given, so coins already sent (and not reported
 *              by the processor yet) still land on a live order.
 *  'replace' — cancel the unpaid order and place a new one.
 * A charge is replaced only when it cannot be paid any more, or when the
 * buyer asked for something else (another coin, another quantity).
 */
export function repeatOrderAction(
  charge: UnpaidCharge | null,
  order: { qty: number },
  wanted: { coin: string; qty: number },
  now: Date,
): 'resume' | 'replace' {
  if (!charge) return 'replace';
  if (moneySeen(charge.npStatus)) return 'resume'; // money is moving or has arrived: never touch it
  if (!charge.payAddress || serverWindowClosed(charge.npStatus)) return 'replace';
  if (charge.payExpiresAt && charge.payExpiresAt.getTime() <= now.getTime()) return 'replace';
  const sameCoin = (charge.payCurrency ?? '').toUpperCase() === wanted.coin.toUpperCase();
  return sameCoin && order.qty === wanted.qty ? 'resume' : 'replace';
}

/**
 * "Trial already used" was answered for an order that never started. It may be
 * cleared (cancelled, so the buyer can try again) only when no money can be on
 * it: the order is still NEW, never activated, and none of its charges is
 * waiting, paid, or under review.
 */
const BLOCKS_RETRY = new Set(['AWAITING', 'PENDING', 'CONFIRMED', 'PAID', 'FREE', 'MANUAL_REVIEW', 'REFUND_REQUESTED', 'REFUND_IN_PROGRESS', 'REFUNDED', 'REPLACEMENT']);
export function deadTrialOrder(order: { status: string; activatedAt: Date | null; payments: { status: string; npStatus: string | null }[] }): boolean {
  if (order.status !== 'NEW' || order.activatedAt) return false;
  return order.payments.every(p => !BLOCKS_RETRY.has(p.status) && !moneySeen(p.npStatus));
}
