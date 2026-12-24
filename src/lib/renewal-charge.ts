// One definition of "a renewal payment is in flight on this order" for every
// writer that must respect it: auto-renew, the client's one-click renewal and
// the sweep (expiry give-up + proxy release). Audit 2026-12 LC-04 / MON-02.
//
// Before this module each caller carried its own copy of the query and all of
// them treated ANY awaiting renewal charge the same way. That was wrong in
// both directions:
//   • an ABANDONED crypto charge (the client opened the pay screen and left)
//     blocked a renewal from the balance for up to 72 h, so an order could
//     expire although the balance covered it (MON-02);
//   • a charge that the client really was paying did not stop the sweep from
//     releasing the very proxies the payment was for (LC-04).
//
// The pure predicates below are unit-tested (scripts/test-renewal-charge.ts).
// The two DB helpers only read/write through the transaction they are given.

import type { Prisma } from '@/generated/prisma/client';
import type { PayHold } from './expiry';

type Tx = Prisma.TransactionClient;

/** Past the end of grace, an in-flight payment keeps the order's proxies for
    at most this long. Counted from the END OF GRACE, not from the payment's
    creation, so opening a new charge can never restart the clock. Equal to
    the sweep's 72 h reaper for awaiting charges. */
export const HOLD_AFTER_GRACE_MS = 72 * 3_600_000;

/** A charge on which NOWPayments has seen no transfer holds only this long —
    enough to send the coins and for the 5-minute reconciler to mirror
    "confirming". Counted from the charge's creation, but never from later
    than the END OF GRACE: /api/checkout/repay re-issues a charge on demand
    (new row, new createdAt), and a clock that restarted with each re-issue
    would be a free 72 h extension of every term. So with no transfer seen,
    nothing holds past grace end + 2 h, however often the charge is re-opened. */
export const NO_TRANSFER_HOLD_MS = 2 * 3_600_000;

// NOWPayments statuses that mean coins are visibly on their way or arrived.
// `finished` is included: between the API saying finished and our settle
// committing, the row is still AWAITING.
const FUNDS_STATUSES = ['confirming', 'confirmed', 'sending', 'partially_paid', 'finished'] as const;

export function fundsSignal(npStatus: string | null | undefined): boolean {
  return (FUNDS_STATUSES as readonly string[]).includes(npStatus ?? '');
}

export type ChargeLike = {
  status: string;
  npStatus: string | null;
  createdAt: Date;
  // null = an initial-purchase charge; true/false = a renewal charge (the
  // charge-time snapshot handleRenewal / auto-renew always stamp).
  renewalDiscountApplied: boolean | null;
};

/** A payment that says "a renewal of this order is being paid or verified". */
export function isRenewalInFlight(p: ChargeLike): boolean {
  if (p.status === 'MANUAL_REVIEW') return true; // funds under verification — any charge of the order
  return p.status === 'AWAITING' && p.renewalDiscountApplied !== null;
}

/** Must a renewal from the BALANCE wait for this payment? Yes when money is
    under verification or visibly arriving: charging the balance on top would
    bill one term twice. */
export function blocksBalanceRenewal(p: ChargeLike): boolean {
  if (p.status === 'MANUAL_REVIEW') return true;
  return p.status === 'AWAITING' && p.renewalDiscountApplied !== null && fundsSignal(p.npStatus);
}

/** An awaiting renewal charge with no transfer seen. A renewal from the
    balance may retire it: if the client pays it late after all, the existing
    resurrect path credits that money to the balance (settle-payment.ts), so
    nothing is lost and nothing is charged twice for the term. */
export function isAbandonable(p: ChargeLike): boolean {
  return p.status === 'AWAITING' && p.renewalDiscountApplied !== null && !fundsSignal(p.npStatus);
}

