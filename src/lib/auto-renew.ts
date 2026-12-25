// Auto-renew charge execution (Phase 3, 2026-07-06; balance-only per owner
// decision 2026-08-22).
//
// The charge comes from the client's PORTAL BALANCE, full price or nothing —
// cards are not implemented, so there is no card leg and no partial charge.
// Insufficient balance → the attempt fails cleanly and the sweep moves the
// order into the client's grace window (retrying every 24h) or expires it —
// see sweep.ts. When a real card processor lands, its slot is the
// InsufficientBalance branch below.

import { prisma } from './prisma';
import { nextPaymentId, nextInvoiceId } from './id';
import { fmtDate } from './date';
import { money } from './money';
import { debitBalance, InsufficientBalance } from './balance';
import { renewalBaseMs, renewalPricing, consumeRenewalDiscountCycle } from './renewal';
import { planTermMs } from './plan-term';
import { sendEmail, autoRenewedEmail } from './email';
import { findRenewalInFlight, blocksBalanceRenewal, lockOrderForRenewal, clearWayForBalanceRenewal } from './renewal-charge';
import type { Prisma } from '@/generated/prisma/client';

export type OrderForAutoRenew = Prisma.OrderGetPayload<{ include: { plan: true; client: true } }>;

export type AutoRenewOutcome =
  | { renewed: true; newExpiry: Date; via: string }
  | { renewed: false; reason: string; alreadyRenewed?: boolean; notActive?: boolean; pendingPayment?: boolean };

class AutoRenewFail extends Error {}
// A benign non-failure: another writer (the sweep, or a concurrent top-up retry)
// already renewed this order since the snapshot — nothing to do, not a failure.
class AlreadyRenewed extends AutoRenewFail {}
// Likewise benign: the order left ACTIVE since the snapshot (admin cancel /
// suspend / "End order now") — the sweep must not treat it as a payment
// failure (grace bucket stomp, "top up and we'll retry" notice).
class NotActive extends AutoRenewFail {}
// Not a payment failure either: the client is already paying for this renewal
// (crypto visibly arriving) or funds are under verification. The sweep must not
// tell them "auto-renew failed — top up" (audit LC-04); it waits instead.
class PendingPayment extends AutoRenewFail {}

function pendingReason(p: { id: string; status: string }): string {
  return `payment ${p.id} for this order is already ${p.status === 'AWAITING' ? 'being confirmed' : 'under verification'}`;
}