/** Prisma `payments` include for a page that needs payHold(). */
export const IN_FLIGHT_INCLUDE = {
  where: { OR: [{ status: 'MANUAL_REVIEW' as const }, { status: 'AWAITING' as const, renewalDiscountApplied: { not: null } }] },
  select: { status: true, npStatus: true, createdAt: true, renewalDiscountApplied: true },
};

/** Client pages: is money for this order visibly on its way or under
    verification? Then the server refuses any renewal (blocksBalanceRenewal),
    so the Renew button is hidden and the order reads "Payment confirming"
    instead of "Past due". An awaiting charge with no transfer seen does not
    count: the client may still renew from the balance (it retires that charge).
    The Renew button is hidden for both non-empty answers. */
export function payHold(payments: ChargeLike[]): PayHold {
  const blocking = payments.filter(blocksBalanceRenewal);
  if (!blocking.length) return '';
  // A partial transfer never confirms by itself — do not call it "confirming"
  // unless another payment of the order really is.
  return blocking.every(p => p.status === 'AWAITING' && p.npStatus === 'partially_paid') ? 'underpaid' : 'confirming';
}

/** Does this payment hold the sweep? While it does: no "auto-renew failed"
    notice or attempt stamp, an auto-renew order past grace is not expired,
    and the proxies are not released. Valid inside grace as well (there the
    72 h bound is far away and only the 2 h no-transfer window matters). */
export function holdsPastGrace(p: ChargeLike, graceEndMs: number, nowMs: number): boolean {
  if (!isRenewalInFlight(p)) return false;
  if (nowMs >= graceEndMs + HOLD_AFTER_GRACE_MS) return false; // hard bound, whatever the payment says
  if (blocksBalanceRenewal(p)) return true;                   // money seen or under verification
  // A charge of any age that is still open when grace ends gets a short fixed
  // hold from GRACE END: coins sent in the last minutes of grace need a few
  // minutes to show at NOWPayments, and releasing the proxies at that instant
  // is the exact LC-04 loss. Counted from grace end, so it cannot be extended.
  if (nowMs >= graceEndMs && nowMs < graceEndMs + GRACE_END_HOLD_MS) return true;
  // Just opened — give the transfer time to show. min(): see NO_TRANSFER_HOLD_MS.
  return nowMs < Math.min(p.createdAt.getTime(), graceEndMs) + NO_TRANSFER_HOLD_MS;
}

/** See holdsPastGrace: every open renewal charge holds this long after grace end. */
export const GRACE_END_HOLD_MS = 30 * 60_000;

const IN_FLIGHT_SELECT = { id: true, status: true, npStatus: true, createdAt: true, renewalDiscountApplied: true, clientId: true } as const;

/** The order's in-flight payments (at most one AWAITING row exists per order —
    payments_one_awaiting_per_order — plus any MANUAL_REVIEW rows). */
export async function findRenewalInFlight(db: Tx, orderId: string) {
  return db.payment.findMany({
    where: { orderId, OR: [{ status: 'MANUAL_REVIEW' }, { status: 'AWAITING', renewalDiscountApplied: { not: null } }] },
    select: IN_FLIGHT_SELECT,
    orderBy: { createdAt: 'asc' },
  });
}

/** Sweep helper: is the order held past grace by a payment in flight? */
export async function heldPastGrace(db: Tx, orderId: string, graceEndMs: number, nowMs: number): Promise<boolean> {
  const rows = await findRenewalInFlight(db, orderId);
  return rows.some(p => holdsPastGrace(p, graceEndMs, nowMs));
}

/** Lock the order's payment rows, then the order row. Every balance-renewal
    writer calls this FIRST. Payments before the order is the lock order the
    crypto settle and waiveRefundInTx already use (payment row → order row);
    taking them the other way round here could deadlock against a settle. */