function notifId() {
  return `n${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

export async function attemptAutoRenew(order: OrderForAutoRenew): Promise<AutoRenewOutcome> {
  if (!order.plan.renewalAllowed) return { renewed: false, reason: 'renewals are disabled for this plan' };

  // A renewal payment the client already started must not be stacked with an
  // automatic charge when money is visibly arriving on it (crypto confirming /
  // partially paid) or its funds are under verification (MANUAL_REVIEW) — that
  // would charge the client twice for the same term (re-review C2). Only
  // STAMPED (renewal-originated) awaiting charges count (R3): an AWAITING
  // PURCHASE charge under manual-fulfillment override is not a renewal in
  // flight.
  //   An awaiting renewal charge with NO transfer seen does not block any
  //   more (audit MON-02): the client opened the crypto pay screen and left,
  //   and that abandoned charge used to refuse auto-renew for up to 72 h —
  //   the order expired although the balance covered it. It is retired inside
  //   the transaction below, once the balance is known to cover the term.
  const blocking = (await findRenewalInFlight(prisma, order.id)).find(blocksBalanceRenewal);
  if (blocking) return { renewed: false, reason: pendingReason(blocking), pendingPayment: true };

  // Per-order renewal discount (admin grant) replaces the plan and client
  // discounts while active; otherwise max(client, plan) applies. renewalPricing
  // is the single source for all of them (audit B-6 parity).
  const pricing = renewalPricing(order.plan, order, order.client);
  const price = pricing.total;
  const paymentId = await nextPaymentId();
  const now = new Date();
  let newExpiry = now; // real value assigned in-tx from the FRESH expiry base
  const via = 'balance';

  try {
    await prisma.$transaction(async tx => {
      // Fresh in-tx re-read (review find): the sweep snapshot may be stale —
      // a client renewal committed in between moved expiresAt, and extending
      // from the stale base would swallow the period they just paid for. The
      // status guard mirrors the sweep's expiry-step TOCTOU re-read: never
      // charge an order that stopped being ACTIVE since the snapshot.
      // Serialize with the other renewal writers (R3) BEFORE reading state —
      // see clientRenewOrder: an uncommitted concurrent renewal is invisible
      // to plain reads; the row lock makes the loser wait and see it.
      // Payment rows first, then the order row — see lockOrderForRenewal.
      await lockOrderForRenewal(tx, order.id);
      const blockedNow = (await findRenewalInFlight(tx, order.id)).find(blocksBalanceRenewal);
      if (blockedNow) throw new PendingPayment(`${pendingReason(blockedNow)} — no charge attempted`);
      const freshOrd = await tx.order.findUnique({ where: { id: order.id }, select: { status: true, expiresAt: true, exception: true } });
      if (!freshOrd || freshOrd.status !== 'ACTIVE') {
        throw new NotActive(`order is ${freshOrd ? freshOrd.status.toLowerCase() : 'gone'} — no charge attempted`);
      }
      // Idempotency: renew-on-top-up and the sweep can both target one order.
      // Only an order still PAST its expiry is due; if a concurrent renewal
      // already pushed expiresAt into the future, skip — never stack a 2nd term.
      if (freshOrd.expiresAt && freshOrd.expiresAt.getTime() > now.getTime()) {
        throw new AlreadyRenewed('order already renewed (no longer past due) — no charge attempted');
      }
      // Anchor on the ORIGINAL expiry so an auto-renew that fires slightly
      // after the due instant (the sweep runs on a tick) produces a contiguous,
      // drift-free term rather than a fresh window from `now` (renewal-policy
      // PR). renewalBase floors to `now` when a full term from expiry would land
      // in the past (a sweep/app outage longer than one term, or grace >
      // duration) — CRITICAL here: without that floor a stale past-due expiry
      // would yield newExpiry ≤ now, the order would stay in the due set, and
      // the null-reset of autoRenewLastAttemptAt below would re-charge it every
      // tick. The floor guarantees newExpiry > now, so it charges exactly once.
      const termMs = planTermMs(order.plan);
      const base = renewalBaseMs(freshOrd.expiresAt, termMs, now);
      newExpiry = new Date(base.getTime() + termMs);

      const me = await tx.user.findUnique({ where: { id: order.clientId } });
      if (!me) throw new AutoRenewFail('client account not found');

      // Balance-only (owner decision 2026-08-22): full price from the portal
      // balance or no charge at all — cards are not implemented, so there is
      // no card leg and never a partial debit.
      const balance = Number(me.balance);
      if (balance < price) {
        throw new AutoRenewFail(`insufficient balance (${money(balance)} of ${money(price)}) — top up to renew`);
      }

      // The balance covers the term, so the renewal goes through: retire an
      // abandoned crypto renewal charge (MON-02). Done only now — on any
      // failure above the transaction rolls back and the charge stays live.
      // A funds signal that appeared since the read makes it blocking instead.
      const way = await clearWayForBalanceRenewal(tx, order.id, 'auto-renew');
      if (way.blockedBy) throw new PendingPayment(`${pendingReason(way.blockedBy)} — no charge attempted`);

      await tx.payment.create({
        data: {
          id: paymentId,
          orderId: order.id,
          clientId: order.clientId,
          provider: 'Balance',
          method: 'Auto-renew · balance',
          gross: price,
          fees: 0,
          net: price,
          status: 'CONFIRMED',
          confirmedAt: now,
          source: 'auto-renew',
          // Charge-time snapshot: did the per-order discount price this charge?
          renewalDiscountApplied: pricing.source === 'order',
        },
      });

      // $0 renewal (100% per-order grant or 100% client discount): nothing to
      // debit — debitBalance treats <= 0 as invalid, and the generic Error it
      // throws would escape AutoRenewFail handling and wedge the whole sweep
      // tick (adversarial review R2). The $0 CONFIRMED payment row above still
      // books the renewal; no ledger row for money that never moved.
      if (price > 0) {
        // Guarded in-tx debit (P1-1): `balance` came from the read above — if
        // a concurrent spend drained the account in between, fail the attempt
        // cleanly (tx rolls back, payment row included) and let the next
        // sweep tick retry.
        let newBal: number;
        try { newBal = await debitBalance(tx, order.clientId, price); }
        catch (e) {
          if (e instanceof InsufficientBalance) throw new AutoRenewFail('balance changed during charge');
          throw e;
        }
        await tx.balanceLedgerEntry.create({
          data: {
            userId: order.clientId, op: 'ORDER_DEBIT', amount: -price, balanceAfter: newBal,
            refOrderId: order.id, refPaymentId: paymentId, note: `Auto-renew of ${order.id}`,
          },
        });
      }

      const invoiceId = await nextInvoiceId(tx);
      await tx.invoice.create({
        data: { id: invoiceId, paymentId, orderId: order.id, clientId: order.clientId, amount: price },
      });

      await tx.order.update({
        where: { id: order.id },
        data: {
          expiresAt: newExpiry,
          status: 'ACTIVE',
          renewalBucket: 'RENEWED',
          lastReminderAt: null,
          autoRenewLastAttemptAt: null,
          exception: freshOrd.exception === 'RENEWAL_NOT_EXTENDED' ? null : freshOrd.exception,
        },
      });
      // Consume one discount cycle ONLY when the discount priced this charge
      // (atomic guarded decrement — never below 0, never eats a concurrent
      // re-grant; indefinite/exhausted are excluded by the SQL guard).
      if (pricing.source === 'order') await consumeRenewalDiscountCycle(tx, order.id);

      await tx.log.create({
        data: {
          actorId: null, action: 'ORDER.EXTEND', objectType: 'ORDER', objectId: order.id,
          detail: `Auto-renewed by sweep · ${via} · ${money(price)} · new expiry ${newExpiry.toISOString().slice(0, 10)}`,
        },
      });
      await tx.notification.create({
        data: {
          id: notifId(), userId: order.clientId,
          title: `Order ${order.id} auto-renewed — new expiry ${fmtDate(newExpiry)}`,
          kind: 'SUCCESS', link: `/orders/${order.id}`,
        },
      });
    });
  } catch (e) {
    if (e instanceof AlreadyRenewed) return { renewed: false, reason: e.message, alreadyRenewed: true };
    if (e instanceof NotActive) return { renewed: false, reason: e.message, notActive: true };
    if (e instanceof PendingPayment) return { renewed: false, reason: e.message, pendingPayment: true };
    if (e instanceof AutoRenewFail) return { renewed: false, reason: e.message };
    throw e;
  }

  return { renewed: true, newExpiry, via };
}

// Immediately retry auto-renew for a client's orders that are past their expiry
// but still ACTIVE (their grace window) with auto-renew on — called right after a
// balance TOP-UP commits. Without this a client who tops up mid-grace waits for
// the throttled sweep retry (AUTORENEW_RETRY_MS = 24h) and, if their grace window
// is shorter, the order expires despite the client now having funds (the ORD-50006
// case). Best-effort: the 5-minute sweep stays the backstop; a per-order failure
// (still short, or a concurrent renewal) does not block the others. attemptAutoRenew
// carries all the guards (FOR UPDATE, pending-charge, balance, not-due idempotency),
// so calling it here alongside the sweep is race-safe and can't double-extend.
export async function retryAutoRenewAfterTopUp(clientId: string): Promise<void> {
  // Fully best-effort: this runs AFTER a balance credit has already committed, so
  // nothing here (not even the scan) may surface as a caller-visible failure —
  // the 5-minute sweep is the backstop. Errors are logged, not thrown.
  try {
    const now = new Date();
    const due = await prisma.order.findMany({
      where: { clientId, status: 'ACTIVE', autoRenew: true, expiresAt: { lte: now } },
      include: { plan: true, client: true },
    });
    for (const o of due) {
      try {
        const outcome = await attemptAutoRenew(o);
        if (outcome.renewed) {
          await sendEmail({ to: o.client.email, ...autoRenewedEmail(o.id, fmtDate(outcome.newExpiry), outcome.via) });
        }
      } catch (e) {
        console.error('[auto-renew] retry-after-top-up failed for order', o.id, e);
      }
    }
  } catch (e) {
    console.error('[auto-renew] retry-after-top-up scan failed for client', clientId, e);
  }
}