export async function lockOrderForRenewal(tx: Tx, orderId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM payments WHERE "orderId" = ${orderId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;
}

/** Inside a balance-renewal transaction, AFTER lockOrderForRenewal and after
    the caller knows the renewal will go through: return the payment that
    forbids the renewal, or retire the abandoned charge and return null.

    The retire is guarded on the row still being AWAITING with no funds signal
    (null-safe: a never-polled charge has npStatus NULL). If a signal arrived
    since the read, the charge is treated as blocking — never retire a charge
    money is moving on. */
export async function clearWayForBalanceRenewal(
  tx: Tx, orderId: string, by: string,
): Promise<{ blockedBy: { id: string; status: string } | null; retired: string[] }> {
  const rows = await findRenewalInFlight(tx, orderId);
  const blocker = rows.find(blocksBalanceRenewal);
  if (blocker) return { blockedBy: { id: blocker.id, status: blocker.status }, retired: [] };
  const retired: string[] = [];
  for (const p of rows.filter(isAbandonable)) {
    const r = await tx.payment.updateMany({
      where: {
        id: p.id, status: 'AWAITING',
        OR: [{ npStatus: null }, { npStatus: { notIn: [...FUNDS_STATUSES] } }],
      },
      data: { status: 'FAILED' },
    });
    if (r.count === 0) return { blockedBy: { id: p.id, status: 'AWAITING' }, retired };
    retired.push(p.id);
    // Tell the client, in the same transaction. Without this the retired
    // charge is just a FAILED row and every client surface would read it as
    // "payment window closed — pay again" on an order that was just renewed.
    await tx.notification.create({
      data: {
        id: `n${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, userId: p.clientId, kind: 'INFO', link: `/orders/${orderId}`,
        title: `Crypto payment ${p.id} for order ${orderId} is no longer needed — the order was renewed from your balance. Anything sent to that address is added to your balance.`,
      },
    });
    await tx.log.create({
      data: {
        actorId: null, action: 'PAYMENT.FAIL', objectType: 'PAYMENT', objectId: p.id,
        detail: `Unpaid crypto renewal charge retired — order ${orderId} was renewed from the balance (${by}). A late payment on this charge is credited to the balance.`,
      },
    });
  }
  return { blockedBy: null, retired };
}

/** Was the order renewed AFTER its newest DEAD direct crypto charge was
    opened? Then that charge is superseded and the "get a fresh address"
    recovery for it must not be offered: it would mint a second renewal charge
    for an order that already got its term. Two ways to get here: a balance
    renewal retired the charge (above), or the client re-issued it and paid
    the re-issue. A charge that failed for the NEXT term stays recoverable —
    nothing was confirmed after it was opened. */
export async function renewalChargeSuperseded(db: Tx, orderId: string): Promise<boolean> {
  const dead = await db.payment.findFirst({
    where: { orderId, provider: 'NOWPayments', payAddress: { not: null }, status: { in: ['FAILED', 'CANCELLED'] } },
    orderBy: { createdAt: 'desc' },
    select: { id: true, createdAt: true },
  });
  if (!dead) return false;
  const later = await db.payment.findFirst({
    where: { orderId, id: { not: dead.id }, status: 'CONFIRMED', renewalDiscountApplied: { not: null }, confirmedAt: { gt: dead.createdAt } },
    select: { id: true },
  });
  return later !== null;
}

/** Past this point a NEW renewal charge can no longer be paid in time: with no
    transfer seen, nothing holds the proxies after grace end + 2 h
    (NO_TRANSFER_HOLD_MS), and a re-issue does not restart that clock. A charge
    issued in the last minutes would hand the client an address and release
    their proxies before the transfer shows. Refuse instead, 30 min early. */
export const LATE_CHARGE_MARGIN_MS = 30 * 60_000;
export function tooLateForNewCharge(graceEndMs: number, nowMs: number): boolean {
  return nowMs >= graceEndMs + NO_TRANSFER_HOLD_MS - LATE_CHARGE_MARGIN_MS;
}
export const TOO_LATE_COPY = 'The renewal window for this order is closing and its proxies are about to be released — a new payment could not be confirmed in time. Start a new order, or message support if you have already paid.';
