/**
 * Cross-surface transition library.
 *
 * Every admin mutation that affects the client portal goes through one of these
 * functions. Each one runs in a Prisma transaction, writes an audit Log entry,
 * and (when relevant) creates a Notification the client sees in their bell.
 *
 * Keep the rules here — the API routes / server actions are just thin wrappers.
 */

import { cancelLeavesRefundQuestion, markPaidExternalRef, newestReceived, partlyRefunded, refundCaseStillOpen, refundEndsNewOrder } from './refund-rules';
import { credBusy } from './credential-rules';
import { prisma } from './prisma';
import { nextInvoiceId, nextOrderId, nextPaymentId, nextUserId, nextProxyIdBatch, nextAssignmentId } from './id';
import { renewalBaseMs, extendedExpiry, healNotice, renewalPricing, consumeRenewalDiscountCycle, orderRenewalDiscountActive } from './renewal';
import { fmtDate } from './date';
import { money } from './money';
import { sendTelegram, sendAdminTelegram, adminNewOrderAlert, flushTelegram, type TelegramOutbox } from './telegram';
import { sendEmail, incidentEmail, proxiesReadyEmail, escapeHtml, autoRenewFailedExpiredEmail } from './email';
import { appUrl } from './app-url';
import { creditBalance, debitBalance, roundCents, InsufficientBalance } from './balance';
import { retryAutoRenewAfterTopUp } from './auto-renew';
import { isInstantMethod, assertNewOrderBounds, resolveCustomExpiry, newOrderMoney, applyCustomExpiry } from './new-order-policy';
import { passwordPolicyError, generateTempPassword } from './password-policy';
import { loadTierGraceHours, orderGraceHours, renewalClosed } from './grace';
import { planTermMs, isPromoPlan, termShort } from './plan-term';
import { promoInputError, PROMO_FORCED_FIELDS } from './promo';
import { orderBucket } from './order-signals';
import { findRenewalInFlight, blocksBalanceRenewal, lockOrderForRenewal, clearWayForBalanceRenewal } from './renewal-charge';
import { renewalStale, RENEWAL_STALE_COPY } from './expiry';
import { resolveDepositCredit } from './deposit-received';
import { releaseProxyRow, upstreamResetOnInTx, passwordHash } from './upstream/release';
import { releasedProxyData, resetDoneData, RESET_COPY, RESET_STEPS, xgodoRef, xgodoLinkId, resetLeased, manualOptions, needsResetBeforePool, xgodoLinkShapeError } from './upstream/reset-rules';
import { xgodoConfigured } from './upstream/xgodo';
import { requireEmptyProviderWhitelist, clearWhitelistsNow } from './proxy-whitelist';
import { endOrderNowGate, endOrderPlan, endOrderClientNotice, END_ORDER_NOW_STATUSES, END_ORDER_REASON_MAX } from './end-order';
import bcrypt from 'bcryptjs';
import type { Prisma, LogObjectType, NotificationKind, OrderException } from '@/generated/prisma/client';

type Tx = Prisma.TransactionClient;
type Actor = { id: string; name?: string };

// Batched assignment ids — sequence-backed (see lib/id.ts), atomic under
// concurrency; the old table-scan max+1 raced (audit B-5).
async function newAssignmentIds(tx: Tx, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) ids.push(await nextAssignmentId(tx));
  return ids;
}

async function notify(tx: Tx, userId: string, title: string, kind: NotificationKind = 'INFO', link?: string) {
  await tx.notification.create({
    data: {
      id: `n${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      userId, title, kind, link,
    },
  });
}

async function log(tx: Tx, actorId: string | null, action: string, objectType: LogObjectType, objectId: string | null, detail: string) {
  await tx.log.create({
    data: { actorId, action, objectType, objectId, detail },
  });
}

/* ════════════════════════════════════════════════════════════════════════
   PAYMENTS
   ════════════════════════════════════════════════════════════════════════ */

/**
 * Admin marks an awaiting/pending/failed payment as confirmed.
 * Propagates to: order activation, proxy assignment, credentials, invoice.
 */
export async function markPaymentPaid({
  paymentId, actor, source, externalRef, receivedAmount,
}: {
  paymentId: string; actor: Actor; source?: string; externalRef?: string;
  // Deposits only (audit MON-01): what actually arrived, when it is less than
  // the invoiced amount. Omitted → the full invoiced amount, as before.
  receivedAmount?: number;
}) {
  // Built inside the tx, sent after commit (no HTTP inside $transaction).
  let adminAlert: string | null = null;
  let toppedUpClientId: string | null = null; // set when this confirm credited a balance top-up
  const emailOutbox: { to: string; subject: string; html: string; text?: string }[] = [];
  const telegramOutbox: TelegramOutbox = [];
  const result = await prisma.$transaction(async tx => {
    const pay = await tx.payment.findUnique({
      where: { id: paymentId },
      include: { order: { include: { plan: true } }, client: true },
    });
    if (!pay) throw new Error('Payment not found');
    if (!['AWAITING', 'PENDING', 'FAILED', 'MANUAL_REVIEW'].includes(pay.status)) {
      throw new Error(`Cannot mark paid from status ${pay.status}`);
    }

    const now = new Date();

    // Lock the payment row and look at its status again (payment row before
    // the order row — the lock order settle and the balance-renewal writers
    // use). markPaidAction routes a DEAD renewal charge (FAILED / CANCELLED /
    // MANUAL_REVIEW on a live order) to the settle path, which credits it to
    // the balance instead of extending the order (approach A) — but it decides
    // that from a read outside this transaction. A balance renewal can retire
    // an AWAITING renewal charge in between (audit MON-02); the flip below
    // accepts FAILED, so without this check the order would be extended twice:
    // once from the balance, once here. Refuse and let the admin click again —
    // the second click takes the right route.
    if (pay.orderId) {
      const cur = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM payments WHERE id = ${paymentId} FOR UPDATE`;
      const lockedStatus = cur[0]?.status;
      const deadCharge = lockedStatus === 'FAILED' || lockedStatus === 'CANCELLED' || lockedStatus === 'MANUAL_REVIEW';
      const liveOrder = pay.order && pay.order.status !== 'NEW' && pay.order.status !== 'CANCELLED';
      // The order too: a refund completed on another charge of this order
      // locks every payment of it and can cancel a NEW order (MON-06). After
      // our lock its result is committed, so a stale NEW here would revive it.
      const freshOrd = await tx.order.findUnique({ where: { id: pay.orderId }, select: { status: true } });
      if (lockedStatus !== pay.status || (deadCharge && liveOrder) || freshOrd?.status !== pay.order?.status) {
        throw new Error('This payment changed while you were confirming it — reload and try again.');
      }
    }

    // A part-payment can only be accepted on a deposit: a balance credit is
    // divisible, an order is not (an order that received less than its price
    // is refunded, or confirmed in full by the admin's own decision).
    if (receivedAmount !== undefined && pay.orderId) {
      throw new Error('Amount received applies to balance deposits only — an order payment is confirmed in full or refunded.');
    }
    const invoiced = Number(pay.gross);
    const credit = resolveDepositCredit(invoiced, pay.orderId ? undefined : receivedAmount);

    // Status-guarded flip: MANUAL_REVIEW (and FAILED) are also auto-settle
    // targets now (settleAwaitingPayment resurrect), so a finished IPN /
    // reconcile can settle this row between the read above and here. Keying the
    // flip on the settleable statuses makes a lost race match 0 rows → abort
    // before crediting/assigning, so money moves exactly once (audit C5).
    const flip = await tx.payment.updateMany({
      where: { id: paymentId, status: { in: ['AWAITING', 'PENDING', 'FAILED', 'MANUAL_REVIEW'] } },
      data: {
        // The typed reference never replaces the provider's charge id
        // (audit MON-05): it is kept in the PAYMENT.CONFIRM log line below.
        status: 'CONFIRMED', confirmedAt: now, source, externalRef: markPaidExternalRef(pay.externalRef, externalRef),
        // Part-paid deposit: the row now records what was really received, in
        // the SAME guarded write as the status flip — so Revenue, the client's
        // Billing row, the invoice and the ledger all carry one figure. The
        // invoiced amount stays readable in the PAYMENT.CONFIRM log line.
        // invoicedAmount keeps the original figure on the row and marks it for
        // the reconciler's late-remainder watch (np-reconcile.ts).
        ...(credit.partial ? { gross: credit.amount, net: Math.max(0, roundCents(credit.amount - Number(pay.fees))), invoicedAmount: invoiced } : {}),
      },
    });
    if (flip.count === 0) throw new Error('This payment was just settled — reload to see its current state.');

    if (pay.order) {
      const ord = pay.order;
      const plan = ord.plan;
      // A cancelled order must not be silently revived by confirming a payment:
      // its proxies were released and its cancellation was communicated to the
      // client. Auto-settle parks this case for a human (settle-payment.ts);
      // here the human IS present, so say what the choice is rather than
      // half-reactivating behind their back (re-review C13).
      if (ord.status === 'CANCELLED') {
        throw new Error(`Order ${ord.id} is cancelled — refund this payment, or reinstate the order first.`);
      }
      // Discriminate initial purchase vs renewal charge by order.status, exactly
      // like settleAwaitingPayment (audit 2B). A NON-NEW order is already
      // settled and this payment RENEWS it: MarkPaid used to run the new-order
      // path below unconditionally — re-assigning a SECOND set of proxies and
      // stamping expiresAt = now + duration, which SWALLOWED the client's
      // remaining paid term. Extend instead (re-provision only an EXPIRED order,
      // whose proxies were released at expiry).
      if (ord.status !== 'NEW') {
        // Backstop (markPaidAction routes this case to the settle path, which
        // credits the balance): a trial is never renewed. The throw rolls the
        // CONFIRMED flip back.
        if (isPromoPlan(plan)) throw new Error('A trial order cannot be renewed — credit this payment to the client balance or refund it.');
        const invoiceId = await nextInvoiceId();
        const existing = await tx.invoice.findUnique({ where: { paymentId } });
        if (!existing) {
          await tx.invoice.create({ data: { id: invoiceId, paymentId, orderId: ord.id, clientId: ord.clientId, amount: pay.gross } });
        }
        // Fresh in-tx re-read: extend from the CURRENT expiry (a concurrent
        // renewal may have moved it since the read at the top of the tx), and
        // re-check CANCELLED — the line-level mirror of settle-payment's
        // renewal branch (review: a cancel committing between the two reads
        // would otherwise stamp "renewed" onto a dead order). The throw rolls
        // back the CONFIRMED flip and invoice.
        // KNOWN, declined 2026-09-08 ("rabbit hole B"): no orders FOR UPDATE here —
        // a concurrent endOrderNow / cancel between this read and the plain
        // extend below is written back as ACTIVE with 0 proxies (ms window,
        // admin-only trigger); extendOrder shows the lock that closes it.
        const freshOrd = await tx.order.findUnique({ where: { id: ord.id }, select: { status: true, expiresAt: true, exception: true, activatedAt: true } });
        if (!freshOrd) throw new Error(`Order ${ord.id} vanished during mark-paid`);
        if (freshOrd.status === 'CANCELLED') {
          throw new Error(`Order ${ord.id} is cancelled — refund this payment, or reinstate the order first.`);
        }
        const reproOrd = { id: ord.id, qty: ord.qty, region: ord.region, activatedAt: freshOrd.activatedAt, autoProvision: ord.autoProvision, plan: { carrier: plan.carrier, pool: plan.pool, durationDays: plan.durationDays, promo: plan.promo, termHours: plan.termHours } };
        const repro = freshOrd.status === 'EXPIRED' ? await reprovisionRenewedOrder(tx, reproOrd, actor.id, now) : null;
        if (repro) {
          await tx.order.update({ where: { id: ord.id }, data: repro.data });
          await log(tx, actor.id, 'ORDER.EXTEND', 'ORDER', ord.id,
            `Renewal confirmed via MarkPaid · re-provisioned ${repro.assignedCount}/${ord.qty}${repro.fullyAssigned ? '' : ' · PAID_NOT_PROVISIONED'}`);
          await notify(tx, ord.clientId,
            repro.fullyAssigned
              ? `Order ${ord.id} renewed — ${ord.qty} fresh ${ord.qty === 1 ? 'proxy' : 'proxies'} assigned`
              : `Order ${ord.id} renewed — proxies are being provisioned`,
            'SUCCESS', `/orders/${ord.id}`);
        } else {
          // Anchor on the ORIGINAL expiry, not now (renewal-policy PR): a
          // renewal extends from when the order was due to end. In grace the
          // proxies are still bound → reprovision returned null → this
          // plain-extend runs, and expiresAt is in the (recent) past; anchoring
          // there keeps the term contiguous instead of gifting the grace days.
          // renewalBase floors to `now` if a full term would land wholly in the
          // past, so an admin MarkPaid on a long-dead order can't stamp a
          // past-dated expiry (no block on admin paths — this is the safety net).
          const termMs = planTermMs(plan);
          const base = renewalBaseMs(freshOrd.expiresAt, termMs, now);
          const newExpiry = new Date(base.getTime() + termMs);
          await tx.order.update({
            where: { id: ord.id },
            data: {
              expiresAt: newExpiry,
              status: freshOrd.status === 'EXPIRED' ? 'ACTIVE' : freshOrd.status,
              renewalBucket: 'RENEWED',
              lastReminderAt: null,
              // A renewed order starts its next term with no failed-auto-renew stamp:
              // the sweep sends its "auto-renew failed" notice only on the first
              // failure of a term, and a stale stamp would make the next one silent.
              autoRenewLastAttemptAt: null,
              exception: freshOrd.exception === 'RENEWAL_NOT_EXTENDED' ? null : freshOrd.exception,
            },
          });
          await notify(tx, ord.clientId, `Order ${ord.id} renewed — new expiry ${fmtDate(newExpiry)}`, 'SUCCESS', `/orders/${ord.id}`);
        }
        // Consume one discount cycle ONLY when the CHARGE was priced with the
        // per-order discount — the payment row's charge-time snapshot, never
        // the order's current fields (a grant made while this charge was in
        // flight must not be eaten by its settle; review R1).
        if (pay.renewalDiscountApplied) await consumeRenewalDiscountCycle(tx, ord.id);
        // No adminNewOrderAlert for a renewal (mirrors settle-payment — the
        // "new paid order" alert is for first purchases only).
      } else {
      // ── NEW order: initial-purchase activation ─────────────────────────────
      // Snapshot semantics (report №3): the order carries autoProvision as
      // captured at purchase time — flipping the PLAN's flag between order
      // and payment must not change how this order settles.
      const willActivate = ord.autoProvision;

      // Try to assign proxies if auto-provision
      let assignedCount = 0;
      if (willActivate) {
        const candidates = await tx.proxy.findMany({
          where: { carrier: plan.carrier, region: ord.region, pool: plan.pool, status: 'AVAILABLE', health: 'HEALTHY' },
          take: ord.qty,
        });
        if (candidates.length < ord.qty) {
          const more = await tx.proxy.findMany({
            where: { carrier: plan.carrier, region: ord.region, status: 'AVAILABLE', health: 'HEALTHY', id: { notIn: candidates.map(c => c.id) } },
            take: ord.qty - candidates.length,
          });
          candidates.push(...more);
        }
        const toAssign = candidates.slice(0, ord.qty);
        const ids = await newAssignmentIds(tx, toAssign.length);
        for (let i = 0; i < toAssign.length; i++) {
          const p = toAssign[i];
          await tx.assignment.create({
            data: { id: ids[i], orderId: ord.id, proxyId: p.id, actorId: actor.id, assignedAt: now },
          });
          await tx.proxy.update({ where: { id: p.id }, data: { status: 'ASSIGNED', currentOrderId: ord.id } });
          assignedCount++;
        }
      }

      const fullyAssigned = assignedCount >= ord.qty;
      // Start the clock only on full activation — a PAID_NOT_PROVISIONED order
      // waiting on a manual Assign must not burn its term while it waits. This
      // matches checkout/place and settle-payment (both null-until-ACTIVE);
      // Assign then stamps now+durationDays when the last proxy lands (P1 #2).
      // A persisted admin custom expiry is consumed here (stale → full term,
      // logged below — money just landed, never park or kill a paid order).
      const activating = willActivate && fullyAssigned;
      const custom = applyCustomExpiry(ord.customExpiresAt, planTermMs(plan), now);
      const expiresAt = activating ? custom.expiresAt : null;
      await tx.order.update({
        where: { id: ord.id },
        data: {
          paymentStatus: 'PAID',
          status: activating ? 'ACTIVE' : 'PROVISIONING',
          activatedAt: activating ? now : null,
          expiresAt,
          ...(activating ? { customExpiresAt: null } : {}),
          credentialsSentAt: activating ? now : null,
          credentialsChannel: null,
          exception: willActivate && !fullyAssigned ? 'PAID_NOT_PROVISIONED' : null,
          excInfo: willActivate && !fullyAssigned ? `Pool capacity hit — only ${assignedCount}/${ord.qty} provisioned` : null,
        },
      });
      if (activating && custom.stale) {
        await log(tx, actor.id, 'ORDER.UPDATE', 'ORDER', ord.id,
          `Custom expiry ${fmtDate(ord.customExpiresAt!)} passed before activation — full plan term applied`);
      }

      // Mint invoice
      const invoiceId = await nextInvoiceId();
      const existing = await tx.invoice.findUnique({ where: { paymentId } });
      if (!existing) {
        await tx.invoice.create({
          data: { id: invoiceId, paymentId, orderId: ord.id, clientId: ord.clientId, amount: pay.gross },
        });
      }

      await notify(tx, ord.clientId,
        willActivate && fullyAssigned
          ? `Order ${ord.id} activated — ${ord.qty} ${ord.qty === 1 ? 'proxy' : 'proxies'} ready`
          : `Payment confirmed for ${ord.id} — fulfilment in progress`,
        willActivate && fullyAssigned ? 'SUCCESS' : 'INFO',
        `/orders/${ord.id}`,
      );

      // Same delivery notice as the manual Assign path: this branch just
      // provisioned the order to full and flipped it ACTIVE, so the client's
      // proxies are live. Admin MarkPaid sent NO client email at all before —
      // unlike the automatic crypto settle, which does (orderPaidEmail) — so
      // whether the client heard about their own order depended on which route
      // confirmed the payment. Not gated: it is the delivery receipt for a paid
      // order. The partial/PROVISIONING case deliberately stays bell-only —
      // the ready mail belongs to the moment the proxies actually go live.
      if (willActivate && fullyAssigned) {
        emailOutbox.push({ to: pay.client.email, ...proxiesReadyEmail(ord.id, ord.qty, false) });
        telegramOutbox.push({
          chatId: pay.client.telegramAll ? pay.client.telegramChatId : null,
          text: `✅ Order ${ord.id} activated — ${ord.qty} ${ord.qty === 1 ? 'proxy' : 'proxies'} ready`,
        });
      }

      // "New order" alert only when the order first becomes paid — a repeat
      // payment on an already-paid order (renewal confirm on a PAID, FREE
      // comp, or legacy CONFIRMED order) is not a new order, no re-alert.
      if (!['PAID', 'FREE', 'CONFIRMED'].includes(ord.paymentStatus)) {
        adminAlert = adminNewOrderAlert({
          orderId: ord.id,
          clientName: pay.client.name ?? pay.client.id,
          clientId: pay.client.id,
          planName: plan.name,
          qty: ord.qty,
          amount: money(Number(pay.gross)),
          method: pay.method,
          status: willActivate && fullyAssigned ? 'ACTIVE' : 'PROVISIONING',
          assigned: assignedCount,
          adminUrl: appUrl(`/admin/orders/${ord.id}`),
          via: `confirmed by ${actor.name ?? actor.id}`,
        });
      }
      }
    } else {
      // Balance top-up (no order) — mirror settleAwaitingPayment's deposit
      // branch. Without this, an admin "Mark paid" on a crypto deposit (e.g.
      // confirming an underpaid/late top-up surfaced by the crypto-attention
      // alert) flips the payment to CONFIRMED but credits NOTHING, and the
      // idempotency guard then makes it permanent (2026-08-07 review). All
      // ops are DB-only, so this stays inside the transaction.
      const amount = credit.amount; // the full invoiced amount unless the admin stated a smaller received one
      const newBal = await creditBalance(tx, pay.clientId, amount);
      await tx.balanceLedgerEntry.create({
        data: { userId: pay.clientId, op: 'TOPUP', amount, balanceAfter: newBal, refPaymentId: paymentId, note: `Deposit confirmed by ${actor.name ?? actor.id}${credit.partial ? ` · part payment of ${money(invoiced)} invoiced` : ''}` },
      });
      const existingInv = await tx.invoice.findUnique({ where: { paymentId } });
      if (!existingInv) {
        const invoiceId = await nextInvoiceId();
        await tx.invoice.create({ data: { id: invoiceId, paymentId, orderId: null, clientId: pay.clientId, amount } });
      }
      await notify(tx, pay.clientId,
        `Deposit of ${money(amount)} added to your balance · new bal ${money(newBal)}`,
        'SUCCESS', '/billing');
      toppedUpClientId = pay.clientId; // retry grace-order auto-renew post-commit
    }

    await log(tx, actor.id, 'PAYMENT.CONFIRM', 'PAYMENT', paymentId,
      `Payment confirmed by ${actor.name ?? actor.id}${source ? ` · source=${source}` : ''}${externalRef ? ` · ref=${externalRef}` : ''}${credit.partial ? ` · part payment: received ${money(credit.amount)} of ${money(invoiced)} invoiced — ${money(credit.amount)} credited` : ''}`);

    return { ok: true, ...(pay.orderId ? {} : { credited: credit.amount, partial: credit.partial }) };
  });
  if (adminAlert) await sendAdminTelegram(adminAlert, 'newOrder');
  for (const e of emailOutbox) await sendEmail(e);
  await flushTelegram(telegramOutbox);
  // A confirmed deposit credited the client's balance — a grace-window order
  // whose auto-renew failed for lack of funds may now be renewable; retry now.
  if (toppedUpClientId) await retryAutoRenewAfterTopUp(toppedUpClientId);
  return result;
}

/**
 * Admin refunds a confirmed payment.
 * Credits client balance, tags order with refund-pending exception.
 */
// ── Manual refund flow (owner decision 2026-08-12) ──────────────────────────
// Refunds are TWO-STEP and the money moves OUTSIDE the portal: the admin
// initiates (reason recorded, client notified «being processed»), returns the
// funds manually (crypto back to the client's wallet), then completes with a
// PROOF (tx hash / reference) — only then does the payment become REFUNDED.
// The portal does NOT credit the internal balance: the old auto-credit both
// double-refunded (external return + store credit) and MINTED money on
// deposit refunds (the TOPUP's own credit stayed). Deposits are therefore
// not refundable at all — adjust the client's balance instead (variant B).

export async function initiateRefund({
  paymentId, actor, amount, reason,
}: { paymentId: string; actor: Actor; amount?: number; reason: string }) {
  return prisma.$transaction(async tx => {
    const pay = await tx.payment.findUnique({
      where: { id: paymentId },
      include: { order: true },
    });
    if (!pay) throw new Error('Payment not found');
    // Deposits (audit MON-01). A CREDITED deposit is not refundable here: its
    // TOPUP credit already sits on the balance, so returning the money
    // externally as well would pay it out twice — balance corrections go
    // through Adjust balance, which debits with a ledger entry. A deposit
    // PARKED in MANUAL_REVIEW is different: nothing was credited (the row can
    // only reach MANUAL_REVIEW from AWAITING / FAILED / CANCELLED, never from
    // CONFIRMED), so returning the funds is that queue's second exit, next to
    // Mark paid. Without it a parked deposit the owner wants to send back
    // could not be closed at all.
    const isDeposit = !pay.orderId;
    if (isDeposit && pay.status !== 'MANUAL_REVIEW') {
      throw new Error('A credited deposit is not refundable — use Adjust balance on the client instead.');
    }
    if (!reason?.trim()) throw new Error('Reason required');
    // CONFIRMED/PAID = admin-initiated; REFUND_REQUESTED = executing a client's
    // request; MANUAL_REVIEW = funds on a dead charge (e.g. a cancelled order)
    // — refunding is that queue's exit (re-review C1/C3/C4).
    const refundableFrom: ('CONFIRMED' | 'PAID' | 'REFUND_REQUESTED' | 'MANUAL_REVIEW')[] =
      isDeposit ? ['MANUAL_REVIEW'] : ['CONFIRMED', 'PAID', 'REFUND_REQUESTED', 'MANUAL_REVIEW'];
    if (!refundableFrom.includes(pay.status as (typeof refundableFrom)[number])) {
      throw new Error(`Cannot refund from status ${pay.status}`);
    }

    const refundAmount = roundCents(amount ?? Number(pay.gross));
    // Server-side bound (the modal checks the same, but only in the browser):
    // a refund is a real part of the payment. Checked on the ROUNDED value so
    // a sub-cent input cannot store $0. `!(x > 0)` also rejects NaN.
    if (!(refundAmount > 0) || refundAmount > roundCents(Number(pay.gross))) {
      throw new Error('Refund amount must be more than $0 and no more than the payment');
    }

    // Status-guarded flip (optimistic concurrency): two admins double-clicking,
    // or a refund racing a settle — count 0 → somebody moved the row first.
    const flipped = await tx.payment.updateMany({
      // For a deposit the set is MANUAL_REVIEW only: if a late `finished`
      // settled it (CONFIRMED + balance credited) since the read above, this
      // matches 0 rows and no refund starts on money that is on the balance.
      where: { id: paymentId, status: { in: refundableFrom } },
      data: { status: 'REFUND_IN_PROGRESS', refundedAmount: refundAmount, refundReason: reason.trim() },
    });
    if (flipped.count === 0) throw new Error('This payment was just updated — reload to see its current state.');

    await notify(tx, pay.clientId,
      `Refund of ${money(refundAmount)} for ${pay.orderId ?? `deposit ${pay.id}`} is being processed — we'll notify you when it's sent`,
      'INFO', pay.orderId ? `/orders/${pay.orderId}` : '/billing');
    await log(tx, actor.id, 'PAYMENT.REFUND_INITIATE', 'PAYMENT', paymentId,
      `Refund initiated ${money(refundAmount)} · ${reason.trim()} · actor=${actor.name ?? actor.id}`);
    return { ok: true, refundAmount };
  });
}

export async function completeRefund({
  paymentId, actor, proof,
}: { paymentId: string; actor: Actor; proof: string }) {
  return prisma.$transaction(async tx => {
    const pay = await tx.payment.findUnique({
      where: { id: paymentId },
      include: { order: true },
    });
    if (!pay) throw new Error('Payment not found');
    // Payments of the order first, then the order row — the lock order of
    // settle and cancel. The payment lock stops a settle or a Mark paid of
    // another charge; the order lock stops a re-issued charge (repay updates
    // the order in the transaction that inserts the charge, so it has either
    // committed, and the charge is seen below, or it waits and backs off).
    if (pay.orderId) {
      await tx.$queryRaw`SELECT id FROM payments WHERE "orderId" = ${pay.orderId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${pay.orderId} FOR UPDATE`;
      const cur = await tx.payment.findUnique({ where: { id: paymentId }, select: { status: true } });
      if (cur?.status !== pay.status) throw new Error('This payment was just updated — reload to see its current state.');
      const ord = await tx.order.findUnique({ where: { id: pay.orderId } });
      if (ord) pay.order = ord;
    }
    if (pay.status !== 'REFUND_IN_PROGRESS') {
      throw new Error(`Cannot complete a refund from status ${pay.status} — initiate it first.`);
    }
    // The proof is what makes the refund auditable: without a tx hash /
    // reference there is no record the money actually left (owner rule).
    if (!proof?.trim()) throw new Error('Proof of the completed refund is required (tx hash / reference).');

    const now = new Date();
    const refundAmount = roundCents(Number(pay.refundedAmount ?? pay.gross));

    const flipped = await tx.payment.updateMany({
      where: { id: paymentId, status: 'REFUND_IN_PROGRESS' },
      data: { status: 'REFUNDED', refundedAt: now, refundProof: proof.trim() },
    });
    if (flipped.count === 0) throw new Error('This payment was just updated — reload to see its current state.');

    // Completing the refund RESOLVES the refund-pending signal (Phase B
    // finding B-4). The case stays open only while another payment of the
    // order is itself under a refund request, a refund in progress or manual
    // review, or a payment received after this one is still kept (audit
    // MON-03). An EARLIER payment that is simply CONFIRMED is money that was
    // received and kept — an earlier term of a renewed order — and must not
    // keep the signal up and point the Refund button at itself.
    let orderEnded = false;
    if (pay.order) {
      const others = await tx.payment.findMany({ where: { orderId: pay.order.id, id: { not: paymentId } }, select: { status: true, createdAt: true } });
      if (pay.order.exception === 'REFUND_PENDING' && !refundCaseStillOpen(others, pay.createdAt)) {
        await tx.order.update({ where: { id: pay.order.id }, data: { exception: null, excInfo: null } });
      }
      // A NEW order whose only money was just returned can never be paid by
      // this charge again; with no other live charge it would stay "new,
      // awaiting payment" and hold its seats until somebody noticed (audit
      // MON-06). Guarded on NEW: an order that was activated meanwhile stays.
      if (refundEndsNewOrder(pay.order.status, others)) {
        const ended = await tx.order.updateMany({
          where: { id: pay.order.id, status: 'NEW' },
          data: { status: 'CANCELLED', paymentStatus: 'CANCELLED', cancelledAt: now, cancelledReason: 'Payment refunded', autoRenew: false, renewalBucket: null, customExpiresAt: null, exception: null, excInfo: null },
        });
        orderEnded = ended.count === 1;
        if (orderEnded) {
          await log(tx, actor.id, 'ORDER.CANCEL', 'ORDER', pay.order.id,
            `Cancelled: its payment ${paymentId} was refunded and no other payment is open · by ${actor.name ?? actor.id}`);
        }
      }
    }

    await notify(tx, pay.clientId,
      `Refund of ${money(refundAmount)} for ${pay.orderId ?? `deposit ${pay.id}`} has been sent${orderEnded ? ` · order ${pay.orderId} was cancelled` : ''}`,
      'SUCCESS', pay.orderId ? `/orders/${pay.orderId}` : '/billing');
    await log(tx, actor.id, 'PAYMENT.REFUND', 'PAYMENT', paymentId,
      `Refund completed ${money(refundAmount)} · proof=${proof.trim().slice(0, 120)} · actor=${actor.name ?? actor.id}`);
    return { ok: true, refundAmount, orderEnded };
  });
}

/* ════════════════════════════════════════════════════════════════════════
   ORDERS
   ════════════════════════════════════════════════════════════════════════ */

/** Refund handling when a PAID order is cancelled (owner ask 2026-09-04):
    'review' (default — previous behaviour) raises the refund-pending signal for
    finance; 'none' closes the case with NO refund — the charge stays ours. */
export type CancelRefundMode = 'review' | 'none';

/** The cross-cutting "close without refund" resolution. The order's refund
    obligation is resolved as WAIVED — no money moves: any client refund
    REQUEST is declined (the payment goes back to CONFIRMED — it was received
    and stays received), the refund-pending signal is cleared so the order
    leaves the Exceptions queue / bell, and one audit line lands on the order.
    Shared by cancelOrder(refund:'none') AND closeWithoutRefund so both entry
    points behave identically. Refuses while a refund is IN PROGRESS or funds sit
    in MANUAL REVIEW — money may be moving, or arrived and is not yet accepted;
    complete / settle that payment first so parked funds are never hidden. */
async function waiveRefundInTx(
  tx: Tx, orderId: string, actor: Actor, reason: string,
  mode: 'close' | 'decline' = 'close',
  opts: { requireOpen?: boolean } = {},
) {
  // Lock the order's payments FIRST (payments → order, the same order settle
  // takes) so the status read below is authoritative: a concurrent
  // initiateRefund / settle waits here and then sees the waived state, instead
  // of landing REFUND_IN_PROGRESS on an order whose signal we just cleared.
  await tx.$queryRaw`SELECT id FROM payments WHERE "orderId" = ${orderId} FOR UPDATE`;
  const pays = await tx.payment.findMany({ where: { orderId }, select: { id: true, status: true } });
  const verb = mode === 'decline' ? 'declining the request' : 'closing without refund';
  if (pays.some(p => p.status === 'REFUND_IN_PROGRESS' || p.status === 'MANUAL_REVIEW')) {
    throw new Error(`A refund is in progress or funds are under verification (manual review) on this order — complete or settle that payment before ${verb}.`);
  }
  const ord = await tx.order.findUnique({ where: { id: orderId }, select: { exception: true, clientId: true } });
  if (!ord) throw new Error('Order not found');
  // Standalone entry points (Decline / Close on a terminal order) must find an
  // OPEN case under the lock — otherwise two admins resolving together both
  // "succeed" and write duplicate audit lines. The cancel path skips this: it
  // has already nulled the exception in this same tx.
  const openRequests = pays.filter(p => p.status === 'REFUND_REQUESTED').length;
  if (opts.requireOpen && ord.exception !== 'REFUND_PENDING' && openRequests === 0) {
    throw new Error('Already resolved by another admin — reload to see the current state.');
  }
  // Decline any client request. Status-guarded: a concurrent initiateRefund
  // (REFUND_REQUESTED → REFUND_IN_PROGRESS) must not be regressed to CONFIRMED.
  const declined = await tx.payment.updateMany({
    where: { orderId, status: 'REFUND_REQUESTED' },
    data: { status: 'CONFIRMED' },
  });
  const kept = pays.filter(p => ['CONFIRMED', 'PAID', 'REFUND_REQUESTED'].includes(p.status)).length;
  if (ord.exception === 'REFUND_PENDING') {
    await tx.order.update({ where: { id: orderId }, data: { exception: null, excInfo: null } });
  }
  if (declined.count > 0) {
    await notify(tx, ord.clientId,
      `Refund request for ${orderId} was declined · ${reason}`,
      'WARNING', `/orders/${orderId}`);
  }
  await log(tx, actor.id, 'ORDER.REFUND_WAIVED', 'ORDER', orderId,
    `${mode === 'decline' ? 'Refund request declined' : 'Closed without refund'} by ${actor.name ?? actor.id}${mode === 'decline' ? ' · order continues' : ''} · ${reason} · ${kept} ${kept === 1 ? 'payment' : 'payments'} kept`
    + (declined.count ? ` · ${declined.count} client refund ${declined.count === 1 ? 'request' : 'requests'} declined` : ''));
  return { declinedRequests: declined.count, keptPayments: kept };
}

async function cancelOrderInTx(tx: Tx, { orderId, actor, reason, refund = 'review' }: {
  orderId: string; actor: Actor; reason: string; refund?: CancelRefundMode;
}) {
  const ord = await tx.order.findUnique({
    where: { id: orderId },
    include: { assignments: { where: { releasedAt: null } } },
  });
  if (!ord) throw new Error('Order not found');
  if (ord.status === 'CANCELLED') throw new Error('Already cancelled');
  // Lock the order's payments before ANY write, on every path, so this tx
  // takes payments → order — the order settle and the balance-renewal writers
  // (lockOrderForRenewal) use. It was taken only on the no-refund path; the
  // default path writes the order first and then AWAITING payment rows, which
  // could deadlock against a balance renewal that holds those payment rows.
  await tx.$queryRaw`SELECT id FROM payments WHERE "orderId" = ${orderId} FOR UPDATE`;

  const now = new Date();
  const wasPaid = ['PAID', 'CONFIRMED'].includes(ord.paymentStatus);
  // The refund question is open only when the money of the present term is
  // still with us (audit MON-03): a payment refunded before the cancel must
  // not put the order back into refund review.
  const pays = await tx.payment.findMany({ where: { orderId }, select: { status: true, createdAt: true, gross: true, refundedAmount: true } });
  const refundOpen = cancelLeavesRefundQuestion(wasPaid, pays);
  const lastPart = newestReceived(pays); const partRefund = !!lastPart && partlyRefunded(lastPart);
  // Keyed on INTENT, not on order.paymentStatus: a comp (FREE) or override
  // order can carry a CONFIRMED renewal payment under a refund request, so
  // REFUND_PENDING may sit on an order whose paymentStatus is not PAID/CONFIRMED.
  const noRefund = refund === 'none' && (refundOpen || ord.exception === 'REFUND_PENDING');

  // Release every active assignment
  for (const a of ord.assignments) {
    await tx.assignment.update({
      where: { id: a.id },
      data: { releasedAt: now, reason: 'CANCEL', reasonDetail: reason },
    });
    // Reset health too — a cancelled order may hold a FAULTY+OFFLINE proxy
    // (heal-in-place); without this it lands AVAILABLE+OFFLINE, invisible to
    // auto-fill and mis-bucketed by the health widget (the coherence invariant).
    await releaseProxyRow(tx, a.proxyId, now, { toPool: true, health: 'HEALTHY', offData: releasedProxyData(now, false, true)! });
  }

  await tx.order.update({
    where: { id: orderId },
    data: {
      status: 'CANCELLED',
      cancelledAt: now,
      cancelledReason: reason,
      autoRenew: false,
      renewalBucket: null,
      customExpiresAt: null, // a pending custom expiry dies with the order
      // Paid + refund review (default): raise refund-pending so finance can
      // close the loop. Paid + no refund: the case is closed right here (waived
      // below) — no open signal survives a closed case. Unpaid: the charge dies
      // with the order — snapshot/feed must not keep showing "Awaiting".
      // Only the refund signal survives a cancel: a cancelled order has no
      // provisioning or renewal duty left, and nothing would clear one.
      exception: noRefund ? null : (refundOpen || ord.exception === 'REFUND_PENDING') ? 'REFUND_PENDING' : null,
      ...(noRefund || refundOpen || ord.exception === 'REFUND_PENDING' ? {} : { excInfo: null }),
      ...(noRefund ? { excInfo: null } : {}),
      ...(wasPaid ? {} : { paymentStatus: 'CANCELLED' as const }),
    },
  });
  if (!wasPaid) {
    await tx.payment.updateMany({
      where: { orderId, status: { in: ['AWAITING', 'PENDING'] } },
      data: { status: 'CANCELLED' },
    });
  }

  await notify(tx, ord.clientId,
    `Order ${ord.id} was cancelled · ${reason}`,
    'WARNING',
    `/orders/${ord.id}`,
  );

  await log(tx, actor.id, 'ORDER.CANCEL', 'ORDER', orderId,
    `Cancelled by ${actor.name ?? actor.id} · ${reason} · ${ord.assignments.length} ${ord.assignments.length === 1 ? 'proxy' : 'proxies'} released`
    + (noRefund ? ' · no refund' : refundOpen ? ` · refund review queued${partRefund ? ' (its last payment was refunded in part)' : ''}` : ord.exception === 'REFUND_PENDING' ? ' · refund review stays open' : wasPaid ? ' · its last payment was already refunded' : ''));

  // The cross-cutting option: identical resolution to closeWithoutRefund.
  if (noRefund) await waiveRefundInTx(tx, orderId, actor, reason);

  return { ok: true, noRefund };
}

export async function cancelOrder(args: { orderId: string; actor: Actor; reason: string; refund?: CancelRefundMode }) {
  return prisma.$transaction(async tx => cancelOrderInTx(tx, args));
}

/** The "close without refund" entry point for an order already in refund
    review (exception REFUND_PENDING — from a paid cancel or a client refund
    request). Not yet cancelled → cancels it first (releasing proxies) with
    refund:'none'; already cancelled → just resolves the obligation as waived.
    Either way the SAME waiver runs, so it is indistinguishable from
    Cancel → "No refund". */
export async function closeWithoutRefund({ orderId, actor, reason }: { orderId: string; actor: Actor; reason: string }) {
  if (!reason?.trim()) throw new Error('Reason required');
  return prisma.$transaction(async tx => {
    const ord = await tx.order.findUnique({
      where: { id: orderId },
      select: { status: true, exception: true, payments: { where: { status: 'REFUND_REQUESTED' }, select: { id: true } } },
    });
    if (!ord) throw new Error('Order not found');
    if (ord.exception !== 'REFUND_PENDING' && ord.payments.length === 0) {
      throw new Error('Nothing to close — no refund is pending on this order.');
    }
    // Live order → cancel it (releasing proxies) with the no-refund mode.
    // Terminal order (CANCELLED / EXPIRED) → only resolve the obligation: an
    // expired order ran its course and must not be re-labelled CANCELLED.
    if (ord.status !== 'CANCELLED' && ord.status !== 'EXPIRED') {
      return cancelOrderInTx(tx, { orderId, actor, reason: reason.trim(), refund: 'none' });
    }
    const r = await waiveRefundInTx(tx, orderId, actor, reason.trim(), 'close', { requireOpen: true });
    return { ok: true, noRefund: true, ...r };
  });
}

/** Decline a client's refund request and KEEP serving the order (owner ask
    2026-09-04, follow-up). Same waiver as closeWithoutRefund — no money
    moves, the request is declined, the refund-pending signal clears, the
    client is notified — but the order itself is untouched: no cancel, proxies
    and credentials stay. Live orders only; a terminal order has nothing left
    to serve and uses closeWithoutRefund. */
export async function declineRefundRequest({ orderId, actor, reason }: { orderId: string; actor: Actor; reason: string }) {
  if (!reason?.trim()) throw new Error('Reason required');
  return prisma.$transaction(async tx => {
    const ord = await tx.order.findUnique({
      where: { id: orderId },
      select: { status: true, exception: true, payments: { where: { status: 'REFUND_REQUESTED' }, select: { id: true } } },
    });
    if (!ord) throw new Error('Order not found');
    if (ord.status === 'CANCELLED' || ord.status === 'EXPIRED') {
      throw new Error('This order is no longer being served — use "Close without refund" instead.');
    }
    if (ord.payments.length === 0) {
      throw new Error('Nothing to decline — no client refund request is pending on this order. If only the refund-pending signal remains, use "Close without refund".');
    }
    const r = await waiveRefundInTx(tx, orderId, actor, reason.trim(), 'decline', { requireOpen: true });
    return { ok: true, kept: true, ...r };
  });
}

export async function suspendOrder({ orderId, actor, reason }: { orderId: string; actor: Actor; reason: string }) {
  const emailOutbox: { to: string; subject: string; html: string; text?: string }[] = [];
  const whitelistToClear: { id: string; username: string }[] = [];
  const result = await prisma.$transaction(async tx => {
    // Order row FIRST (family A — the lock End order now / Extend / every
    // renewal path takes): a suspend racing one of them must read the
    // committed state, not a stale snapshot it then overwrites (review find:
    // lost update — a just-ended order re-labelled SUSPENDED with 0 proxies).
    // Before it, the proxy rows the order holds, in id order: the suspension
    // removes their IP whitelists under the lock a whitelist change takes, and
    // proxy-then-order is the lock order of mark faulty / mark healthy.
    const lockIds = (await tx.assignment.findMany({ where: { orderId, releasedAt: null }, select: { proxyId: true } })).map(a => a.proxyId).sort();
    for (const id of lockIds) await tx.$queryRaw`SELECT "id" FROM "proxies" WHERE "id" = ${id} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;
    const ord = await tx.order.findUnique({
      where: { id: orderId },
      include: { client: { select: { email: true, emailIncidents: true } } },
    });
    if (!ord) throw new Error('Order not found');
    if (ord.status !== 'ACTIVE' && ord.status !== 'PROVISIONING') throw new Error(`Cannot suspend from status ${ord.status}`);

    const flip = await tx.order.updateMany({
      where: { id: orderId, status: { in: ['ACTIVE', 'PROVISIONING'] } },
      data: {
        status: 'SUSPENDED',
        autoRenewBeforeSuspend: ord.autoRenew,
        autoRenew: false,
        credentialsBeforeSuspend: ord.credentialsChannel,
        // Bucket hygiene (status revision phase 3, symmetric with cancelOrder):
        // a suspended order's clock is frozen — the sweep classifier skips it
        // (ACTIVE/EXPIRED only), so a kept bucket would park it in the
        // Renewals queues / dashboard counters forever as "expiring".
        renewalBucket: null,
      },
    });
    if (flip.count === 0) throw new Error('This order just changed — reload to see its current state.');
    // Proxies stay reserved (per the prototype contract)
    await tx.assignment.updateMany({
      where: { orderId, releasedAt: null },
      data: { suspendedAt: new Date() },
    });

    await notify(tx, ord.clientId, `Order ${orderId} suspended by operator · ${reason}`, 'WARNING', `/orders/${orderId}`);
    if (ord.client.emailIncidents) {
      emailOutbox.push({ to: ord.client.email, ...incidentEmail(
        `Order ${orderId} suspended`,
        [`Your order <strong>${orderId}</strong> was suspended by the operator: ${escapeHtml(reason)}.`,
         'Proxy access is withdrawn while the order is suspended — contact support if this is unexpected. IP whitelist entries of its proxies were removed.'],
        `/orders/${orderId}`, 'View order') });
    }
    // Client creds are hidden on suspend, but the proxy stays bound and the
    // client may have copied them — record the standing manual-rotation duty
    // (no upstream auto-rotation). Surfaced on the admin order page + modal.
    // The client's IP whitelists go with the access: a listed address connects
    // without the password, so the manual password change would not cut it.
    // The rows are deleted here; the provider's entries right after the commit.
    const held = await tx.assignment.findMany({ where: { orderId, releasedAt: null }, select: { proxy: { select: { id: true, username: true } } } });
    // (proxy rows locked in id order — the lock a whitelist change takes, so
    // an add in flight cannot store a row after this delete)
    const heldIds = held.map(h => h.proxy.id).sort();
    for (const id of heldIds) if (!lockIds.includes(id)) await tx.$queryRaw`SELECT "id" FROM "proxies" WHERE "id" = ${id} FOR UPDATE`;
    const wl = await tx.proxyWhitelist.deleteMany({ where: { proxyId: { in: heldIds } } });
    // A mark the release reads: if the provider cannot be cleared right now and
    // the order ends before a sweep did it, the proxy still goes through the reset.
    if (wl.count > 0) await tx.proxy.updateMany({ where: { id: { in: heldIds } }, data: { whitelistChangedAt: new Date() } });
    whitelistToClear.push(...held.map(h => h.proxy)); // every held proxy: a provider entry may exist without a row
    await log(tx, actor.id, 'ORDER.SUSPEND', 'ORDER', orderId, `Suspended · ${reason} · creds hidden from client — ROTATE proxy password + IP-rotation link on the upstream manually`
      + (wl.count > 0 ? ` · the client's IP whitelist (${wl.count} ${wl.count === 1 ? 'entry' : 'entries'}) was removed` : ''));
    return { ok: true };
  });
  for (const e of emailOutbox) await sendEmail(e);
  await clearWhitelistsNow(whitelistToClear, `Order ${orderId} suspended`);
  return result;
}

export async function resumeOrder({ orderId, actor }: { orderId: string; actor: Actor }) {
  const emailOutbox: { to: string; subject: string; html: string; text?: string }[] = [];
  const tierGrace = await loadTierGraceHours();
  const result = await prisma.$transaction(async tx => {
    // Order row FIRST (family A): a resume racing End order now must not read a
    // stale SUSPENDED snapshot and write it back as ACTIVE on top of the
    // committed end (review find: resurrected order with 0 proxies and
    // auto-renew restored — the next sweep tick would try to charge it).
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;
    const ord = await tx.order.findUnique({
      where: { id: orderId },
      include: {
        assignments: { where: { releasedAt: null } },
        client: { select: { email: true, emailIncidents: true, tier: true, graceHoursOverride: true } },
        plan: { select: { promo: true } },
      },
    });
    if (!ord) throw new Error('Order not found');
    if (ord.status !== 'SUSPENDED') throw new Error('Order is not suspended');

    // If proxies are still reserved and were paid, resume to ACTIVE; else PROVISIONING
    // FREE (comp) counts as paid, as in every other gate: a comp order with all
    // its proxies resumed to PROVISIONING, where nothing ever activates it.
    const intact = ord.assignments.length >= ord.qty && ['PAID', 'CONFIRMED', 'FREE'].includes(ord.paymentStatus);
    const flip = await tx.order.updateMany({
      where: { id: orderId, status: 'SUSPENDED' },
      data: {
        status: intact ? 'ACTIVE' : 'PROVISIONING',
        autoRenew: ord.autoRenewBeforeSuspend ?? false,
        // The clock restarts with the order (phase 3): re-classify the bucket
        // immediately instead of leaving the queues blind until the next
        // sweep tick. suspendOrder cleared it, so the RENEWED sticky is gone
        // by design (a suspension is a manual intervention); a resume to
        // PROVISIONING keeps it null — no running clock there.
        renewalBucket: intact
          ? orderBucket(ord.plan, { expiresAt: ord.expiresAt, renewalBucket: ord.renewalBucket, graceHours: orderGraceHours(ord.plan, ord.client, tierGrace) }, Date.now())
          : null,
      },
    });
    if (flip.count === 0) throw new Error('This order just changed — reload to see its current state.');
    await tx.assignment.updateMany({
      where: { orderId, releasedAt: null },
      data: { suspendedAt: null },
    });

    await notify(tx, ord.clientId, `Order ${orderId} resumed`, 'SUCCESS', `/orders/${orderId}`);
    if (ord.client.emailIncidents) {
      // Mirror the log's intact branch (review find): a resume to PROVISIONING
      // has NO proxies to restore — claiming restored access would be the
      // exact dishonesty this wave removes.
      emailOutbox.push({ to: ord.client.email, ...incidentEmail(
        `Order ${orderId} resumed`,
        intact
          ? [`Your order <strong>${orderId}</strong> was resumed — proxy access is restored.`]
          : [`Your order <strong>${orderId}</strong> was resumed — its proxies are being re-provisioned, we’ll notify you when they’re ready.`],
        `/orders/${orderId}`, 'View order') });
    }
    await log(tx, actor.id, 'ORDER.RESUME', 'ORDER', orderId, intact ? 'Resumed to ACTIVE' : 'Resumed to PROVISIONING (manual recovery needed)');
    return { ok: true };
  });
  for (const e of emailOutbox) await sendEmail(e);
  return result;
}

/** Admin ends a PAST-DUE order right now — the end state the sweep reaches on
    its own at grace end (step 1 → 1b: EXPIRED, proxies released with the
    security-reset stamps), on the admin's clock instead of the grace clock.
    Owner ask 2026-09-05 (ORD-21399): the old workaround Suspend → Cancel showed
    the client the wrong status AND stranded the proxy (the sweep only walks
    ACTIVE/EXPIRED, so a SUSPENDED order kept it bound forever). Eligibility is
    the pure gate in lib/end-order.ts, shared with the order page: past due,
    ACTIVE / EXPIRED-in-grace / SUSPENDED (the rescue); the write plan and the
    client copy live there too. Money is untouched — no refund signal is raised
    (the term ran out; a REFUND_PENDING case already open stays open for
    finance) and the client gets the sweep's standard expiry notice: Renew
    (fresh proxies) while the clock is inside grace, then Buy again. Suspend
    remains the tool for live disputes. */
export async function endOrderNow({ orderId, actor, reason }: { orderId: string; actor: Actor; reason: string }) {
  if (!reason?.trim()) throw new Error('Reason required');
  const why = reason.trim();
  if (why.length > END_ORDER_REASON_MAX) throw new Error(`Reason must be ${END_ORDER_REASON_MAX} characters or fewer`);
  const tierGrace = await loadTierGraceHours();
  const emailOutbox: { to: string; subject: string; html: string; text?: string }[] = [];
  const result = await prisma.$transaction(async tx => {
    // Order row FIRST (order → assignments → proxies — the order suspend /
    // resume / auto-renew / re-provision take): the FOR UPDATE makes a second
    // admin, or the sweep's auto-renew attempt, wait and then SEE the ended
    // state instead of acting on a stale read. No payments are touched.
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;
    const ord = await tx.order.findUnique({
      where: { id: orderId },
      include: {
        assignments: { where: { releasedAt: null } },
        client: { select: { email: true, emailIncidents: true, tier: true, graceHoursOverride: true } },
        plan: { select: { promo: true } },
      },
    });
    if (!ord) throw new Error('Order not found');
    const now = new Date();
    const gate = endOrderNowGate(
      { status: ord.status, expiresAt: ord.expiresAt, liveAssignments: ord.assignments.length, renewalNotExtended: ord.exception === 'RENEWAL_NOT_EXTENDED' },
      now.getTime(),
    );
    if (!gate.ok) throw new Error(gate.reason);
    const plan = endOrderPlan({ status: ord.status, autoRenew: ord.autoRenew, autoRenewBeforeSuspend: ord.autoRenewBeforeSuspend, exception: ord.exception });

    // Release every live assignment — reason ORDER_EXPIRED + the security-reset
    // stamps sweep 1b / cancelOrder use (rotation MARKERS: the upstream
    // rotation itself stays the manual step it is after any release). Guarded
    // on releasedAt: a concurrent release (sweep 1b at grace end, a per-proxy
    // admin Release) is never double-stamped.
    let released = 0;
    let resetHeld = false; let heldN = 0; // per proxy: one that had an IP whitelist is held even with the switch off
    for (const a of ord.assignments) {
      const r = await tx.assignment.updateMany({
        where: { id: a.id, releasedAt: null },
        // suspendedAt: the rescue path closes rows suspend stamped — clear it
        // like Resume does so a closed row never reads as "paused".
        data: { releasedAt: now, reason: 'ORDER_EXPIRED', reasonDetail: `Ended by admin · ${why}`, suspendedAt: null },
      });
      if (r.count === 0) continue;
      released++;
      if ((await releaseProxyRow(tx, a.proxyId, now, { toPool: true, health: 'HEALTHY', offData: releasedProxyData(now, false, true)! })).resetPending) { resetHeld = true; heldN++; }
    }
    // Post-wait truth (review find): the guarded releases above may have waited
    // on a concurrent sweep 1b / per-proxy Release that closed every row first
    // — an EXPIRED order with nothing left to release IS the end state, and
    // "ending" it again would only duplicate the client's bell and the audit
    // line. ACTIVE / SUSPENDED still need the status flip even with 0 rows.
    if (ord.status === 'EXPIRED' && released === 0) throw new Error('Already ended — this order is expired and its proxies were released.');

    // Bucket = what the sweep classifier computes right now (GRACE while the
    // clock is still inside grace, EXPIRED past it): step 2 re-buckets every
    // EXPIRED order each tick, so writing anything else would only flip-flop.
    // The live clock (orderTimeSignal / renewalClosed) is what the chips and
    // the client's Renew-vs-Buy-again decision read anyway.
    const bucket = orderBucket(ord.plan, { expiresAt: ord.expiresAt, renewalBucket: ord.renewalBucket, graceHours: orderGraceHours(ord.plan, ord.client, tierGrace) }, now.getTime());
    const inGrace = bucket === 'GRACE';
    const flip = await tx.order.updateMany({
      where: { id: orderId, status: { in: END_ORDER_NOW_STATUSES } },
      data: {
        status: 'EXPIRED',
        renewalBucket: bucket,
        autoRenew: plan.autoRenew,
        // Suspend residue: nothing will resume this order.
        autoRenewBeforeSuspend: null,
        credentialsBeforeSuspend: null,
        ...(plan.clearDuty ? { exception: null, excInfo: null } : {}),
      },
    });
    if (flip.count === 0) throw new Error('This order just changed — reload to see its current state.');

    await notify(tx, ord.clientId, endOrderClientNotice(ord.id, fmtDate(ord.expiresAt), released, inGrace), 'WARNING', `/orders/${ord.id}`);
    if (plan.emailMode === 'autoRenewExpired') {
      // Service-loss notice — transactional, ungated (P1-4), the sweep's own
      // form-A give-up template: the client was emailed that the proxies keep
      // working until grace end, and this action cuts that short.
      emailOutbox.push({ to: ord.client.email, ...autoRenewFailedExpiredEmail(ord.id) });
    } else if (plan.emailMode === 'incident' && ord.client.emailIncidents) {
      emailOutbox.push({ to: ord.client.email, ...incidentEmail(
        `Order ${ord.id} has ended`,
        [`Your order <strong>${ord.id}</strong> has ended — its term expired on ${fmtDate(ord.expiresAt)}${released > 0 ? ' and its proxies were released' : ''}.`,
         inGrace ? 'You can renew it from the order page to get fresh proxies.' : 'Start a new order to get fresh proxies.'],
        `/orders/${ord.id}`, 'View order') });
    }
    await log(tx, actor.id, 'ORDER.EXPIRE', 'ORDER', orderId,
      `Ended by ${actor.name ?? actor.id} · ${why} · from ${ord.status} · was due ${ord.expiresAt!.toISOString()} · bucket=${bucket ?? '—'}`
      + (plan.autoRenewRestored ? ' · auto-renew preference restored from suspension (inert while expired)' : plan.autoRenew ? ' · auto-renew preference kept (inert while expired)' : '')
      + (plan.clearDuty ? ` · ${ord.exception} cleared` : '')
      + (plan.rotationDuty && released > 0 ? ' · ROTATE proxy password + IP-rotation link on the upstream manually (duty carried over from the suspension)' : ''));
    if (released > 0) {
      await log(tx, actor.id, 'ORDER.RELEASE', 'ORDER', orderId,
        resetHeld && heldN < released
          ? `Released ${released} proxies · ended by admin · ${heldN} held out of the pool until the credential reset at the provider, ${released - heldN} returned to the pool`
          : resetHeld
          ? `Released ${released} ${released === 1 ? 'proxy' : 'proxies'} · ended by admin · held out of the pool until the credential reset at the provider`
          : `Released ${released} ${released === 1 ? 'proxy' : 'proxies'} to pool · ended by admin · credentials/IP rotation markers stamped`);
    }
    // One event, one name: the sweep records the same clear as
    // ORDER.EXCEPTION_CLEAR at grace end (step 1b′) — so does the admin end.
    if (plan.clearDuty) {
      await log(tx, actor.id, 'ORDER.EXCEPTION_CLEAR', 'ORDER', orderId,
        `${ord.exception} cleared · ended by admin — the provisioning duty died with the term`);
    }
    return { ok: true, released, from: ord.status };
  });
  // External HTTP after the commit — never inside the transaction.
  for (const e of emailOutbox) await sendEmail(e);
  return result;
}

export async function extendOrder({
  orderId, actor, additionalDays, paymentMethod, reason,
}: { orderId: string; actor: Actor; additionalDays?: number; paymentMethod?: 'comp' | 'balance' | 'invoice'; reason?: string }) {
  return prisma.$transaction(async tx => {
    // Order row FIRST (the lock every renewal / assign / end path takes): the
    // snapshot below is then authoritative. Without it a concurrent "End order
    // now" (or Cancel) commits between the read and the update at the bottom,
    // and the stale `status` written there resurrects the just-ended order as
    // ACTIVE with zero proxies (same peer-writer class as the renewal guards).
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;
    const ord = await tx.order.findUnique({ where: { id: orderId }, include: { plan: true } });
    if (!ord) throw new Error('Order not found');
    // Server-side mirror of the UI gate (the button renders for ACTIVE/EXPIRED
    // only): a NEW/PROVISIONING/SUSPENDED order has not started (or has paused)
    // its term — stamping expiresAt on it would violate the null-until-active
    // invariant: the sweep only expires ACTIVE orders, so the date would be a
    // zombie term, and a later activation would carry a possibly-past date
    // into ACTIVE (same hazard class as the New Order custom-expiry guard).
    if (ord.status !== 'ACTIVE' && ord.status !== 'EXPIRED') {
      throw new Error(
        ord.status === 'CANCELLED' ? 'Cannot extend a cancelled order'
        : ord.status === 'SUSPENDED' ? 'Cannot extend a suspended order — resume it first'
        : `Cannot extend a ${ord.status.toLowerCase()} order — its term starts at activation`);
    }

    // A trial is not extended (promo plan: no renewal, no grace — lib/promo.ts).
    if (isPromoPlan(ord.plan)) throw new Error('A trial order cannot be extended — create a regular order for this client instead');

    const now = new Date();
    const days = additionalDays ?? ord.plan.durationDays;
    // Sanity bound only (guards Invalid-Date overflow from a direct call) —
    // generous because `days` defaults to plan.durationDays, which createPlan
    // caps only at > 0, so a tight cap here could break the default Extend
    // click on a long plan (review find).
    if (!Number.isInteger(days) || days < 1 || days > 36_500) throw new Error('Days must be an integer 1..36500');
    // Optional free-text reason for the audit log (a free grant of paid time).
    const why = (reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
    const whySuffix = why ? ` · reason: ${why}` : '';

    // An EXPIRED order has had its proxies auto-released to the pool — a bare
    // term shift would reactivate it with nothing assigned. Re-provision
    // instead (fresh proxies pool-first; short pool → PAID_NOT_PROVISIONED
    // with the clock held for manual Assign).
    if (ord.status === 'EXPIRED') {
      const repro = await reprovisionRenewedOrder(tx, ord, actor.id, now);
      if (repro) {
        // The granted period is the term (audit OPS-03): this branch gave the
        // plan's full duration whatever the admin picked — 7 free days on an
        // expired 30-day order became 30.
        const customTerm = days !== ord.plan.durationDays;
        if (customTerm && !repro.fullyAssigned) {
          // The order would wait in PROVISIONING with the clock held, and the
          // Assign that later activates it stamps the PLAN term — there is no
          // place to keep a different period. Refuse rather than grant another
          // term than the one chosen; the throw rolls the picks back.
          throw new Error(ord.autoProvision
            ? `Not enough free proxies to start a ${days}-day term now (${repro.assignedCount} of ${ord.qty} available). Free up proxies, or choose the plan term (${ord.plan.durationDays} days): the order then waits for proxies and its term starts when they are assigned.`
            : `This order is fulfilled by hand, so its term starts when proxies are assigned and is the plan term. Choose ${ord.plan.durationDays} days.`);
        }
        const freshExpiry = repro.fullyAssigned ? extendedExpiry({ status: 'EXPIRED', expiresAt: ord.expiresAt, liveAssignments: 0 }, days, now) : null;
        if (freshExpiry) repro.data.expiresAt = freshExpiry;
        await tx.order.update({ where: { id: orderId }, data: repro.data });
        await notify(tx, ord.clientId,
          repro.fullyAssigned
            ? `Order ${orderId} renewed — ${ord.qty} fresh ${ord.qty === 1 ? 'proxy' : 'proxies'} assigned`
            : `Order ${orderId} renewed — proxies are being provisioned`,
          'SUCCESS', `/orders/${orderId}`);
        await log(tx, actor.id, 'ORDER.EXTEND', 'ORDER', orderId,
          `Extended after expiry · ${days} days · re-provisioned ${repro.assignedCount}/${ord.qty} · method=${paymentMethod ?? 'comp'}${repro.fullyAssigned ? '' : ord.autoProvision ? ' · PAID_NOT_PROVISIONED' : ' · waiting for manual assignment'}${whySuffix}`);
        return { ok: true, newExpiry: freshExpiry };
      }
    }

    // Anchor on the ORIGINAL expiry so an admin Extend during grace stays
    // contiguous (renewal-policy PR). No past-grace block here — admin Extend
    // is a deliberate manual override (comp/grant), unlike the client paths.
    // renewalBase floors to `now` when the granted days would otherwise land
    // wholly in the past, so the grant can't evaporate on the next sweep.
    // Same helper as the dialog's preview (extendedExpiry → renewalBase): this
    // point is reached only by an order that still holds proxies.
    const newExpiry = extendedExpiry({ status: ord.status, expiresAt: ord.expiresAt, liveAssignments: 1 }, days, now);

    await tx.order.update({
      where: { id: orderId },
      data: {
        expiresAt: newExpiry,
        status: ord.status === 'EXPIRED' ? 'ACTIVE' : ord.status,
        renewalBucket: 'RENEWED',
        lastReminderAt: null,
        // A renewed order starts its next term with no failed-auto-renew stamp:
        // the sweep sends its "auto-renew failed" notice only on the first
        // failure of a term, and a stale stamp would make the next one silent.
        autoRenewLastAttemptAt: null,
        exception: ord.exception === 'RENEWAL_NOT_EXTENDED' ? null : ord.exception,
      },
    });

    await notify(tx, ord.clientId,
      `Order ${orderId} extended by ${days} days. New expiry: ${fmtDate(newExpiry)}`,
      'SUCCESS', `/orders/${orderId}`,
    );
    await log(tx, actor.id, 'ORDER.EXTEND', 'ORDER', orderId, `Extended ${days} days · method=${paymentMethod ?? 'comp'}${whySuffix}`);
    return { ok: true, newExpiry };
  });
}

/**
 * Renewal-of-EXPIRED re-provisioning (product decision 2026-07-07: proxies
 * return to the pool the moment an order expires). Extending the term is then
 * not enough — the client paid and holds nothing. Re-run the activation
 * contract instead, exactly like a new order:
 *   · order.autoProvision (purchase-time snapshot) → pool-first pick;
 *     full → ACTIVE with a FRESH term from now; short → PROVISIONING +
 *     PAID_NOT_PROVISIONED with the clock held (expiresAt null) until manual
 *     Assign stamps the full term (see assignProxyManually).
 *   · autoProvision OFF → PROVISIONING, manual fulfilment, clock held.
 *
 * Returns null when the order still holds live assignments — the caller then
 * applies its normal "shift expiresAt" extension. Used by every path that can
 * reactivate an EXPIRED order: settleAwaitingPayment (crypto renewal),
 * checkout/place (balance renewal), extendOrder (admin Extend).
 */
export async function reprovisionRenewedOrder(
  tx: Tx,
  ord: { id: string; qty: number; region: string; activatedAt: Date | null; autoProvision: boolean; plan: { carrier: string; pool: string; durationDays: number; promo?: boolean | null; termHours?: number | null } },
  actorId: string,
  now: Date,
): Promise<null | { fullyAssigned: boolean; assignedCount: number; data: Prisma.OrderUpdateInput }> {
  // Serialize concurrent re-provisions of the SAME order (review 2026-08-12):
  // the live-count below is a plain read — under READ COMMITTED two renewal
  // transactions (double-click one-click renewal; MarkPaid racing a crypto
  // settle) could both see live=0 and each assign qty proxies → 2×qty live
  // assignments and a double-charged term. Same row-lock recipe as
  // assignProxyManually; one lock here covers all five renewal entry points.
  await tx.$queryRaw`SELECT id FROM orders WHERE id = ${ord.id} FOR UPDATE`;
  const live = await tx.assignment.count({ where: { orderId: ord.id, releasedAt: null } });
  if (live > 0) return null; // proxies still bound — plain term extension applies

  let assignedCount = 0;
  if (ord.autoProvision) {
    const candidates = await tx.proxy.findMany({
      where: { carrier: ord.plan.carrier, region: ord.region, pool: ord.plan.pool, status: 'AVAILABLE', health: 'HEALTHY' },
      take: ord.qty,
    });
    if (candidates.length < ord.qty) {
      const more = await tx.proxy.findMany({
        where: { carrier: ord.plan.carrier, region: ord.region, status: 'AVAILABLE', health: 'HEALTHY', id: { notIn: candidates.map(c => c.id) } },
        take: ord.qty - candidates.length,
      });
      candidates.push(...more);
    }
    const ids = await newAssignmentIds(tx, candidates.length);
    for (let i = 0; i < candidates.length; i++) {
      await tx.assignment.create({
        data: { id: ids[i], orderId: ord.id, proxyId: candidates[i].id, actorId, assignedAt: now },
      });
      await tx.proxy.update({ where: { id: candidates[i].id }, data: { status: 'ASSIGNED', currentOrderId: ord.id } });
      assignedCount++;
    }
  }

  const fullyAssigned = ord.autoProvision && assignedCount >= ord.qty;
  return {
    fullyAssigned, assignedCount,
    data: {
      status: fullyAssigned ? 'ACTIVE' : 'PROVISIONING',
      activatedAt: ord.activatedAt ?? (fullyAssigned ? now : null),
      expiresAt: fullyAssigned ? new Date(now.getTime() + planTermMs(ord.plan)) : null,
      credentialsSentAt: fullyAssigned ? now : null,
      credentialsChannel: null,
      renewalBucket: 'RENEWED',
      lastReminderAt: null,
      // A renewed order starts its next term with no failed-auto-renew stamp:
      // the sweep sends its "auto-renew failed" notice only on the first
      // failure of a term, and a stale stamp would make the next one silent.
      autoRenewLastAttemptAt: null,
      exception: ord.autoProvision && !fullyAssigned ? 'PAID_NOT_PROVISIONED' : null,
      excInfo: ord.autoProvision && !fullyAssigned ? `Renewal re-provisioning — pool had ${assignedCount}/${ord.qty}` : null,
    },
  };
}

// proxyIds === null ⇒ AUTO mode: pick up to the order's deficit from the pool
// inside the same transaction, using the standard two-pass matcher every
// automated path uses (carrier+region+plan.pool, then carrier+region). Manual
// mode takes explicit ids — ANY available proxy is admin-assignable (pool and
// even region are soft preferences, not invariants; the UI flags mismatches).
export async function assignProxyManually({
  orderId, proxyIds, actor,
}: { orderId: string; proxyIds: string[] | null; actor: Actor }) {
  const emailOutbox: { to: string; subject: string; html: string; text?: string }[] = [];
  const telegramOutbox: TelegramOutbox = [];
  const result = await prisma.$transaction(async tx => {
    // Serialize concurrent assigns to the SAME order: the deficit is computed
    // from the open-assignment count, and two READ-COMMITTED transactions each
    // reading it before the other commits could jointly over-fill past qty with
    // different proxies (the partial unique index only blocks the same proxy
    // twice). A row lock makes the second assign wait and re-read the true count.
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;
    const ord = await tx.order.findUnique({
      where: { id: orderId },
      include: {
        plan: true,
        assignments: { where: { releasedAt: null } },
        client: { select: { email: true, emailIncidents: true, telegramChatId: true, telegramAll: true } },
      },
    });
    if (!ord) throw new Error('Order not found');
    // Server-side mirror of the UI showAssign gate (report №8) — the action
    // used to trust the UI: an unpaid or dead order would be resurrected to
    // ACTIVE by the fullyAssigned branch below.
    if (['CANCELLED', 'EXPIRED', 'SUSPENDED'].includes(ord.status)) {
      throw new Error(`Cannot assign proxies to a ${ord.status.toLowerCase()} order`);
    }
    if (!['PAID', 'FREE', 'CONFIRMED'].includes(ord.paymentStatus)) {
      throw new Error(`Order is not paid (payment status ${ord.paymentStatus}) — confirm the payment first`);
    }

    const now = new Date();
    const deficit = ord.qty - ord.assignments.length;
    if (deficit <= 0) throw new Error('Order already has its full proxy count');

    let picked: string[];
    let autoMode = false;
    if (proxyIds === null) {
      // Auto: in-tx pool-first pick, capped at the deficit — never over-fills,
      // never races a stale prefetched list.
      autoMode = true;
      const found = await tx.proxy.findMany({
        where: { carrier: ord.plan.carrier, region: ord.region, pool: ord.plan.pool, status: 'AVAILABLE', health: 'HEALTHY' },
        take: deficit, select: { id: true },
      });
      if (found.length < deficit) {
        const more = await tx.proxy.findMany({
          where: { carrier: ord.plan.carrier, region: ord.region, status: 'AVAILABLE', health: 'HEALTHY', id: { notIn: found.map(c => c.id) } },
          take: deficit - found.length, select: { id: true },
        });
        found.push(...more);
      }
      if (found.length === 0) {
        throw new Error(`No available healthy proxies match ${ord.plan.carrier} · ${ord.region} — pick one manually or register more`);
      }
      picked = found.map(c => c.id);
    } else {
      picked = [...new Set(proxyIds)];
      if (picked.length === 0) throw new Error('Pick at least one proxy');
      if (picked.length > deficit) {
        throw new Error(`Order only needs ${deficit} more ${deficit === 1 ? 'proxy' : 'proxies'}`);
      }
    }

    const ids = await newAssignmentIds(tx, picked.length);
    for (let i = 0; i < picked.length; i++) {
      const pid = picked[i];
      const p = await tx.proxy.findUnique({ where: { id: pid } });
      if (!p) throw new Error(`Proxy ${pid} not found`);
      if (p.status !== 'AVAILABLE') throw new Error(`Proxy ${pid} is ${p.status}`);
      // AVAILABLE⟹HEALTHY is an invariant (PR #104), but assignment makes the
      // proxy client-visible — check explicitly rather than lean on it.
      if (p.health !== 'HEALTHY') throw new Error(`Proxy ${pid} is ${p.health} — heal it before assigning`);
      await tx.assignment.create({
        data: { id: ids[i], orderId, proxyId: pid, actorId: actor.id, assignedAt: now },
      });
      await tx.proxy.update({ where: { id: pid }, data: { status: 'ASSIGNED', currentOrderId: orderId } });
    }

    const currentlyAssigned = ord.assignments.length + picked.length;
    const fullyAssigned = currentlyAssigned >= ord.qty;
    if (fullyAssigned) {
      // First activation consumes a persisted admin custom expiry. If the date
      // passed while the order waited, REFUSE rather than silently grant a full
      // term or activate born-expired — the admin is right here and can cancel
      // and recreate with a fresh date (the recreation flow this feature
      // serves). Top-ups of an already-active term (ord.expiresAt set) skip
      // this entirely. The throw rolls back the whole tx — no proxies stick.
      if (ord.expiresAt === null && ord.customExpiresAt && ord.customExpiresAt.getTime() <= now.getTime()) {
        throw new Error(`Custom expiry ${fmtDate(ord.customExpiresAt)} has already passed — cancel this order and recreate it with a new date, or extend after activating without one`);
      }
      await tx.order.update({
        where: { id: orderId },
        data: {
          status: 'ACTIVE',
          activatedAt: ord.activatedAt ?? now,
          // Honour the plan's real term — was hardcoded +30d, so a 7- or
          // 90-day plan provisioned via manual Assign got 30 days (P1 #1).
          // A pending custom expiry (recreation flow) wins over the full term.
          expiresAt: ord.expiresAt ?? ord.customExpiresAt ?? new Date(now.getTime() + planTermMs(ord.plan)),
          customExpiresAt: null,
          credentialsSentAt: ord.credentialsSentAt ?? now,
          credentialsChannel: ord.credentialsChannel ?? null,
          // A New-Order "hold for manual assignment" (autoProvision snapshotted
          // false on an auto-provision plan) is a one-time creation choice, not
          // a lifetime fulfilment mode — once the admin has hand-picked the
          // proxies, lift the hold so mid-term faulty-proxy backfill and
          // renewal re-provisioning self-heal again (review find). Upgrade
          // only: an unconditional `= plan.autoProvision` would DOWNGRADE a
          // born-auto order to manual when the plan was edited auto→manual
          // after purchase, violating the purchase-time-snapshot semantics
          // (transitions.ts:162) on a plain pool-short top-up (round-3 find).
          ...(ord.plan.autoProvision && !ord.autoProvision ? { autoProvision: true } : {}),
        },
      });
      // Delivery notice on every channel we have — this is the moment
      // orderPaidEmail / resumeOrder promised to tell the client about, and it
      // used to produce nothing but a bell they had to be in the portal to see.
      // Two wordings, same split the sweep's backfill already makes: a first
      // fill ACTIVATES the order, a later one RESTORES a reopened deficit.
      const restored = ord.status === 'ACTIVE';
      const readyMsg = restored
        ? `Order ${orderId} is back to its full ${ord.qty} ${ord.qty === 1 ? 'proxy' : 'proxies'}`
        : `Your proxies for ${orderId} are ready`;
      await notify(tx, ord.clientId, readyMsg, 'SUCCESS', `/orders/${orderId}`);
      // The activation notice is transactional — it is the delivery receipt for
      // something the client paid for, so it is NOT gated, exactly like
      // orderPaidEmail. The restore variant closes an incident thread, so it
      // honours emailIncidents like every other incident mail (and like the
      // sweep's own backfill mail, which is the same event via the pool).
      if (!restored || ord.client.emailIncidents) {
        emailOutbox.push({ to: ord.client.email, ...proxiesReadyEmail(orderId, ord.qty, restored) });
      }
      telegramOutbox.push({ chatId: ord.client.telegramAll ? ord.client.telegramChatId : null, text: `✅ ${readyMsg}` });
    }
    // One reconciler for the exception + excInfo, full or partial: it recounts
    // SERVING assignments vs qty, so a partial top-up refreshes the stale
    // "0/N provisioned" fraction, a full one clears PAID_NOT_PROVISIONED *and*
    // REPLACEMENT_PENDING (the old inline clear handled only PNP and never
    // updated excInfo on partial assigns), and a full-but-one-slot-FAULTY
    // order stays flagged — consistent with the deficit widget's math.
    await refreshProvisionException(tx, orderId);

    await log(tx, actor.id, 'PROXY.ASSIGN', 'ORDER', orderId,
      `${autoMode ? 'Auto-assigned' : 'Manually assigned'} ${picked.length} ${picked.length === 1 ? 'proxy' : 'proxies'} · [${picked.join(', ')}]${autoMode ? ' · pool-first' : ''}`);
    return { ok: true, fullyAssigned, assigned: picked };
  });
  for (const e of emailOutbox) await sendEmail(e);
  await flushTelegram(telegramOutbox);
  return result;
}

// P1-3 (truth-in-UI, owner decision 2026-07-20): the old "Send credentials"
// never dispatched anything — it stamped credentialsSentAt while the toast
// claimed an email went out. Renamed to the honest semantics: the admin hands
// credentials over out-of-band (messenger / email themselves) and RECORDS the
// fact. Real dispatch stays deferred (Stage-1.5 decision 7 / P2 backlog).
// No client bell here: the "your proxies are ready" signal already fires at
// full assignment (assignProxyManually / activation paths) — a second row for
// admin bookkeeping would duplicate the signal (coherent-signals rule).
export async function markCredentialsDelivered({ orderId, actor }: { orderId: string; actor: Actor }) {
  return prisma.$transaction(async tx => {
    const ord = await tx.order.findUnique({
      where: { id: orderId },
      include: { assignments: { where: { releasedAt: null }, select: { id: true } } },
    });
    if (!ord) throw new Error('Order not found');
    // Server-side gate (the old action trusted the UI — the bulk bar allowed
    // any PROVISIONING order, even unpaid or with zero proxies): recording a
    // delivery that cannot have happened is exactly the dishonesty this
    // rename removes.
    if (['CANCELLED', 'EXPIRED', 'SUSPENDED'].includes(ord.status)) {
      throw new Error(`Cannot mark credentials delivered on a ${ord.status.toLowerCase()} order`);
    }
    if (!['PAID', 'FREE', 'CONFIRMED'].includes(ord.paymentStatus) && !ord.manualProvisioning) {
      throw new Error(`Order is not paid (payment status ${ord.paymentStatus}) — confirm the payment first`);
    }
    if (ord.assignments.length === 0) throw new Error('No proxies assigned — nothing to deliver yet');
    if (ord.credentialsSentAt) throw new Error('Credentials are already marked delivered');
    await tx.order.update({
      where: { id: orderId },
      data: { credentialsSentAt: new Date(), credentialsChannel: 'MANUAL' },
    });
    await log(tx, actor.id, 'ORDER.CREDENTIALS_DELIVERED', 'ORDER', orderId,
      'Marked delivered by admin — recorded only, nothing auto-sent');
    return { ok: true };
  });
}

/* ════════════════════════════════════════════════════════════════════════
   PROXIES
   ════════════════════════════════════════════════════════════════════════ */

// Set / refresh / clear an order's under-provision exception from its LIVE
// deficit. Only touches the under-provision buckets (REPLACEMENT_PENDING and
// the never-provisioned PAID_NOT_PROVISIONED) — an unrelated exception
// (e.g. RENEWAL_NOT_EXTENDED) is left as-is; the derived under-provisioned
// count remains the authoritative signal regardless. Returns the live count.
// "Effectively serving" excludes a proxy that is FAULTY/OFFLINE: its assignment
// is deliberately kept open (so markProxyHealthy can heal it in place), but it
// is not actually carrying traffic, so it must count toward the deficit.
const SERVING_PROXY = { status: { not: 'FAULTY' as const }, health: { not: 'OFFLINE' as const } };

// A REPLACEMENT_PENDING raised by the CLIENT (clientRequestReplacement) carries
// a specific reason in excInfo and is NOT a deficit signal — the requested
// proxy is still attached. The deficit reconciler must leave it entirely alone
// (topping up an unrelated empty slot, a sweep backfill, or a heal must not
// silently erase the client's request); it is resolved only by the admin's
// Replace (which clears it explicitly).
const CLIENT_REQUEST_PREFIX = 'Client requested replacement';

export async function refreshProvisionException(tx: Tx, orderId: string): Promise<{ qty: number; live: number; deficit: number } | null> {
  const o = await tx.order.findUnique({ where: { id: orderId }, select: { qty: true, status: true, exception: true, excInfo: true } });
  if (!o) return null;
  const live = await tx.assignment.count({ where: { orderId, releasedAt: null, proxy: SERVING_PROXY } });
  const deficit = o.qty - live;
  const isClientRequest = o.exception === 'REPLACEMENT_PENDING' && (o.excInfo ?? '').startsWith(CLIENT_REQUEST_PREFIX);
  if (isClientRequest) return { qty: o.qty, live, deficit }; // owned by the Replace flow, not the deficit reconciler
  const isUnderExc = o.exception === null || o.exception === 'REPLACEMENT_PENDING' || o.exception === 'PAID_NOT_PROVISIONED';
  const active = o.status === 'ACTIVE' || o.status === 'PROVISIONING';
  if (deficit > 0 && active) {
    if (isUnderExc) {
      // Preserve the never-provisioned type; otherwise flag replacement pending.
      const exc: OrderException = o.exception === 'PAID_NOT_PROVISIONED' ? 'PAID_NOT_PROVISIONED' : 'REPLACEMENT_PENDING';
      // Honest suffix per type — a partially-assigned PNP order renders under
      // the "Paid but not provisioned" banner, where "replacement pending"
      // read wrong.
      const suffix = exc === 'PAID_NOT_PROVISIONED' ? 'provisioning incomplete' : 'replacement pending';
      await tx.order.update({ where: { id: orderId }, data: { exception: exc, excInfo: `${live}/${o.qty} proxies attached — ${suffix}` } });
    }
  } else if (deficit <= 0 && (o.exception === 'REPLACEMENT_PENDING' || o.exception === 'PAID_NOT_PROVISIONED')) {
    await tx.order.update({ where: { id: orderId }, data: { exception: null, excInfo: null } });
  }
  return { qty: o.qty, live, deficit };
}

// Top up an order's live assignments toward its qty from the AVAILABLE pool
// (pool-first: exact carrier+region+pool, then carrier+region). Used by the
// sweep auto-backfill step. Never over-fills; returns what it added.
export async function backfillOrderProxies(
  tx: Tx,
  order: { id: string; qty: number; region: string; plan: { carrier: string; pool: string } },
  actorId: string,
  now: Date,
): Promise<{ added: number; fully: boolean; live: number }> {
  const live = await tx.assignment.count({ where: { orderId: order.id, releasedAt: null } });
  const deficit = order.qty - live;
  if (deficit <= 0) return { added: 0, fully: true, live };

  const candidates = await tx.proxy.findMany({
    where: { carrier: order.plan.carrier, region: order.region, pool: order.plan.pool, status: 'AVAILABLE', health: 'HEALTHY' },
    take: deficit,
  });
  if (candidates.length < deficit) {
    const more = await tx.proxy.findMany({
      where: { carrier: order.plan.carrier, region: order.region, status: 'AVAILABLE', health: 'HEALTHY', id: { notIn: candidates.map(c => c.id) } },
      take: deficit - candidates.length,
    });
    candidates.push(...more);
  }
  if (candidates.length > 0) {
    const ids = await newAssignmentIds(tx, candidates.length);
    for (let i = 0; i < candidates.length; i++) {
      await tx.assignment.create({
        data: { id: ids[i], orderId: order.id, proxyId: candidates[i].id, actorId, assignedAt: now, reason: 'REPLACEMENT', reasonDetail: 'Auto-filled from pool' },
      });
      await tx.proxy.update({ where: { id: candidates[i].id }, data: { status: 'ASSIGNED', currentOrderId: order.id } });
    }
  }
  const newLive = live + candidates.length;
  return { added: candidates.length, fully: newLive >= order.qty, live: newLive };
}

export async function markProxyFaulty({
  proxyId, actor, reason, autoReplace,
}: { proxyId: string; actor: Actor; reason: string; autoReplace: boolean }) {
  const outbox: { chatId: string | null; text: string }[] = [];
  const emailOutbox: { to: string; subject: string; html: string; text?: string }[] = [];
  const result = await prisma.$transaction(async tx => {
    const proxy = await tx.proxy.findUnique({
      where: { id: proxyId },
      include: { assignments: { where: { releasedAt: null }, include: { order: { include: { client: { select: { id: true, telegramChatId: true, telegramAll: true, email: true, emailIncidents: true } } } } } } },
    });
    if (!proxy) throw new Error('Proxy not found');

    await tx.proxy.update({
      where: { id: proxyId },
      data: { status: 'FAULTY', health: 'OFFLINE' },
    });

    // Optionally auto-replace: close the old assignment, bind a fresh proxy.
    let replacement: string | null = null;
    let replacedOrderId: string | null = null;
    if (autoReplace && proxy.assignments.length > 0) {
      const a = proxy.assignments[0];
      const candidate = await tx.proxy.findFirst({
        where: { carrier: proxy.carrier, region: proxy.region, pool: proxy.pool, status: 'AVAILABLE', health: 'HEALTHY' },
      });
      if (candidate) {
        await tx.assignment.update({
          where: { id: a.id },
          data: { releasedAt: new Date(), reason: 'REPLACEMENT', reasonDetail: `Replaced by ${candidate.id}` },
        });
        await releaseProxyRow(tx, proxyId, new Date(), { toPool: false, offData: { currentOrderId: null, status: 'RELEASED' } });
        const [aid] = await newAssignmentIds(tx, 1);
        await tx.assignment.create({
          data: { id: aid, orderId: a.orderId, proxyId: candidate.id, actorId: actor.id, reason: 'REPLACEMENT', reasonDetail: `Replaces ${proxyId}` },
        });
        await tx.proxy.update({ where: { id: candidate.id }, data: { status: 'ASSIGNED', currentOrderId: a.orderId } });
        replacement = candidate.id;
        replacedOrderId = a.orderId;
      }
    }

    // Reconcile exception + notify the client for every affected order.
    // (Previously silent when the order already carried any exception — a
    // second fault on the same order left the client uninformed.)
    for (const a of proxy.assignments) {
      if (replacedOrderId === a.orderId) {
        // Replacement filled the gap — refresh (may clear if now full).
        await refreshProvisionException(tx, a.orderId);
        await notify(tx, a.order.clientId, `Faulty proxy ${proxyId} replaced with ${replacement}`, 'SUCCESS', `/proxies/${replacement}`);
        outbox.push({ chatId: a.order.client.telegramAll ? a.order.client.telegramChatId : null, text: `⚠️ A proxy on order ${a.orderId} failed and was automatically replaced with ${replacement}. No action needed.` });
        if (a.order.client.emailIncidents) {
          emailOutbox.push({ to: a.order.client.email, ...incidentEmail(
            `Proxy replaced on order ${a.orderId}`,
            [`A proxy on order <strong>${a.orderId}</strong> failed and was automatically replaced with <strong>${replacement}</strong>.`,
             'No action is needed — fresh credentials are in your portal.'],
            `/orders/${a.orderId}`, 'View order') });
        }
      } else {
        const st = await refreshProvisionException(tx, a.orderId);
        const frac = st ? `${st.live}/${st.qty} proxies attached` : 'replacement pending';
        await notify(tx, a.order.clientId,
          `Proxy ${proxyId} on order ${a.orderId} flagged faulty — a replacement is being arranged (${frac})`,
          'WARNING', `/orders/${a.orderId}`);
        outbox.push({ chatId: a.order.client.telegramAll ? a.order.client.telegramChatId : null, text: `⚠️ A proxy on your order ${a.orderId} was flagged faulty. ${frac} — a replacement is being arranged.` });
        if (a.order.client.emailIncidents) {
          emailOutbox.push({ to: a.order.client.email, ...incidentEmail(
            `Proxy issue on order ${a.orderId}`,
            [`Proxy <strong>${proxyId}</strong> on order <strong>${a.orderId}</strong> was flagged faulty (${frac}).`,
             'A replacement is being arranged — we’ll notify you when it’s ready.'],
            `/orders/${a.orderId}`, 'View order') });
        }
      }
    }

    await log(tx, actor.id, 'PROXY.MARK_FAULTY', 'PROXY', proxyId,
      `Faulty · ${reason}${autoReplace ? ` · auto-replace=${replacement ?? 'no candidate'}` : ''}${replacement ? ' · old proxy parked as RELEASED (not sellable until Return to pool)' : ''}`);
    return { ok: true, replacement };
  });
  for (const m of outbox) await sendTelegram(m.chatId, m.text);
  for (const e of emailOutbox) await sendEmail(e);
  return result;
}

// Swap ONE serving proxy on an order for a fresh healthy one from the same
// pool. Standalone action (the prototype's "Replace" flow): the old proxy is
// released back to the pool and a new AVAILABLE+HEALTHY proxy takes its slot,
// so the order's live count is unchanged and the client gets new credentials.
// Pool-first: exact carrier+region+pool, then carrier+region.
// newProxyId picks a SPECIFIC replacement (admin override — any AVAILABLE
// healthy proxy, pool/region are soft preferences); omitted ⇒ auto pool-first
// pick as before. reason is the admin's replacement reason — it lands in the
// released assignment's reasonDetail and the audit log (NOT in client-facing
// notifications: the client sees the swap, not the internal cause).
export async function replaceProxy({ orderId, proxyId, actor, newProxyId, reason }: {
  orderId: string; proxyId: string; actor: Actor; newProxyId?: string; reason?: string;
}) {
  // Required reason (owner rule) — enforced at the server, not only in the
  // modal, so no direct action call can skip it. Trimmed + capped to match the
  // clientRequestReplacement precedent.
  const cleanReason = (reason ?? '').trim().slice(0, 100);
  if (!cleanReason) throw new Error('A replacement reason is required');
  const outbox: { chatId: string | null; text: string }[] = [];
  const emailOutbox: { to: string; subject: string; html: string; text?: string }[] = [];
  const result = await prisma.$transaction(async tx => {
    const assignment = await tx.assignment.findFirst({
      where: { orderId, proxyId, releasedAt: null },
      include: {
        proxy: true,
        order: { include: { plan: { select: { carrier: true, pool: true } }, client: { select: { id: true, telegramChatId: true, telegramAll: true, email: true, emailIncidents: true } } } },
      },
    });
    if (!assignment) throw new Error('That proxy is not currently assigned to this order');
    const ord = assignment.order;
    // Capture whether this order carried a client-raised replacement request:
    // the deficit reconciler now leaves those alone, so the admin's Replace
    // (the resolution) must clear it explicitly below.
    const wasClientRequest = ord.exception === 'REPLACEMENT_PENDING' && (ord.excInfo ?? '').startsWith(CLIENT_REQUEST_PREFIX);
    // Server-side status gate (was UI-only): the bulk bar could reach a
    // suspended/expired order's stray open assignment.
    if (!['ACTIVE', 'PROVISIONING'].includes(ord.status)) {
      throw new Error(`Cannot replace a proxy on a ${ord.status.toLowerCase()} order`);
    }

    let candidate;
    if (newProxyId) {
      if (newProxyId === proxyId) throw new Error('Replacement must be a different proxy');
      const p = await tx.proxy.findUnique({ where: { id: newProxyId } });
      if (!p) throw new Error(`Proxy ${newProxyId} not found`);
      if (p.status !== 'AVAILABLE') throw new Error(`Proxy ${newProxyId} is ${p.status}`);
      if (p.health !== 'HEALTHY') throw new Error(`Proxy ${newProxyId} is ${p.health} — a replacement must be healthy`);
      candidate = p;
    } else {
      const pick = async (where: any) => tx.proxy.findFirst({
        where: { ...where, status: 'AVAILABLE', health: 'HEALTHY', id: { not: proxyId } },
      });
      candidate =
        (await pick({ carrier: ord.plan.carrier, region: ord.region, pool: ord.plan.pool })) ??
        (await pick({ carrier: ord.plan.carrier, region: ord.region }));
      if (!candidate) throw new Error(`No healthy proxy available in ${ord.plan.carrier} · ${ord.region} to replace ${proxyId} — pick one manually from another pool`);
    }

    const now = new Date();
    // Park the old proxy as RELEASED with security-reset markers (it is NOT
    // sellable until an admin clicks Return to pool — audit OPS-01). The
    // machine-generated "Replaced by X" prefix stays — the history table's
    // old→new linkage reads it; the human reason is appended after it.
    await tx.assignment.update({
      where: { id: assignment.id },
      data: { releasedAt: now, reason: 'REPLACEMENT', reasonDetail: `Replaced by ${candidate.id} — ${cleanReason}` },
    });
    await releaseProxyRow(tx, proxyId, now, { toPool: false, health: 'HEALTHY',
      offData: { status: 'RELEASED', health: 'HEALTHY', currentOrderId: null, securityResetAt: now, passwordRotatedAt: now, ipRotatedAt: now } });
    // Assign the fresh proxy into the freed slot.
    const [aid] = await newAssignmentIds(tx, 1);
    await tx.assignment.create({
      data: { id: aid, orderId, proxyId: candidate.id, actorId: actor.id, assignedAt: now, reason: 'REPLACEMENT', reasonDetail: `Replaces ${proxyId}` },
    });
    await tx.proxy.update({ where: { id: candidate.id }, data: { status: 'ASSIGNED', currentOrderId: orderId } });

    await refreshProvisionException(tx, orderId);
    // A client-raised replacement request is resolved by this Replace — the
    // reconciler leaves it alone, so clear it here (unless a real deficit still
    // flags the order through the reconciler above).
    if (wasClientRequest) {
      const still = await tx.order.findUnique({ where: { id: orderId }, select: { exception: true, excInfo: true } });
      if (still?.exception === 'REPLACEMENT_PENDING' && (still.excInfo ?? '').startsWith(CLIENT_REQUEST_PREFIX)) {
        await tx.order.update({ where: { id: orderId }, data: { exception: null, excInfo: null } });
      }
    }
    await notify(tx, ord.clientId,
      `A proxy on order ${orderId} was replaced — ${candidate.id} is ready with fresh credentials`,
      'SUCCESS', `/orders/${orderId}`);
    outbox.push({ chatId: ord.client.telegramAll ? ord.client.telegramChatId : null,
      text: `✅ A proxy on your order ${orderId} was replaced with a fresh one (${candidate.id}). New credentials are in your portal.` });
    if (ord.client.emailIncidents) {
      emailOutbox.push({ to: ord.client.email, ...incidentEmail(
        `Proxy replaced on order ${orderId}`,
        [`A proxy on order <strong>${orderId}</strong> was replaced — <strong>${candidate.id}</strong> is ready with fresh credentials in your portal.`],
        `/orders/${orderId}`, 'View order') });
    }
    await log(tx, actor.id, 'PROXY.REPLACE', 'PROXY', proxyId,
      `Replaced with ${candidate.id} on order ${orderId} · old proxy parked as RELEASED (not sellable until Return to pool) · reason: ${cleanReason}${newProxyId ? ' · picked manually' : ''}`);
    return { ok: true as const, replacement: candidate.id, released: proxyId };
  });
  for (const m of outbox) await sendTelegram(m.chatId, m.text);
  for (const e of emailOutbox) await sendEmail(e);
  return result;
}

export async function releaseProxy({ proxyId, actor }: { proxyId: string; actor: Actor }) {
  const outbox: { chatId: string | null; text: string }[] = [];
  const emailOutbox: { to: string; subject: string; html: string; text?: string }[] = [];
  const result = await prisma.$transaction(async tx => {
    const proxy = await tx.proxy.findUnique({
      where: { id: proxyId },
      include: { assignments: { where: { releasedAt: null }, include: { order: { include: { client: { select: { id: true, telegramChatId: true, telegramAll: true, email: true, emailIncidents: true } } } } } } },
    });
    if (!proxy) throw new Error('Proxy not found');
    await tx.assignment.updateMany({
      where: { proxyId, releasedAt: null },
      data: { releasedAt: new Date(), reason: 'CANCEL', reasonDetail: 'Admin released' },
    });
    // Only a proxy that actually served a client needs new credentials.
    if (proxy.assignments.length > 0) {
      await releaseProxyRow(tx, proxyId, new Date(), { toPool: false, offData: { status: 'RELEASED', currentOrderId: null } });
    } else {
      await tx.proxy.update({ where: { id: proxyId }, data: { status: 'RELEASED', currentOrderId: null } });
    }
    // The client's proxy just vanished from their portal. Flag the deficit on
    // active orders (was silently left "healthy") and tell the client.
    for (const a of proxy.assignments) {
      const st = await refreshProvisionException(tx, a.orderId);
      const stillActive = a.order.status === 'ACTIVE' || a.order.status === 'PROVISIONING';
      const frac = st ? `${st.live}/${st.qty} proxies attached` : '';
      await notify(tx, a.order.clientId,
        stillActive
          ? `Proxy ${proxyId} on order ${a.orderId} was released — a replacement is being arranged (${frac})`
          : `Proxy ${proxyId} on order ${a.orderId} was released by support — contact us if this is unexpected`,
        'WARNING', `/orders/${a.orderId}`);
      outbox.push({ chatId: a.order.client.telegramAll ? a.order.client.telegramChatId : null,
        text: stillActive
          ? `⚠️ A proxy on your order ${a.orderId} was released. ${frac} — a replacement is being arranged.`
          : `A proxy on your order ${a.orderId} was released by support. Contact us if this is unexpected.` });
      // Faulty→release is the canonical two-step flow: mark-faulty already
      // emailed "a replacement is being arranged" with the same fraction —
      // a second identical email adds nothing (review find). Bell/log stay.
      if (a.order.client.emailIncidents && proxy.status !== 'FAULTY') {
        emailOutbox.push({ to: a.order.client.email, ...incidentEmail(
          `Proxy released on order ${a.orderId}`,
          stillActive
            ? [`Proxy <strong>${proxyId}</strong> on order <strong>${a.orderId}</strong> was released (${frac}).`,
               'A replacement is being arranged — we’ll notify you when it’s ready.']
            : [`Proxy <strong>${proxyId}</strong> on order <strong>${a.orderId}</strong> was released by support.`,
               'Contact us if this is unexpected.'],
          `/orders/${a.orderId}`, 'View order') });
      }
    }
    await log(tx, actor.id, 'PROXY.RELEASE', 'PROXY', proxyId, 'Manually released');
    return { ok: true };
  });
  for (const m of outbox) await sendTelegram(m.chatId, m.text);
  for (const e of emailOutbox) await sendEmail(e);
  return result;
}

// Every admin path that would put a proxy WITHOUT an order into the pool
// (Return to pool, Mark healthy, End maintenance) asks this first, with the
// reset switch on: a proxy that left a client and was never reset since
// (released while the switch was off, or before the feature existed) is queued
// for the reset instead and returns to the pool after it. true = queued.
async function queueResetIfNeeded(
  tx: Prisma.TransactionClient,
  proxy: { id: string; password: string; securityResetAt: Date | null; passwordRotatedAt: Date | null; upstreamResetPending: boolean },
  now: Date, fromStatus: 'RELEASED' | 'FAULTY',
): Promise<boolean> {
  if (proxy.upstreamResetPending) return false;
  const last = await tx.assignment.findFirst({ where: { proxyId: proxy.id, releasedAt: { not: null } }, orderBy: { releasedAt: 'desc' }, select: { releasedAt: true } });
  if (!needsResetBeforePool(last?.releasedAt ?? null, proxy.securityResetAt)) return false;
  // The fingerprint means "the password the previous client had". If an
  // admin already changed the password after that rental, there is no such
  // fingerprint to keep (a later manual confirmation must not ask for a
  // second change).
  const changedSince = !!proxy.passwordRotatedAt && proxy.passwordRotatedAt.getTime() > last!.releasedAt!.getTime();
  const r = await tx.proxy.updateMany({
    where: { id: proxy.id, status: fromStatus, upstreamResetPending: false },
    data: { ...releasedProxyData(now, true, true, changedSince ? null : passwordHash(proxy.password, proxy.id))!, health: 'HEALTHY' },
  });
  if (r.count === 0) throw new Error('The proxy changed at the same time — reload and try again');
  return true;
}

// RELEASED → AVAILABLE. Same security-reset markers cancelOrder stamps when it
// returns proxies to pool: the next client must never inherit live credentials.
export async function returnProxyToPool({ proxyId, actor }: { proxyId: string; actor: Actor }) {
  await requireEmptyProviderWhitelist(proxyId, 'released'); // no address of the previous client may stay listed at the provider
  return prisma.$transaction(async tx => {
    const proxy = await tx.proxy.findUnique({ where: { id: proxyId } });
    if (!proxy) throw new Error('Proxy not found');
    if (proxy.status !== 'RELEASED') throw new Error(`Only RELEASED proxies can return to pool (this one is ${proxy.status})`);
    if (proxy.upstreamResetPending) throw new Error(RESET_COPY.refuseReturn);
    const now = new Date();
    const resetOn = await upstreamResetOnInTx(tx);
    if (resetOn && await queueResetIfNeeded(tx, proxy, now, 'RELEASED')) {
      await log(tx, actor.id, 'PROXY.RETURN_TO_POOL', 'PROXY', proxyId, 'Return to pool asked · queued for the credential reset at the provider first · returns to the pool after it');
      return { ok: true, resetQueued: true };
    }
    // Returning to the pool asserts the proxy is serviceable again — reset
    // health too, or an OFFLINE marker left over from a prior faulty flag would
    // leave it AVAILABLE+OFFLINE (invisible to auto-fill, mislabelled faulty).
    const r = await tx.proxy.updateMany({
      where: { id: proxyId, status: 'RELEASED', upstreamResetPending: false },
      // With the reset on, the markers say when the provider really changed
      // the credentials — a return to the pool must not move them.
      data: resetOn
        ? { status: 'AVAILABLE', health: 'HEALTHY', currentOrderId: null }
        : { status: 'AVAILABLE', health: 'HEALTHY', currentOrderId: null, securityResetAt: now, passwordRotatedAt: now, ipRotatedAt: now },
    });
    if (r.count === 0) throw new Error('The proxy changed at the same time — reload and try again');
    await log(tx, actor.id, 'PROXY.RETURN_TO_POOL', 'PROXY', proxyId,
      resetOn ? 'Returned to pool · health reset' : 'Returned to pool · health reset · credentials/IP rotation markers stamped');
    return { ok: true, resetQueued: false };
  });
}

// An admin's manual part in a waiting reset (see manualOptions in
// lib/upstream/reset-rules).
//  kind 'confirm':
//   - not an Xgodo proxy: the admin changed the credentials at its provider
//     and saved them here; their word closes the reset. Refused while the
//     stored password is still the one the previous client had.
//   - an Xgodo proxy the system has not touched yet (step 0): the admin
//     changed the password by hand; the system does the rest (rotation link,
//     IP change that cuts the sessions) and returns the proxy.
//  kind 'override' ("Close without the system", Xgodo proxies): the reset is
//   closed and the proxy STAYS released — its sessions may be open. The admin
//   checks it, then returns it to the pool.
export async function confirmManualUpstreamReset({ proxyId, actor, kind = 'confirm' }: { proxyId: string; actor: Actor; kind?: 'confirm' | 'override' }) {
  // A reset closed by hand skips the system's steps, the whitelist removal
  // included: it is done here, or the close is refused.
  await requireEmptyProviderWhitelist(proxyId, 'reset');
  return prisma.$transaction(async tx => {
    const proxy = await tx.proxy.findUnique({ where: { id: proxyId } });
    if (!proxy) throw new Error('Proxy not found');
    if (!proxy.upstreamResetPending) throw new Error('This proxy has no credential reset waiting');
    const now = new Date();
    if (resetLeased(proxy, now.getTime())) throw new Error(RESET_COPY.running);
    const xgodo = !!xgodoRef(proxy);
    // (step > 0 keeps an Xgodo proxy out of the plain close even after an Edit changed its login or link)
    const hasLink = !!xgodoLinkId(proxy.rotationUrl);
    const opt = manualOptions({ xgodo, canRun: xgodo && xgodoConfigured(), step: proxy.upstreamResetStep, hasLink });
    if (kind === 'confirm' && xgodo && proxy.upstreamResetStep === 0 && !hasLink) throw new Error(RESET_COPY.noLink);
    const mode = kind === 'override' ? (opt.override ? 'override' : null) : opt.close ? 'close' : opt.handover ? 'handover' : null;
    if (!mode) throw new Error(kind === 'override' ? 'This reset is closed with "Confirm manual reset"' : RESET_COPY.waitForSystem);
    // The password is the one thing the portal can check: while the system
    // has not changed it, it must differ from the one the previous client had.
    if (proxy.upstreamResetStep === 0 && proxy.upstreamResetPwHash && passwordHash(proxy.password, proxy.id) === proxy.upstreamResetPwHash) {
      throw new Error(RESET_COPY.samePassword);
    }
    const same = { id: proxyId, upstreamResetPending: true, status: proxy.status, upstreamResetStep: proxy.upstreamResetStep, upstreamResetClaimedAt: proxy.upstreamResetClaimedAt };
    if (mode === 'handover') {
      const r = await tx.proxy.updateMany({
        where: same,
        data: { upstreamResetStep: 1, upstreamResetAttempts: 0, upstreamResetClaimedAt: null, upstreamResetError: null, upstreamResetManual: false, passwordRotatedAt: now },
      });
      if (r.count === 0) throw new Error('The proxy changed at the same time — reload and try again');
      await log(tx, actor.id, 'PROXY.UPSTREAM_RESET_CONFIRMED', 'PROXY', proxyId,
        'Admin confirmed a manual password change · the system continues: new rotation link, then an IP change of the phone (cuts open sessions)');
      return { ok: true, mode, toPool: false };
    }
    const toPool = mode === 'close' && proxy.upstreamResetReturn && proxy.status === 'RELEASED' && proxy.health === 'HEALTHY';
    const r = await tx.proxy.updateMany({ where: same, data: { ...resetDoneData(now, toPool), ...(proxy.upstreamResetStep === 0 ? { passwordRotatedAt: now } : {}) } });
    if (r.count === 0) throw new Error('The proxy changed at the same time — reload and try again');
    await log(tx, actor.id, 'PROXY.UPSTREAM_RESET_CONFIRMED', 'PROXY', proxyId, mode === 'override'
      ? `Credential reset closed by admin WITHOUT the system · the system had done ${proxy.upstreamResetStep} of ${RESET_STEPS.length} steps · open sessions not verified · stays ${proxy.status.toLowerCase()}`
      : `Manual credential reset confirmed by admin${toPool ? ' · returned to pool' : ' · stays ' + proxy.status.toLowerCase()}`);
    return { ok: true, mode, toPool };
  });
}

// FAULTY → healthy. If an order is still attached the proxy goes back to
// serving it (ASSIGNED) and the order's under-provision exception is
// recounted (it clears only when every proxy serves again); otherwise the
// proxy returns to the pool as AVAILABLE.
export async function markProxyHealthy({ proxyId, actor }: { proxyId: string; actor: Actor }) {
  const emailOutbox: { to: string; subject: string; html: string; text?: string }[] = [];
  const result = await prisma.$transaction(async tx => {
    const proxy = await tx.proxy.findUnique({
      where: { id: proxyId },
      include: { assignments: { where: { releasedAt: null }, include: { order: { include: { client: { select: { email: true, emailIncidents: true } } } } } } },
    });
    if (!proxy) throw new Error('Proxy not found');
    if (proxy.status !== 'FAULTY') throw new Error(`Only FAULTY proxies can be marked healthy (this one is ${proxy.status})`);

    const active = proxy.assignments[0];
    // Guarded write: the read above took no lock, so the proxy may have been
    // released, replaced or healed by another admin since. Only a row that is
    // still FAULTY is healed; the write also takes the proxy row lock.
    // No order to go back to = this is a way into the pool: a proxy that was
    // never reset since its last client is queued for the reset instead.
    const queued = !active && await upstreamResetOnInTx(tx) && await queueResetIfNeeded(tx, proxy, new Date(), 'FAULTY');
    if (!queued) {
      const flipped = await tx.proxy.updateMany({
        where: { id: proxyId, status: 'FAULTY' },
        // A proxy whose credential reset still waits is not sellable: it goes
        // to RELEASED, not to the pool (lib/upstream).
        data: { status: active ? 'ASSIGNED' : proxy.upstreamResetPending ? 'RELEASED' : 'AVAILABLE', health: 'HEALTHY', currentOrderId: active ? active.orderId : null },
      });
      if (flipped.count === 0) throw new Error('This proxy just changed — reload to see its current state.');
    }
    let exc: string | null = null;
    let excInfo: string | null = null;
    let orderStatus = '';
    if (active) {
      // Proxy first, order second — the sequence this function always had and
      // the one mark-faulty / release / replace / cancel use. The order lock
      // makes the recount below serial: without it two heals on one order at
      // the same moment each count the other proxy as still faulty (READ
      // COMMITTED) and both write "1/2 — replacement pending" onto an order
      // where everything serves again.
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${active.orderId} FOR UPDATE`;
      // The assignment read above may have been closed meanwhile (order ended
      // or cancelled, proxy replaced): the proxy would be left ASSIGNED to an
      // order it no longer serves. Roll back instead.
      const still = await tx.assignment.count({ where: { id: active.id, releasedAt: null } });
      if (still === 0) throw new Error('This proxy just changed — reload to see its current state.');
      const fresh = await tx.order.findUnique({ where: { id: active.orderId }, select: { status: true, exception: true, excInfo: true } });
      exc = fresh?.exception ?? null; excInfo = fresh?.excInfo ?? null; orderStatus = fresh?.status ?? '';
    }
    if (active) {
      // Recount instead of clearing (audit OPS-02). The exception was set to
      // null here whenever it was REPLACEMENT_PENDING: with a second faulty
      // proxy on the order the chip and the Exceptions row vanished while one
      // proxy was still down, a client's own replacement request was erased
      // with "no replacement needed", and a PAID_NOT_PROVISIONED flag was
      // never cleared. The reconciler counts serving proxies, keeps a client
      // request, and handles both under-provision types.
      const clientRequest = exc === 'REPLACEMENT_PENDING' && (excInfo ?? '').startsWith(CLIENT_REQUEST_PREFIX);
      const st = await refreshProvisionException(tx, active.orderId);
      const notice = st && healNotice({ proxyId, orderId: active.orderId, orderStatus, exception: exc, clientRequest, live: st.live, qty: st.qty });
      if (notice) {
        await notify(tx, active.order.clientId, notice.text, notice.level, `/orders/${active.orderId}`);
        if (active.order.client.emailIncidents) {
          emailOutbox.push({ to: active.order.client.email, ...incidentEmail(
            `Proxy ${proxyId} is healthy again`, [notice.emailLine], `/orders/${active.orderId}`, 'View order') });
        }
      }
    }
    await log(tx, actor.id, 'PROXY.MARK_HEALTHY', 'PROXY', proxyId,
      `Healthy again · ${active ? `back to serving ${active.orderId}` : queued ? 'queued for the credential reset at the provider · returns to the pool after it' : proxy.upstreamResetPending ? 'held as released until the credential reset at the provider' : 'returned to pool'}`);
    return { ok: true, backTo: active ? active.orderId : null, resetQueued: !!queued };
  });
  for (const e of emailOutbox) await sendEmail(e);
  return result;
}

// AVAILABLE/ASSIGNED ↔ MAINTENANCE. Entering maintenance PRESERVES any open
// assignment (the client keeps the proxy on paper; it just stops being
// eligible for new work); leaving restores ASSIGNED/AVAILABLE accordingly.
export async function setProxyMaintenance({ proxyId, on, actor }: { proxyId: string; on: boolean; actor: Actor }) {
  const outbox: { chatId: string | null; text: string }[] = [];
  const emailOutbox: { to: string; subject: string; html: string; text?: string }[] = [];
  const result = await prisma.$transaction(async tx => {
    // Row lock: a release that commits between this read and the write below
    // (sweep, cancel) must not be overwritten by a stale status.
    await tx.$queryRaw`SELECT id FROM proxies WHERE id = ${proxyId} FOR UPDATE`;
    const proxy = await tx.proxy.findUnique({
      where: { id: proxyId },
      include: { assignments: { where: { releasedAt: null }, take: 1, include: { order: { include: { client: { select: { id: true, telegramChatId: true, telegramAll: true, email: true, emailIncidents: true } } } } } } },
    });
    if (!proxy) throw new Error('Proxy not found');
    if (on) {
      if (proxy.status !== 'AVAILABLE' && proxy.status !== 'ASSIGNED') {
        throw new Error(`Only AVAILABLE or ASSIGNED proxies can enter maintenance (this one is ${proxy.status})`);
      }
      await tx.proxy.update({ where: { id: proxyId }, data: { status: 'MAINTENANCE' } });
    } else {
      if (proxy.status !== 'MAINTENANCE') throw new Error('Proxy is not in maintenance');
      const active = proxy.assignments[0];
      // health:'HEALTHY' keeps the AVAILABLE/ASSIGNED ⟹ HEALTHY invariant.
      // Not a new way into the pool: only an AVAILABLE or ASSIGNED proxy can
      // enter maintenance, so it goes back where it was — unless a reset
      // began to wait meanwhile (its order ended during the maintenance).
      await tx.proxy.update({
        where: { id: proxyId },
        // A proxy whose credential reset still waits is not sellable.
        data: { status: active ? 'ASSIGNED' : proxy.upstreamResetPending ? 'RELEASED' : 'AVAILABLE', health: 'HEALTHY', currentOrderId: active ? active.orderId : null },
      });
    }
    // A proxy in maintenance is still on the client's order — tell them, or the
    // portal would keep showing it "Healthy" while service is interrupted. A
    // SUSPENDED order has its access withdrawn (the proxy is hidden from the
    // portal), so notifying about it would only confuse — skip those.
    const active = proxy.assignments[0];
    if (active && active.order.status !== 'SUSPENDED') {
      await notify(tx, active.order.clientId,
        on
          ? `Proxy ${proxyId} on order ${active.orderId} is under maintenance — service may be briefly interrupted`
          : `Proxy ${proxyId} on order ${active.orderId} is back in service after maintenance`,
        on ? 'WARNING' : 'SUCCESS', `/proxies/${proxyId}`);
      outbox.push({ chatId: active.order.client.telegramAll ? active.order.client.telegramChatId : null,
        text: on
          ? `🛠 Proxy ${proxyId} on your order ${active.orderId} is under maintenance — service may be briefly interrupted. We'll notify you when it's back.`
          : `✅ Proxy ${proxyId} on your order ${active.orderId} is back in service after maintenance.` });
      if (active.order.client.emailIncidents) {
        emailOutbox.push({ to: active.order.client.email, ...incidentEmail(
          on ? `Maintenance on proxy ${proxyId}` : `Proxy ${proxyId} back in service`,
          on
            ? [`Proxy <strong>${proxyId}</strong> on order <strong>${active.orderId}</strong> is under maintenance — service may be briefly interrupted.`,
               'We’ll notify you when it’s back.']
            : [`Proxy <strong>${proxyId}</strong> on order <strong>${active.orderId}</strong> is back in service after maintenance.`],
          `/proxies/${proxyId}`, 'View proxy') });
      }
    }
    await log(tx, actor.id, 'PROXY.MAINTENANCE', 'PROXY', proxyId, on ? 'Entered maintenance' : 'Left maintenance');
    return { ok: true };
  });
  for (const m of outbox) await sendTelegram(m.chatId, m.text);
  for (const e of emailOutbox) await sendEmail(e);
  return result;
}

/* ════════════════════════════════════════════════════════════════════════
   PLANS
   ════════════════════════════════════════════════════════════════════════ */

// At most this many plans may be active AND public (i.e. shown as cards) at once.
// Admins can keep unlimited internal/disabled plans; only the publicly-sellable
// set is capped — it maps 1:1 to the (≤3) plan cards on marketing + the portal.
export const MAX_ACTIVE_PUBLIC_PLANS = 3;

// The client sees ONE card per duration (location variants collapse —
// see plan-tiers.collapseLiveByDuration), so the cap counts DISTINCT
// DURATIONS, not plan rows: a same-duration sibling in another location
// joins the existing card and does not consume a slot. `excludePlanId`
// omits the plan being changed so re-saving never trips the cap.
async function assertActivePublicCapAvailable(tx: Tx, excludePlanId: string | null, durationDays: number) {
  const rows = await tx.plan.findMany({
    where: {
      active: true, visibility: 'PUBLIC', deletedAt: null, promo: false,
      ...(excludePlanId ? { id: { not: excludePlanId } } : {}),
    },
    select: { durationDays: true },
  });
  const durations = new Set(rows.map(r => r.durationDays));
  if (!durations.has(durationDays) && durations.size >= MAX_ACTIVE_PUBLIC_PLANS) {
    throw new Error(`Limit reached: only ${MAX_ACTIVE_PUBLIC_PLANS} durations can be active and public at once (one client card per duration). Disable another duration first.`);
  }
}

// One active+public plan per (duration, location): a duplicate would be
// unreachable in checkout — its Location select resolves the plan as
// plans.find(p => p.region === location), first match wins.
async function assertDurationRegionUnique(tx: Tx, durationDays: number, region: string, excludePlanId: string | null) {
  const dup = await tx.plan.findFirst({
    where: {
      active: true, visibility: 'PUBLIC', deletedAt: null, promo: false, durationDays, region,
      ...(excludePlanId ? { id: { not: excludePlanId } } : {}),
    },
    select: { id: true, name: true },
  });
  if (dup) {
    throw new Error(`${dup.id} ("${dup.name}") already sells the ${durationDays}-day plan in ${region} — one active plan per duration + location. Edit that plan, pick another location, or disable it first.`);
  }
}

// At most ONE promo plan is active at a time (owner decision 2026-12-25): the
// active promo plan drives the site banner, and two banners / two trials would
// compete. Counted whatever the visibility — an INTERNAL promo plan cannot be
// bought at all, so there is no reason to keep a second one switched on.
async function assertSinglePromoActive(tx: Tx, excludePlanId: string | null) {
  // Serialise the callers (create / update / enable): without it two admin
  // requests at the same moment both see "no other active promo plan". The
  // lock lasts until commit; the partial unique index plans_one_active_promo_key
  // is the database backstop.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(7426001)`;
  const other = await tx.plan.findFirst({
    where: { active: true, promo: true, deletedAt: null, ...(excludePlanId ? { id: { not: excludePlanId } } : {}) },
    select: { id: true, name: true },
  });
  if (other) {
    throw new Error(`${other.id} ("${other.name}") is already the active promo plan — only one promo plan can be active at a time. Disable it first.`);
  }
}

export async function togglePlanActive({
  planId, actor, active, reason,
}: { planId: string; actor: Actor; active: boolean; reason?: string }) {
  return prisma.$transaction(async tx => {
    const plan = await tx.plan.findUnique({ where: { id: planId } });
    if (!plan) throw new Error('Plan not found');
    if (plan.active === active) return { ok: true, noop: true };
    // Enabling a public plan: a NEW duration consumes one of the 3 card
    // slots; a same-duration sibling must not collide on location.
    if (active && plan.promo) {
      await assertSinglePromoActive(tx, planId);
    } else if (active && plan.visibility === 'PUBLIC') {
      await assertActivePublicCapAvailable(tx, planId, plan.durationDays);
      await assertDurationRegionUnique(tx, plan.durationDays, plan.region, planId);
    }
    await tx.plan.update({ where: { id: planId }, data: { active } });
    await log(tx, actor.id, 'PLAN.UPDATE', 'PLAN', planId, `${active ? 'Enabled' : 'Disabled'}${reason ? ' · ' + reason : ''} — ${active ? 'visible in client catalog' : 'hidden from client catalog'}`);
    return { ok: true };
  });
}

export type PlanInput = {
  name: string;
  description?: string | null;
  visibility: 'PUBLIC' | 'INTERNAL';
  carrier: string;
  region: string;
  pool: string;
  durationDays: number;
  price: number;
  currency: string;
  availableQuota: number;
  protocols?: string | null;
  rotation?: string | null;
  traffic?: string | null;
  active: boolean;
  autoProvision: boolean;
  autoRenewDefault: boolean;
  renewalAllowed: boolean;
  preRenewalReminderHours: number | null; // null = inherit the global Settings default
  renewalDiscountPct: number;
  lowCapacityThresholdPct?: number | null;
  // Promo plan (Trial) — see lib/promo.ts. `promo` is fixed at creation.
  promo?: boolean;
  termHours?: number | null;
  promoHeadline?: string | null;
};

// Mass-assignment guard (security audit 2026-08-29): the ONLY Plan columns
// updatePlan may write — iterate this, not Object.keys(input), so arbitrary JSON
// can't reach id / createdAt / deletedAt or any other column. `satisfies` keeps
// it in sync with PlanInput.
const UPDATE_PLAN_FIELDS = [
  'name', 'description', 'visibility', 'carrier', 'region', 'pool',
  'durationDays', 'price', 'currency', 'availableQuota',
  'protocols', 'rotation', 'traffic', 'active', 'autoProvision',
  'autoRenewDefault', 'renewalAllowed', 'preRenewalReminderHours',
  'renewalDiscountPct', 'lowCapacityThresholdPct',
  // NOT `promo`: it is fixed at creation (updatePlan refuses a change).
  'termHours', 'promoHeadline',
] as const satisfies readonly (keyof PlanInput)[];

async function nextPlanId(tx: Tx, carrier: string, term: string) {
  // Try human-readable form first: PLAN-VRZN-30D (promo: PLAN-VRZN-TRIAL-1H)
  const carrierAbbr = carrier.replace(/[^A-Za-z]/g, '').slice(0, 4).toUpperCase();
  const base = `PLAN-${carrierAbbr}-${term}`;
  const exists = await tx.plan.findUnique({ where: { id: base } });
  if (!exists) return base;
  // Fallback to numeric suffix
  let n = 2;
  while (await tx.plan.findUnique({ where: { id: `${base}-${n}` } })) n++;
  return `${base}-${n}`;
}

export async function createPlan({ input: rawInput, actor }: { input: PlanInput; actor: Actor }) {
  return prisma.$transaction(async tx => {
    // Promo plan: validate its own fields, then force the columns a trial
    // does not choose (no renewal, no auto-renew, sold in hours not days).
    const promo = rawInput.promo === true;
    const promoErr = promoInputError({ promo, termHours: rawInput.termHours, promoHeadline: rawInput.promoHeadline, price: rawInput.price });
    if (promoErr) throw new Error(promoErr);
    const input: PlanInput = promo
      ? { ...rawInput, ...PROMO_FORCED_FIELDS }
      : { ...rawInput, termHours: null, promoHeadline: null };
    if (!input.name?.trim()) throw new Error('Plan name is required');
    if (input.price < 0 || input.price > 99999) throw new Error('Price must be between 0 and 99999');
    if (input.availableQuota < 0 || input.availableQuota > 9999) throw new Error('Quota must be between 0 and 9999');
    if (!promo && !(Number.isInteger(input.durationDays) && input.durationDays > 0)) throw new Error('Duration must be > 0');
    if (input.preRenewalReminderHours != null && (!Number.isInteger(input.preRenewalReminderHours) || input.preRenewalReminderHours < 0 || input.preRenewalReminderHours > 720)) {
      throw new Error('Pre-renewal reminder must be an integer 0..720 hours, or blank to inherit the global default');
    }
    if (input.active && promo) {
      await assertSinglePromoActive(tx, null);
    } else if (input.active && input.visibility === 'PUBLIC') {
      await assertActivePublicCapAvailable(tx, null, input.durationDays);
      await assertDurationRegionUnique(tx, input.durationDays, input.region, null);
    }

    const id = await nextPlanId(tx, input.carrier, promo ? `TRIAL-${input.termHours}H` : `${input.durationDays}D`);
    const sku = id.replace('PLAN-', 'SKU-');

    const plan = await tx.plan.create({
      data: {
        id,
        name: input.name.trim(),
        internalSku: sku,
        description: input.description?.trim() || null,
        visibility: input.visibility,
        carrier: input.carrier,
        region: input.region,
        pool: input.pool,
        durationDays: input.durationDays,
        price: input.price,
        currency: input.currency || 'USD',
        protocols: input.protocols?.trim() || null,
        rotation: input.rotation?.trim() || null,
        traffic: input.traffic?.trim() || null,
        availableQuota: input.availableQuota,
        active: input.active,
        autoProvision: input.autoProvision,
        autoRenewDefault: input.autoRenewDefault,
        renewalAllowed: input.renewalAllowed,
        preRenewalReminderHours: input.preRenewalReminderHours,
        renewalDiscountPct: input.renewalDiscountPct,
        lowCapacityThresholdPct: input.lowCapacityThresholdPct ?? null,
        promo,
        termHours: promo ? input.termHours ?? null : null,
        promoHeadline: promo ? input.promoHeadline?.trim() || null : null,
      },
    });

    await log(tx, actor.id, 'PLAN.CREATE', 'PLAN', plan.id,
      `Created ${plan.name}${plan.promo ? ' · PROMO' : ''} · ${plan.carrier} · ${plan.region} · ${termShort(plan)} · ${money(Number(plan.price))} · quota=${plan.availableQuota}${plan.active ? ' · published to client portal' : ' · disabled'}`);

    return { ok: true, planId: plan.id };
  });
}

export async function updatePlan({ planId, input: rawInput, actor }: { planId: string; input: Partial<PlanInput>; actor: Actor }) {
  return prisma.$transaction(async tx => {
    const before = await tx.plan.findUnique({ where: { id: planId } });
    if (!before) throw new Error('Plan not found');

    // `promo` is fixed at creation: orders read the rule from their plan, so
    // flipping it would change the terms of orders that already exist (a
    // 30-day order losing its grace and its renewal, or a trial gaining them).
    if (rawInput.promo !== undefined && rawInput.promo !== before.promo) {
      throw new Error('A plan cannot be switched to or from promo — create a new plan instead');
    }
    let input: Partial<PlanInput>;
    if (before.promo) {
      input = { ...rawInput, ...PROMO_FORCED_FIELDS };
      if (typeof input.promoHeadline === 'string') input.promoHeadline = input.promoHeadline.trim() || null;
      const promoErr = promoInputError({
        promo: true,
        termHours: input.termHours === undefined ? before.termHours : input.termHours,
        promoHeadline: input.promoHeadline === undefined ? before.promoHeadline : input.promoHeadline,
        price: input.price === undefined ? Number(before.price) : input.price,
      });
      if (promoErr) throw new Error(promoErr);
    } else {
      // A normal plan has no promo fields, and its term stays in whole days.
      input = { ...rawInput, termHours: undefined, promoHeadline: undefined };
      if (input.durationDays !== undefined && !(Number.isInteger(input.durationDays) && input.durationDays > 0)) {
        throw new Error('Duration must be > 0');
      }
    }

    const data: any = {};
    const diffs: string[] = [];
    for (const k of UPDATE_PLAN_FIELDS) {
      const v = (input as any)[k];
      if (v === undefined) continue;
      const old = (before as any)[k];
      const oldNum = old != null && typeof old === 'object' && 'toNumber' in old ? old.toNumber() : old;
      if (oldNum !== v) {
        data[k] = v;
        if (k === 'description' || k === 'protocols' || k === 'rotation' || k === 'traffic') continue; // skip long text in diff line
        diffs.push(`${k}: ${oldNum} → ${v}`);
      }
    }
    if (Object.keys(data).length === 0) return { ok: true, noop: true };

    // Guard the card invariants whenever the RESULTING plan is active+public
    // and this edit changes its membership, duration or location: cap =
    // 3 distinct durations; (duration, location) unique within the set.
    const willActive = data.active ?? before.active;
    const willVisibility = data.visibility ?? before.visibility;
    const willDuration = data.durationDays ?? before.durationDays;
    const willRegion = data.region ?? before.region;
    const wasActivePublic = before.active && before.visibility === 'PUBLIC';
    if (before.promo) {
      if (willActive && !before.active) await assertSinglePromoActive(tx, planId);
    } else if (willActive && willVisibility === 'PUBLIC'
        && (!wasActivePublic || data.durationDays !== undefined || data.region !== undefined)) {
      await assertActivePublicCapAvailable(tx, planId, willDuration);
      await assertDurationRegionUnique(tx, willDuration, willRegion, planId);
    }

    await tx.plan.update({ where: { id: planId }, data });
    await log(tx, actor.id, 'PLAN.UPDATE', 'PLAN', planId, diffs.join(' · ') || 'updated');
    return { ok: true };
  });
}

export async function deletePlan({ planId, actor }: { planId: string; actor: Actor }) {
  return prisma.$transaction(async tx => {
    const plan = await tx.plan.findUnique({ where: { id: planId }, include: { orders: { where: { status: { in: ['ACTIVE', 'PROVISIONING', 'NEW', 'PENDING_RENEWAL'] } }, take: 1 } } });
    if (!plan) throw new Error('Plan not found');
    if (plan.orders.length > 0) throw new Error('Cannot delete a plan with active orders — disable it instead');
    await tx.plan.update({ where: { id: planId }, data: { deletedAt: new Date(), active: false } });
    await log(tx, actor.id, 'PLAN.DELETE', 'PLAN', planId, `Deleted ${plan.name} — removed from client catalog`);
    return { ok: true };
  });
}

/* ════════════════════════════════════════════════════════════════════════
   CLIENTS / BALANCE
   ════════════════════════════════════════════════════════════════════════ */

export async function adjustBalance({
  userId, actor, delta, reason, note,
}: { userId: string; actor: Actor; delta: number; reason: string; note?: string }) {
  // Normalize the admin-typed amount ONCE — helper and ledger row must see
  // the identical 2dp value or SUM(ledger) drifts from balance (review find).
  delta = delta >= 0 ? roundCents(delta) : -roundCents(-delta);
  const res = await prisma.$transaction(async tx => {
    // Clients only (audit ACC-01): a balance and ledger rows on an admin
    // account mean nothing and nothing in the panel could show or undo them.
    const u = await tx.user.findUnique({ where: { id: userId }, select: { id: true, role: true } });
    if (!u || u.role !== 'CLIENT') throw new Error('Client not found');
    // Atomic (P1-1): the negative-result guard rides the debit UPDATE itself.
    let newBalance: number;
    if (delta >= 0) {
      newBalance = await creditBalance(tx, userId, delta);
    } else {
      try { newBalance = await debitBalance(tx, userId, -delta); }
      catch (e) {
        if (e instanceof InsufficientBalance) throw new Error('Adjustment would create negative balance');
        throw e;
      }
    }
    await tx.balanceLedgerEntry.create({
      data: {
        userId, op: 'MANUAL_ADJUST', amount: delta, balanceAfter: newBalance,
        note: note ? `${reason} — ${note}` : reason,
      },
    });

    await notify(tx, userId,
      delta >= 0
        ? `Balance credit: +${money(delta)} · ${reason}`
        : `Balance debit: -${money(Math.abs(delta))} · ${reason}`,
      delta >= 0 ? 'SUCCESS' : 'WARNING', '/billing',
    );
    await log(tx, actor.id, 'CLIENT.BALANCE_ADJUST', 'CLIENT', userId,
      `${delta >= 0 ? '+' : '-'}${money(Math.abs(delta))} · ${reason}${note ? ' · ' + note : ''} → balance=${money(newBalance)}`);
    return { ok: true, newBalance };
  });
  // A positive adjustment is a top-up — a grace-window order whose auto-renew
  // failed for lack of funds may now be renewable; retry immediately.
  if (delta > 0) await retryAutoRenewAfterTopUp(userId);
  return res;
}

export async function blockClient({
  userId, actor, reason, suspendActiveOrders,
}: { userId: string; actor: Actor; reason: string; suspendActiveOrders: boolean }) {
  return prisma.$transaction(async tx => {
    // Clients only (audit ACC-01). This action took any user id, so any admin
    // role could block another admin — or themselves — by calling it with an
    // ADM- id: a blocked account is signed out at once, cannot sign in and
    // cannot reset its password, and no page offers Unblock for an admin.
    // Deactivating an admin is a different action with its own rules (Super
    // Admin only, never yourself, never the last one) and does not exist yet.
    const u = await tx.user.findUnique({ where: { id: userId } });
    if (!u || u.role !== 'CLIENT') throw new Error('Client not found');
    await tx.user.update({
      where: { id: userId },
      data: { status: 'BLOCKED', blockedAt: new Date(), blockedReason: reason },
    });

    let suspended = 0;
    if (suspendActiveOrders) {
      const active = await tx.order.findMany({ where: { clientId: userId, status: 'ACTIVE' } });
      for (const o of active) {
        // Status-guarded (review find, same lost-update class as suspend /
        // resume): an order ended or cancelled between the findMany snapshot
        // and here must not be re-labelled SUSPENDED with its proxies gone.
        const flip = await tx.order.updateMany({
          where: { id: o.id, status: 'ACTIVE' },
          // renewalBucket: null — same bucket hygiene as suspendOrder/
          // cancelOrder (review find: this third SUSPENDED writer kept
          // minting stale-bucket rows, and a later resume would re-classify
          // from the stale sticky instead of a clean slate).
          data: { status: 'SUSPENDED', autoRenewBeforeSuspend: o.autoRenew, autoRenew: false, renewalBucket: null },
        });
        if (flip.count === 0) continue;
        suspended++;
      }
    }
    await log(tx, actor.id, 'CLIENT.BLOCK', 'CLIENT', userId,
      `Blocked · ${reason}${suspended ? ` · ${suspended} active orders suspended` : ''}`);
    return { ok: true, suspended };
  });
}

export async function unblockClient({ userId, actor }: { userId: string; actor: Actor }) {
  return prisma.$transaction(async tx => {
    // Clients only, same rule as blockClient (audit ACC-01).
    const u = await tx.user.findUnique({ where: { id: userId }, select: { role: true } });
    if (!u || u.role !== 'CLIENT') throw new Error('Client not found');
    await tx.user.update({ where: { id: userId }, data: { status: 'ACTIVE', blockedAt: null, blockedReason: null } });
    await log(tx, actor.id, 'CLIENT.UPDATE', 'CLIENT', userId, 'Unblocked');
    return { ok: true };
  });
}

export type NewClientInput = {
  name: string;
  email: string;
  password?: string;
  telegram?: string | null;
  country?: string | null;
  tier?: 'STANDARD' | 'PRO' | 'VIP';
  risk?: 'NONE' | 'REVIEW' | 'FLAG';
  riskNote?: string | null;
  acquisition?: string | null;
};

const nextUserIdInTx = (tx: Tx) => nextUserId(tx);

export async function createClient({ input, actor }: { input: NewClientInput; actor: Actor }) {
  return prisma.$transaction(async tx => {
    if (!input.name?.trim()) throw new Error('Name required');
    if (!input.email?.trim()) throw new Error('Email required');
    const email = input.email.trim().toLowerCase();
    const dup = await tx.user.findUnique({ where: { email } });
    if (dup) throw new Error('Email already in use');
    const id = await nextUserIdInTx(tx);
    // Generated temp passwords satisfy the account policy (8+/upper/digit) by
    // construction with crypto entropy; admin-typed ones go through the same
    // shared rule. The assert holds for BOTH branches.
    const password = input.password?.trim() || generateTempPassword();
    const policyErr = passwordPolicyError(password);
    if (policyErr) throw new Error(policyErr);
    const passwordHash = await bcrypt.hash(password, 10);
    await tx.user.create({
      data: {
        id,
        name: input.name.trim(),
        email,
        passwordHash,
        // Admin-created accounts skip email verification: the admin vouches,
        // and credentials are handed over out-of-band anyway.
        emailVerifiedAt: new Date(),
        role: 'CLIENT',
        tier: input.tier ?? 'STANDARD',
        risk: input.risk ?? 'NONE',
        riskNote: input.riskNote?.trim() || null,
        telegram: input.telegram?.trim() || null,
        country: input.country?.trim() || null,
        acquisition: input.acquisition?.trim() || null,
      },
    });
    // Seed locked balance method
    await tx.paymentMethod.create({
      data: { id: `pm_balance_${id.toLowerCase()}`, userId: id, kind: 'BALANCE', brand: 'Account balance', locked: true },
    });
    await log(tx, actor.id, 'CLIENT.CREATE', 'CLIENT', id,
      `Created ${input.name.trim()} · ${email}${input.tier && input.tier !== 'STANDARD' ? ' · ' + input.tier : ''}${input.risk && input.risk !== 'NONE' ? ' · risk=' + input.risk : ''}`);
    return { ok: true, clientId: id, generatedPassword: input.password ? undefined : password };
  });
}

export type UpdateClientInput = {
  name?: string;
  telegram?: string | null;
  country?: string | null;
  tier?: 'STANDARD' | 'PRO' | 'VIP';
  risk?: 'NONE' | 'REVIEW' | 'FLAG';
  riskNote?: string | null;
  preferredCarrier?: string | null;
  preferredRegion?: string | null;
  emailRenewal?: boolean;
  emailIncidents?: boolean;
  emailMarketing?: boolean;
  telegramAll?: boolean;
  preRenewalReminderHours?: number | null; // null = inherit plan → global (reminder cascade)
  graceHoursOverride?: number | null; // null = tier default (lib/grace.ts)
};

// Mass-assignment guard (security audit 2026-08-29, High): the ONLY User columns
// updateClient may write. UpdateClientInput is a compile-time type and is erased
// at runtime, so iterating Object.keys(input) let a directly-invoked server
// action set passwordHash / balance / role / email / emailVerifiedAt /
// clientDiscountPct from arbitrary JSON. Money and security columns are changed
// ONLY through their own audited actions (adjustBalance → BalanceLedgerEntry, the
// password reset/change path, setClientDiscount with its 1..99 validation).
// Never add such a column here. `satisfies` keeps this in sync with the type.
const UPDATE_CLIENT_FIELDS = [
  'name', 'telegram', 'country', 'tier', 'risk', 'riskNote',
  'preferredCarrier', 'preferredRegion',
  'emailRenewal', 'emailIncidents', 'emailMarketing', 'telegramAll',
  'preRenewalReminderHours', 'graceHoursOverride',
] as const satisfies readonly (keyof UpdateClientInput)[];

export async function updateClient({
  userId, input, actor,
}: { userId: string; input: UpdateClientInput; actor: Actor }) {
  return prisma.$transaction(async tx => {
    const before = await tx.user.findUnique({ where: { id: userId } });
    if (!before || before.role !== 'CLIENT') throw new Error('Client not found');
    const data: any = {};
    const diffs: string[] = [];
    for (const k of UPDATE_CLIENT_FIELDS) {
      const v = (input as any)[k];
      if (v === undefined) continue;
      const old = (before as any)[k];
      if (old !== v) {
        data[k] = v;
        if (k === 'riskNote') continue; // long text — skip diff
        diffs.push(`${k}: ${old ?? '∅'} → ${v ?? '∅'}`);
      }
    }
    if (Object.keys(data).length === 0) return { ok: true, noop: true };
    await tx.user.update({ where: { id: userId }, data });
    const action = input.risk !== undefined && input.risk !== before.risk ? 'CLIENT.RISK_UPDATE' : 'CLIENT.UPDATE';
    await log(tx, actor.id, action, 'CLIENT', userId, diffs.join(' · ') || 'updated');
    return { ok: true };
  });
}

export type NewOrderInput = {
  clientId: string;
  planId: string;
  qty: number;
  discountPct?: number;
  // Flat $ off the total — the alternative to discountPct (at most one set).
  discountUsd?: number;
  paymentMethod: 'stripe' | 'invoice' | 'crypto' | 'comp';
  autoAssign?: boolean;
  autoRenew?: boolean;
  // Optional custom expiry (ISO datetime), any method. Born-ACTIVE orders
  // consume it immediately; otherwise it persists in customExpiresAt and is
  // applied at first activation. Bounds: strictly after now, strictly before
  // now + plan.durationDays.
  expiresAt?: string | null;
};

// ORD-/PAY- are random by product rule (2026-07-06) — uniqueness-checked
// against the base table, PK is the hard guard. INV- stays sequential via
// its sequence.
const nextOrderIdInTx = (_tx: Tx) => nextOrderId();
const nextPaymentIdInTx = (_tx: Tx) => nextPaymentId();
const nextInvoiceIdInTx = (tx: Tx) => nextInvoiceId(tx);

export async function createOrderByAdmin({ input, actor }: { input: NewOrderInput; actor: Actor }) {
  // Built inside the tx, sent after commit (no HTTP inside $transaction).
  let adminAlert: string | null = null;
  const result = await prisma.$transaction(async tx => {
    const client = await tx.user.findUnique({ where: { id: input.clientId } });
    if (!client || client.role !== 'CLIENT') throw new Error('Client not found');
    if (client.status === 'BLOCKED') throw new Error('Client is blocked');

    const plan = await tx.plan.findUnique({ where: { id: input.planId } });
    if (!plan || !plan.active || plan.deletedAt) throw new Error('Plan unavailable');
    // A promo plan is one-per-account and is sold through the client checkout
    // only — an admin-created order would bypass that limit.
    if (isPromoPlan(plan)) throw new Error('A promo plan is sold through the client checkout only — pick a regular plan');

    // Input bounds, custom-expiry rule, and money math live in
    // new-order-policy.ts (pure, standalone-tested).
    const discount = input.discountPct ?? 0;
    const discountUsd = input.discountUsd ?? 0;
    assertNewOrderBounds(input.qty, discount, discountUsd, Number(plan.price));

    const isInstant = isInstantMethod(input.paymentMethod);
    const now = new Date();

    // Owner decision 2026-08-22: admin-created orders are Crypto (off-site
    // transfer confirmed via Mark paid) or Comp only — Stripe (mock) and bank
    // transfer removed from the product. The action is callable directly, so
    // refuse here too, not just in the modal.
    if (input.paymentMethod === 'stripe' || input.paymentMethod === 'invoice') {
      throw new Error('Admin-created orders can only be Crypto (confirm via Mark paid) or Comp');
    }

    const customExpires = resolveCustomExpiry(input.expiresAt, input.paymentMethod, plan.durationDays, now);

    // Serialize concurrent creates on this plan — the quota check below is
    // read-then-write, so without a lock two simultaneous orders both read the
    // same allocation and oversell (same recipe as reprovisionRenewedOrder /
    // assignProxyManually, which lock the order row for the same reason).
    await tx.$queryRaw`SELECT id FROM plans WHERE id = ${plan.id} FOR UPDATE`;

    // Capacity check
    const alloc = await tx.order.aggregate({
      _sum: { qty: true },
      where: { planId: plan.id, status: { in: ['ACTIVE', 'PROVISIONING', 'SUSPENDED', 'NEW', 'PENDING_RENEWAL'] } },
    });
    if (plan.availableQuota - (alloc._sum.qty ?? 0) < input.qty) throw new Error('Plan capacity insufficient');

    const isComp = input.paymentMethod === 'comp';
    const { unitPrice, total, fees, net } = newOrderMoney(Number(plan.price), discount, discountUsd, input.qty, input.paymentMethod);
    // Only Comp may be $0. A 100% discount on a paid method would otherwise mint
    // a $0 "paid" order (Stripe invoice / eternal $0 AWAITING) that bypasses the
    // Comp semantics and the Provider=Comp filter — the modal blocks it, mirror
    // that on the server (the action is callable directly past the UI).
    if (!isComp && total <= 0) {
      throw new Error('Total must be greater than $0 — use the Comp method for a free order');
    }
    const willActivate = isInstant && plan.autoProvision;
    // Snapshot the admin's auto-assign choice onto the order. autoAssign OFF on
    // an auto-provision plan means "hold for manual assignment" — persist that
    // as autoProvision:false so the sweep's backfill (which keys on
    // order.autoProvision) doesn't grab arbitrary proxies on the next tick and
    // override the choice. autoAssign ON (default) leaves the plan snapshot.
    // Instant methods only: the modal greys the toggle out for invoice/crypto,
    // so an OFF arriving with them is stale UI state — honoring it would
    // silently hold provisioning at payment confirmation (review find).
    const orderAutoProvision = plan.autoProvision && (isInstant ? (input.autoAssign ?? true) : true);
    // (Term is computed as `finalExpires` below — the order create uses that;
    // no pay-time expiry here.)

    const orderId = await nextOrderIdInTx(tx);
    const payId = await nextPaymentIdInTx(tx);

    // Pre-assign attempt — try to grab proxies before we commit the order's final status
    const candidatesToAssign: { id: string }[] = [];
    if (willActivate && (input.autoAssign ?? true)) {
      const c1 = await tx.proxy.findMany({
        where: { carrier: plan.carrier, region: plan.region, pool: plan.pool, status: 'AVAILABLE', health: 'HEALTHY' },
        take: input.qty,
      });
      candidatesToAssign.push(...c1);
      if (c1.length < input.qty) {
        const c2 = await tx.proxy.findMany({
          where: { carrier: plan.carrier, region: plan.region, status: 'AVAILABLE', health: 'HEALTHY', id: { notIn: c1.map(c => c.id) } },
          take: input.qty - c1.length,
        });
        candidatesToAssign.push(...c2);
      }
    }
    const fullyAssigned = candidatesToAssign.length >= input.qty;
    // (comp is isInstant, and candidates are only picked under willActivate,
    // so the old separate comp clauses were redundant — same matrix.)
    const finalStatus =
      willActivate && fullyAssigned ? 'ACTIVE' as const
      : isInstant ? 'PROVISIONING' as const
      : 'NEW' as const;
    const finalActivated = finalStatus === 'ACTIVE' ? now : null;
    // Custom expiry (owner decision 2026-08-21, replaces the born-ACTIVE-only
    // rule): an order born ACTIVE consumes the date immediately; otherwise the
    // date is persisted in customExpiresAt — a SEPARATE column, so expiresAt
    // stays null until activation (invariant: the sweep only expires ACTIVE
    // orders; a ticking expiresAt on a PROVISIONING row would be a zombie
    // term). Each activation path applies-and-clears it via applyCustomExpiry.
    const finalExpires =
      finalStatus === 'ACTIVE' ? (customExpires ?? new Date(now.getTime() + planTermMs(plan)))
      : null;
    const pendingCustomExpires = finalStatus === 'ACTIVE' ? null : customExpires;
    // Exception only when auto-assign was actually attempted and came up short
    // — a comp order on a manual-provisioning plan never queries the pool, so
    // stamping it "Pool exhausted" was a false alarm (audit find).
    const finalException =
      willActivate && (input.autoAssign ?? true) && !fullyAssigned
        ? 'PAID_NOT_PROVISIONED' as const : null;
    const finalExcInfo = finalException ? `Pool exhausted — only ${candidatesToAssign.length}/${input.qty} provisioned` : null;

    await tx.order.create({
      data: {
        id: orderId,
        clientId: input.clientId,
        planId: plan.id,
        qty: input.qty,
        unitPrice,
        amount: total,
        // Recorded for every method incl. Comp (owner 2026-08-22): a recreated
        // paid order keeps its real terms on record; comp money stays $0.
        discountPct: discount,
        discountAmount: discountUsd > 0 ? discountUsd : null,
        region: plan.region,
        customExpiresAt: pendingCustomExpires,
        paymentStatus: input.paymentMethod === 'comp' ? 'FREE' : (isInstant ? 'PAID' : (input.paymentMethod === 'crypto' ? 'AWAITING' : 'PENDING')),
        status: finalStatus,
        autoRenew: input.autoRenew ?? plan.autoRenewDefault,
        autoProvision: orderAutoProvision,
        source: 'admin',
        activatedAt: finalActivated,
        expiresAt: finalExpires,
        credentialsSentAt: finalActivated,
        credentialsChannel: null,
        exception: finalException,
        excInfo: finalExcInfo,
      },
    });

    await tx.payment.create({
      data: {
        id: payId,
        orderId,
        clientId: input.clientId,
        // Admin crypto = off-site transfer confirmed by Mark paid: no processor
        // intent (no externalRef/address), so neither the legacy CoinPayments
        // label nor NOWPayments is true — and np-reconcile must not see it.
        provider: input.paymentMethod === 'crypto' ? 'Crypto' : 'Comp',
        method: input.paymentMethod === 'crypto' ? 'Manual transfer' : 'Comp',
        gross: total,
        fees,
        net,
        status: input.paymentMethod === 'comp' ? 'FREE' : (isInstant ? 'CONFIRMED' : 'AWAITING'),
        confirmedAt: isInstant ? now : null,
      },
    });

    if (isInstant || input.paymentMethod === 'comp') {
      const invId = await nextInvoiceIdInTx(tx);
      await tx.invoice.create({
        data: { id: invId, paymentId: payId, orderId, clientId: input.clientId, amount: total },
      });
    }

    // Persist the actual assignments
    if (candidatesToAssign.length > 0) {
      const ids = await newAssignmentIds(tx, candidatesToAssign.length);
      for (let i = 0; i < candidatesToAssign.length; i++) {
        await tx.assignment.create({
          data: { id: ids[i], orderId, proxyId: candidatesToAssign[i].id, actorId: actor.id, assignedAt: now },
        });
        await tx.proxy.update({ where: { id: candidatesToAssign[i].id }, data: { status: 'ASSIGNED', currentOrderId: orderId } });
      }
    }

    await notify(tx, input.clientId,
      finalStatus === 'ACTIVE'
        ? `Order ${orderId} activated — ${input.qty} ${input.qty === 1 ? 'proxy' : 'proxies'} ready`
        : isInstant
          ? `Order ${orderId} confirmed — your proxies are being prepared`
          : `Order ${orderId} created — awaiting payment`,
      finalStatus === 'ACTIVE' ? 'SUCCESS' : 'INFO',
      `/orders/${orderId}`,
    );
    await log(tx, actor.id, 'ORDER.CREATE', 'ORDER', orderId,
      `Admin-created · ${client.name} (${client.id}) · ${plan.name} · qty ${input.qty} · ${input.paymentMethod} · ${money(total)} · status=${finalStatus}${finalException ? ' · ' + finalException : ''}`);

    // Alert only when the order is born paid (comp/stripe). Crypto/invoice
    // orders alert later, when the payment actually confirms.
    if (isInstant) {
      adminAlert = adminNewOrderAlert({
        orderId,
        clientName: client.name ?? client.id,
        clientId: client.id,
        planName: plan.name,
        qty: input.qty,
        amount: money(total),
        method: input.paymentMethod === 'comp' ? 'Comp' : 'Card',
        status: finalStatus,
        assigned: candidatesToAssign.length,
        adminUrl: appUrl(`/admin/orders/${orderId}`),
        via: `admin · ${actor.name ?? actor.id}`,
      });
    }

    return { ok: true, orderId };
  });
  if (adminAlert) await sendAdminTelegram(adminAlert, 'newOrder');
  return result;
}

export type RegisterProxyInput = {
  modem: string;
  imei?: string | null;
  carrier: string;
  region: string;
  pool: string;
  city?: string | null;
  ip: string;
  port: number;
  username: string;
  password: string;
  rotationUrl?: string | null;
};

// Batch registration (register-proxy page: manual rows or file import).
// All-or-nothing: any invalid item aborts the whole batch with the item
// number in the message, so a half-imported file can't happen.
export async function registerProxies({ inputs, actor }: { inputs: RegisterProxyInput[]; actor: Actor }) {
  if (inputs.length === 0) throw new Error('No proxies to register');
  if (inputs.length > 200) throw new Error('Too many proxies in one batch (max 200)');
  return prisma.$transaction(async tx => {
    // Carrier/region/pool are denormalized strings — resolve each against the
    // catalog case-insensitively so imported files can't mint values the
    // pool-first assignment matcher would never find.
    const catalogItems = await tx.catalogItem.findMany({ where: { kind: { in: ['CARRIER', 'REGION', 'POOL'] } } });
    const lookup = (kind: string) => new Map(catalogItems.filter(c => c.kind === kind).map(c => [c.value.toLowerCase(), c.value]));
    const carriers = lookup('CARRIER'), regions = lookup('REGION'), pools = lookup('POOL');

    // Allocate the whole batch's ids up front (owner rule): first random, rest
    // sequential from it — so a registration reads PXY-48213, PXY-48214, ….
    const batchIds = await nextProxyIdBatch(tx, inputs.length);

    const seenEndpoints = new Set<string>();
    const proxyIds: string[] = [];
    for (let i = 0; i < inputs.length; i++) {
      const input = inputs[i];
      const at = `Proxy #${i + 1}`;
      if (!input.modem.trim() || !input.ip.trim() || !input.username.trim() || !input.password.trim()) {
        throw new Error(`${at}: all proxy fields required`);
      }
      if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) throw new Error(`${at}: port out of range`);
      // Credentials render and re-import as host:port:login:password — colons
      // inside the tokens would make that string unparseable.
      if (input.username.includes(':') || input.password.includes(':')) throw new Error(`${at}: username and password must not contain ':'`);
      const rotationUrl = input.rotationUrl?.trim() || null;
      if (rotationUrl && !/^https?:\/\//i.test(rotationUrl)) throw new Error(`${at}: rotation URL must start with http:// or https://`);
      if (rotationUrl && rotationUrl.length > 512) throw new Error(`${at}: rotation URL too long (max 512 characters)`);
      const carrier = carriers.get(input.carrier.trim().toLowerCase());
      if (!carrier) throw new Error(`${at}: unknown carrier «${input.carrier.trim()}»`);
      const region = regions.get(input.region.trim().toLowerCase());
      if (!region) throw new Error(`${at}: unknown region «${input.region.trim()}»`);
      const pool = pools.get(input.pool.trim().toLowerCase());
      if (!pool) throw new Error(`${at}: unknown pool «${input.pool.trim()}»`);

      // Dedup key is ip:port:login — the same host:port legitimately serves
      // several proxies distinguished by credentials (gateway setups).
      const endpoint = `${input.ip.trim()}:${input.port}:${input.username.trim()}`;
      if (seenEndpoints.has(endpoint)) throw new Error(`${at}: duplicate ${endpoint} in this batch`);
      seenEndpoints.add(endpoint);
      const existing = await tx.proxy.findFirst({
        where: { ip: input.ip.trim(), port: input.port, username: input.username.trim() },
        select: { id: true },
      });
      if (existing) throw new Error(`${at}: ${endpoint} is already registered as ${existing.id}`);
      // The same provider line under another host or port, while its
      // credential reset still waits, would put the previous client's
      // password on sale as a "new" proxy.
      // Only for an Xgodo login: there the login IS the line. Other providers
      // may share one login across lines.
      const waiting = xgodoRef({ username: input.username.trim(), rotationUrl: null })
        ? await tx.proxy.findFirst({ where: { username: input.username.trim(), upstreamResetPending: true }, select: { id: true } }) : null;
      if (waiting) throw new Error(`${at}: login ${input.username.trim()} is already registered as ${waiting.id}, which ${RESET_COPY.resetOpen}`);

      const id = batchIds[i];
      await tx.proxy.create({
        data: {
          id,
          modem: input.modem.trim(),
          imei: input.imei?.trim() || null,
          carrier,
          region,
          pool,
          city: input.city?.trim() || null,
          ip: input.ip.trim(),
          port: input.port,
          username: input.username.trim(),
          password: input.password.trim(),
          rotateToken: Math.random().toString(36).slice(2, 18),
          rotationUrl,
          status: 'AVAILABLE',
          health: 'HEALTHY',
        },
      });
      await log(tx, actor.id, 'PROXY.REGISTER', 'PROXY', id,
        `Registered ${id} · ${carrier} · ${region} · ${pool} · ${input.modem.trim()}`);
      proxyIds.push(id);
    }
    return { ok: true, proxyIds };
  }, { timeout: 30000 });
}

/**
 * Admin edits a registered proxy's password and/or rotation URL — the portal
 * mirror of a credential change made upstream on the modem farm. The client
 * keeps the same host:port:login; only the edited fields change, so an
 * actively-served client is bell-notified to re-copy from the portal.
 */
export async function updateProxyCredentials({ proxyId, password, rotationUrl, loaded, actor }: {
  proxyId: string; password: string; rotationUrl: string | null; actor: Actor;
  // The values the form was opened with. The credential reset also writes
  // these two fields; a form that was opened before it must not put the old
  // values back.
  loaded?: { password: string; rotationUrl: string | null };
}) {
  const pw = password.trim();
  const url = rotationUrl?.trim() || null;
  if (!pw) throw new Error('Password is required');
  if (url && !/^https?:\/\//i.test(url)) throw new Error('Rotation URL must start with http:// or https://');
  if (url && url.length > 512) throw new Error('Rotation URL too long (max 512 characters)');

  return prisma.$transaction(async tx => {
    // Same lock as a client's own change takes: the two cannot both pass.
    await tx.$queryRaw`SELECT "id" FROM "proxies" WHERE "id" = ${proxyId} FOR UPDATE`;
    const proxy = await tx.proxy.findUnique({
      where: { id: proxyId },
      include: { assignments: { where: { releasedAt: null }, take: 1, include: { order: { select: { clientId: true } } } } },
    });
    if (!proxy) throw new Error('Proxy not found');
    if (proxy.upstreamResetPending && resetLeased(proxy, Date.now())) throw new Error(RESET_COPY.editWhileRunning);
    if (credBusy(proxy.credentialChangeAt, Date.now())) throw new Error('The client is changing the password or the rotation link of this proxy right now. Try again in a minute.');
    if (loaded && (loaded.password !== proxy.password || (loaded.rotationUrl?.trim() || null) !== (proxy.rotationUrl ?? null))) throw new Error(RESET_COPY.editStale);

    const pwChanged = proxy.password !== pw;
    const urlChanged = (proxy.rotationUrl ?? null) !== url;
    if (!pwChanged && !urlChanged) return { ok: true, changed: false };
    if (urlChanged) { const shape = xgodoLinkShapeError(url); if (shape) throw new Error(shape); }
    // Password format invariants apply only to a NEW value — an unchanged
    // legacy password must never block a rotation-URL-only edit. Same rules
    // as registerProxies: credentials render/re-import as
    // host:port:login:password, so a colon inside the token breaks the format.
    if (pwChanged) {
      if (pw.includes(':')) throw new Error("Password must not contain ':'");
      if (pw.length > 128) throw new Error('Password too long (max 128 characters)');
    }

    // Compare-and-set on what was read: a reset run that saved new values in
    // between wins, and the admin is asked to reload.
    const w = await tx.proxy.updateMany({
      where: { id: proxyId, password: proxy.password, rotationUrl: proxy.rotationUrl },
      data: {
        ...(pwChanged ? { password: pw, passwordRotatedAt: new Date() } : {}),
        ...(urlChanged ? { rotationUrl: url } : {}),
        // An admin saved the right values: a client change with an unknown
        // result is settled.
        credentialChangeAt: null,
        // New values on a proxy whose reset waits: the stored error may no
        // longer be true, and the system should look at the proxy again.
        ...(proxy.upstreamResetPending ? { upstreamResetError: null, upstreamResetManual: false, upstreamResetClaimedAt: null } : {}),
        // A link saved by hand after the system changed the link: the system
        // has not checked that it belongs to this proxy's phone, and the
        // previous client may know it. The link step runs again (it changes
        // and checks the link) before the IP change that cuts the sessions.
        ...(proxy.upstreamResetPending && urlChanged && proxy.upstreamResetStep > 1 ? { upstreamResetStep: 1 } : {}),
      },
    });
    if (w.count === 0) throw new Error(RESET_COPY.editStale);

    const open = proxy.assignments[0];
    if (open) {
      await notify(tx, open.order.clientId,
        pwChanged
          ? `Proxy ${proxyId} credentials updated — re-copy them from the portal`
          : `Proxy ${proxyId} rotation URL updated`,
        'INFO', `/proxies/${proxyId}`);
    }

    // Values deliberately kept out of the audit trail (password), and the
    // rotation URL may embed a secret token — record only WHAT changed.
    const what = [
      pwChanged ? 'password' : null,
      urlChanged ? (url ? 'rotation URL' : 'rotation URL cleared') : null,
    ].filter(Boolean).join(' · ');
    await log(tx, actor.id, 'PROXY.EDIT', 'PROXY', proxyId,
      `Edited by ${actor.name ?? actor.id} · ${what}${open ? ` · client notified (${open.order.clientId})` : ''}`);

    return { ok: true, changed: true };
  });
}

/**
 * Hard-delete a registered proxy (owner decision 2026-08-06: block while it
 * serves an order; otherwise remove it completely). assignments.proxyId is
 * FK RESTRICT, so the proxy's RELEASED assignment history must be removed in
 * the same tx — order pages lose those history rows (accepted trade-off of a
 * hard delete; Proxy has no deletedAt column). Whitelist rows cascade.
 * Audit Log rows are kept — the PROXY.DELETE entry records what existed.
 */
export async function deleteProxy({ proxyId, reason, actor }: {
  proxyId: string; reason: string; actor: Actor;
}) {
  const why = reason.trim();
  if (!why) throw new Error('A reason is required');
  return prisma.$transaction(async tx => {
    // Row-lock the proxy first (mirrors the order lock in assignProxyManually):
    // a concurrent assignment INSERT takes FOR KEY SHARE on this row for its FK
    // check, so FOR UPDATE serializes delete-vs-assign — the loser sees the
    // committed truth instead of interleaving into silent data loss.
    await tx.$queryRaw`SELECT id FROM proxies WHERE id = ${proxyId} FOR UPDATE`;

    const proxy = await tx.proxy.findUnique({
      where: { id: proxyId },
      include: { assignments: { where: { releasedAt: null }, take: 1, select: { orderId: true } } },
    });
    if (!proxy) throw new Error('Proxy not found');
    const open = proxy.assignments[0];
    if (open || proxy.status === 'ASSIGNED' || proxy.status === 'PROVISIONING') {
      throw new Error(`${proxyId} is serving ${open ? `order ${open.orderId}` : 'an order'} — Release or Replace it first, then delete.`);
    }
    // Deleting it and registering the same line again would put the previous
    // client's password back on sale.
    if (proxy.upstreamResetPending) throw new Error(RESET_COPY.refuseDelete);

    // Purge RELEASED history only — an open assignment that slipped past the
    // gate must survive so proxy.delete trips the FK RESTRICT and rolls the
    // whole tx back instead of silently destroying a live assignment.
    const history = await tx.assignment.deleteMany({ where: { proxyId, releasedAt: { not: null } } });
    await tx.entityNote.deleteMany({ where: { objectType: 'PROXY', objectId: proxyId } });
    try {
      await tx.proxy.delete({ where: { id: proxyId } });
    } catch (e: any) {
      if (e?.code === 'P2003') throw new Error(`${proxyId} is serving an order — Release or Replace it first, then delete.`);
      throw e;
    }

    await log(tx, actor.id, 'PROXY.DELETE', 'PROXY', proxyId,
      `Deleted by ${actor.name ?? actor.id} · ${why} · ${proxy.carrier} · ${proxy.region} · ${proxy.pool} · ${proxy.modem} · ${proxy.ip}:${proxy.port}`
      + (history.count > 0 ? ` · ${history.count} historical assignment${history.count === 1 ? '' : 's'} removed` : ''));

    return { ok: true, removedHistory: history.count };
  });
}

export async function addEntityNote({
  objectType, objectId, body, actor,
}: { objectType: 'ORDER' | 'PAYMENT' | 'PROXY' | 'CLIENT' | 'PLAN'; objectId: string; body: string; actor: Actor }) {
  return prisma.$transaction(async tx => {
    if (!body.trim()) throw new Error('Note body required');
    // A CLIENT note must point at a client (audit ACC-01 follow-up): a note on
    // an ADM- id, or on an id that does not exist, has no page that shows it.
    if (objectType === 'CLIENT') {
      const u = await tx.user.findUnique({ where: { id: objectId }, select: { role: true } });
      if (!u || u.role !== 'CLIENT') throw new Error('Client not found');
    }
    await tx.entityNote.create({
      data: { objectType, objectId, body: body.trim(), authorId: actor.id },
    });
    await log(tx, actor.id, `${objectType}.NOTE_ADD`, objectType, objectId, body.trim().slice(0, 200));
    return { ok: true };
  });
}

/* ════════════════════════════════════════════════════════════════════════
   CLIENT-INITIATED ACTIONS (request flows)
   Per LIFECYCLE_CONTRACT.md:
     - Renewal      : client-initiated, direct execution
     - Replacement  : client-initiated REQUEST → admin executes
     - Refund       : client-initiated REQUEST → admin approves
     - Cancel       : admin-only EXCEPT for `new`+pending orders
   ════════════════════════════════════════════════════════════════════════ */

export async function clientCancelNewOrder({ orderId, clientId }: { orderId: string; clientId: string }) {
  return prisma.$transaction(async tx => {
    const o = await tx.order.findUnique({ where: { id: orderId } });
    if (!o) throw new Error('Order not found');
    if (o.clientId !== clientId) throw new Error('Forbidden');
    if (o.status !== 'NEW') throw new Error('Only pending orders can be cancelled by the client. Active orders run until expiry.');
    // Money already detected on one of this order's charges — cancelling now
    // would tell the client "nothing was charged" over funds that are on-chain
    // and mid-verification. The Cancel button lives inside the pay panel, so
    // this is a real click (re-review C5). Support resolves it: settle if the
    // transfer completes, otherwise refund to balance.
    const parked = await tx.payment.findFirst({ where: { orderId, status: 'MANUAL_REVIEW' }, select: { id: true } });
    if (parked) throw new Error('We’ve detected your payment for this order and it’s being verified — contact support instead of cancelling.');
    await tx.order.update({
      where: { id: orderId },
      // paymentStatus flips too — the order snapshot and dashboard feed read
      // it, and a cancelled order must not keep looking "Awaiting".
      data: { status: 'CANCELLED', paymentStatus: 'CANCELLED', cancelledAt: new Date(), cancelledReason: 'Cancelled by client before payment', customExpiresAt: null },
    });
    await tx.payment.updateMany({
      where: { orderId, status: { in: ['AWAITING', 'PENDING'] } },
      data: { status: 'CANCELLED' },
    });
    await log(tx, clientId, 'ORDER.CANCEL', 'ORDER', orderId, 'Cancelled by client (pending payment)');
    return { ok: true };
  });
}

export async function clientToggleAutoRenew({ orderId, clientId, on }: { orderId: string; clientId: string; on: boolean }) {
  return prisma.$transaction(async tx => {
    const o = await tx.order.findUnique({ where: { id: orderId }, include: { plan: { select: { promo: true } } } });
    if (!o) throw new Error('Order not found');
    if (o.clientId !== clientId) throw new Error('Forbidden');
    if (o.status === 'CANCELLED' || o.status === 'EXPIRED') throw new Error('Cannot change auto-renew on a closed order');
    if (on && isPromoPlan(o.plan)) throw new Error('A trial cannot be renewed — choose a regular plan to continue');
    await tx.order.update({ where: { id: orderId }, data: { autoRenew: on } });
    await log(tx, clientId, 'ORDER.UPDATE', 'ORDER', orderId, `Auto-renew ${on ? 'enabled' : 'disabled'} by client`);
    return { ok: true };
  });
}

/** Client requests a refund. This DOESN'T issue the refund — it raises a flag for admin review. */
export async function clientRequestRefund({
  paymentId, clientId, reason,
}: { paymentId: string; clientId: string; reason: string }) {
  return prisma.$transaction(async tx => {
    const pay = await tx.payment.findUnique({ where: { id: paymentId }, include: { order: true } });
    if (!pay) throw new Error('Payment not found');
    if (pay.clientId !== clientId) throw new Error('Forbidden');
    if (pay.status !== 'CONFIRMED' && pay.status !== 'PAID') throw new Error('Only confirmed payments can be refund-requested');
    if (!reason?.trim()) throw new Error('Reason required');

    // Status-guarded flip: an admin's initiateRefund could commit
    // REFUND_IN_PROGRESS between the read above and here; an unguarded update
    // would regress it to REFUND_REQUESTED, wiping the admin's in-flight
    // refund (review 2026-08-12). Count 0 → the payment moved; bail.
    const flipped = await tx.payment.updateMany({
      where: { id: paymentId, status: { in: ['CONFIRMED', 'PAID'] } },
      data: { status: 'REFUND_REQUESTED' },
    });
    if (flipped.count === 0) throw new Error('This payment was just updated — reload to see its current state.');
    if (pay.order) {
      await tx.order.update({
        where: { id: pay.order.id },
        data: { exception: 'REFUND_PENDING', excInfo: `Client requested refund: ${reason.trim().slice(0, 100)}` },
      });
    }
    await log(tx, clientId, 'PAYMENT.REFUND_REQUEST', 'PAYMENT', paymentId,
      `Client refund request · ${reason.trim()}`);
    return { ok: true };
  });
}

/** Client requests replacement for a proxy. Doesn't swap — raises an admin queue item. */
export async function clientRequestReplacement({
  proxyId, clientId, reason,
}: { proxyId: string; clientId: string; reason: string }) {
  return prisma.$transaction(async tx => {
    const proxy = await tx.proxy.findUnique({
      where: { id: proxyId },
      include: { assignments: { where: { releasedAt: null }, include: { order: true } } },
    });
    if (!proxy) throw new Error('Proxy not found');
    const a = proxy.assignments[0];
    if (!a || a.order.clientId !== clientId) throw new Error('Forbidden');

    await tx.order.update({
      where: { id: a.orderId },
      data: { exception: 'REPLACEMENT_PENDING', excInfo: `Client requested replacement: ${reason.trim().slice(0, 100)}` },
    });
    await log(tx, clientId, 'PROXY.REPLACE_REQUEST', 'PROXY', proxyId,
      `Client replacement request for ${proxyId} on ${a.orderId} · ${reason.trim()}`);
    return { ok: true, orderId: a.orderId };
  });
}

// What the client reads when a payment already in flight forbids a renewal
// from the balance. No "cancel it first": nothing lets a client cancel it.
const RENEWAL_BLOCKED_COPY = (status: string) => status === 'AWAITING'
  ? 'Your crypto payment for this renewal is being confirmed — no need to pay again.'
  : 'A payment for this order is being verified — no need to pay again.';

/** Client-initiated renewal. Direct execution when balance suffices, else returns a checkout redirect target. */
export async function clientRenewOrder({ orderId, clientId, expectedExpiresAt }: {
  orderId: string; clientId: string;
  /** The end date (ms) the client saw on the button they clicked — see renewalStale. */
  expectedExpiresAt?: number | null;
}) {
  // Snapshot — branch decision happens outside the tx so we can return redirect data
  const o = await prisma.order.findUnique({
    where: { id: orderId },
    include: { plan: true, client: true },
  });
  if (!o) throw new Error('Order not found');
  if (o.clientId !== clientId) throw new Error('Forbidden');
  if (o.status === 'CANCELLED' || o.status === 'PENDING_RENEWAL') throw new Error('Cannot renew this order');
  if (!o.plan.renewalAllowed) throw new Error('Renewals are not available for this plan');
  // The page this click came from showed another end date: the order was
  // renewed (auto-renew after a top-up, the sweep's retry, another tab) or
  // changed since. Renewing now would charge a second term — refuse.
  if (renewalStale(expectedExpiresAt, o.expiresAt)) throw new Error(RENEWAL_STALE_COPY(orderId, o.expiresAt ? fmtDate(o.expiresAt) : null));
  // Once an order is past grace AND its proxies have been released, a renewal
  // can no longer be contiguous — the client buys a fresh order (renewal-policy
  // PR). renewalClosed decides by the CLOCK + live-assignment count, never by
  // o.status (EXPIRED spans grace too); the &&-with-liveCount lets custom
  // contracts that keep proxies past grace (autoReleaseAfterGrace off) still
  // renew. The UI shows "Buy again" for these; this is the server backstop.
  const tierGrace = await loadTierGraceHours();
  const liveCount = await prisma.assignment.count({ where: { orderId, releasedAt: null } });
  if (renewalClosed(o.expiresAt, liveCount, o.client, tierGrace, Date.now())) {
    throw new Error('This order has fully expired — start a new order to get fresh proxies.');
  }
  // Money already moving on a charge of this order — funds under verification
  // (MANUAL_REVIEW), or a crypto renewal the network is visibly confirming —
  // taking balance now would charge twice for one term (re-review C2, R1).
  // Only STAMPED (renewal-originated) awaiting charges count (R2).
  //   An awaiting renewal charge with NO transfer seen does not block any more
  //   (audit MON-02): the client was told to "complete or cancel it first" and
  //   no client action cancels a renewal charge. It is retired inside the
  //   transaction below; a late payment on it is credited to the balance.
  const blockingPay = (await findRenewalInFlight(prisma, orderId)).find(blocksBalanceRenewal);
  if (blockingPay) throw new Error(RENEWAL_BLOCKED_COPY(blockingPay.status));
  // No term — nothing to extend. Keyed on BOTH markers (R3): activatedAt null
  // = never delivered; expiresAt null with activatedAt set = the clock-held
  // state reprovisionRenewedOrder leaves after a short-pool renewal
  // (PROVISIONING + PAID_NOT_PROVISIONED). A renewal in either state would
  // stamp expiresAt on a PROVISIONING row (invariant break) and burn paid
  // days before delivery. EXPIRED/grace orders always carry expiresAt.
  if (!o.activatedAt || !o.expiresAt) throw new Error('This order has no active term to extend — renewal opens once its proxies are delivered.');

  // Renewals honour the discounts (audit B-6) — renewalPricing is the ONE
  // pricing source for every renewal charge and display: a per-order admin
  // grant replaces the plan and client discounts while active; otherwise the
  // larger of the client-level and plan discounts applies.
  const pricing = renewalPricing(o.plan, o, o.client);
  const price = pricing.total;
  const balance = Number(o.client.balance);

  if (balance < price) {
    // Insufficient — redirect to checkout
    return {
      ok: true,
      // exp = the end date this renewal is for; the checkout page and the place
      // route refuse when the order's end date is no longer this one.
      redirect: `/checkout?duration=${o.plan.durationDays}&qty=${o.qty}&location=${encodeURIComponent(o.region)}&renewOf=${orderId}&exp=${o.expiresAt.getTime()}`,
    };
  }

  // Balance covers — direct extend + new payment + invoice
  return prisma.$transaction(async tx => {
    const now = new Date();
    // Serialize ALL renewal writers on the order row (R3): the in-tx re-check
    // below is not a serialization point on its own under READ COMMITTED — an
    // uncommitted concurrent charge is invisible to it. With every renewal
    // writer taking this lock first, the second one waits and then SEES the
    // first one's committed charge.
    // Payment rows first, then the order row — see lockOrderForRenewal.
    await lockOrderForRenewal(tx, orderId);
    // Re-check in-tx (R2): a concurrent checkout-crypto renewal could have
    // inserted its charge, or a transfer could have appeared on the awaiting
    // one, after the pre-tx guard above. clearWayForBalanceRenewal reports
    // that as a blocker; otherwise it retires the abandoned charge (MON-02).
    // Any throw further down rolls the retire back with the rest.
    const way = await clearWayForBalanceRenewal(tx, orderId, 'one-click renewal');
    if (way.blockedBy) throw new Error(RENEWAL_BLOCKED_COPY(way.blockedBy.status));
    const payId = await nextPaymentIdInTx(tx);
    // $0 renewal (100% per-order grant or 100% client discount): nothing to
    // debit — debitBalance treats <= 0 as invalid and would crash the renewal
    // (adversarial review R2). The $0 CONFIRMED payment still books it.
    if (price > 0) {
      // Guarded in-tx debit (P1-1): the snapshot read above ran OUTSIDE this tx —
      // a concurrent spend could have drained the balance since.
      let newBalance: number;
      try { newBalance = await debitBalance(tx, clientId, price); }
      catch (e) {
        if (e instanceof InsufficientBalance) throw new Error('Insufficient balance — the balance changed, please retry');
        throw e;
      }
      await tx.balanceLedgerEntry.create({
        data: { userId: clientId, op: 'ORDER_DEBIT', amount: -price, balanceAfter: newBalance, refOrderId: orderId, refPaymentId: payId, note: `Renewal of ${orderId}` },
      });
    }
    await tx.payment.create({
      data: {
        id: payId, orderId, clientId,
        provider: 'Balance', method: 'Balance',
        gross: price, fees: 0, net: price,
        status: 'CONFIRMED', confirmedAt: now,
        renewalDiscountApplied: pricing.source === 'order',
      },
    });
    const invId = await nextInvoiceIdInTx(tx);
    await tx.invoice.create({ data: { id: invId, paymentId: payId, orderId, clientId, amount: price } });

    // Fresh in-tx re-read (review find): the snapshot `o` predates this tx —
    // a concurrent renewal would have moved expiresAt (stale base = swallowed
    // paid period), and a concurrent cancel must abort the charge entirely.
    const freshOrd = await tx.order.findUnique({ where: { id: orderId }, select: { status: true, expiresAt: true, activatedAt: true, exception: true } });
    if (!freshOrd) throw new Error('Order not found');
    if (freshOrd.status === 'CANCELLED') throw new Error('Order was cancelled — renewal aborted');
    // Peer-writer double-extend guard: if a concurrent renewal (auto-renew from a
    // top-up, or a double-click) moved expiresAt since our snapshot, extending
    // from the fresh base would stack a second term + charge. Refuse under the
    // lock (the tx rolls back); the client reloads to see the new expiry.
    if (freshOrd.expiresAt?.getTime() !== o.expiresAt?.getTime()) {
      throw new Error("This order's expiry just changed — reload and renew from its current date.");
    }

    // EXPIRED order → its proxies were released to the pool at expiry, so a
    // plain term shift left the client charged, ACTIVE and holding ZERO
    // proxies, outside every fulfilment queue (audit 2C). Re-run the
    // activation contract via reprovisionRenewedOrder — this was the only
    // renewal entry point missing it (peers: settleAwaitingPayment,
    // checkout/place handleRenewal, admin extendOrder).
    const reproOrd = { id: orderId, qty: o.qty, region: o.region, activatedAt: freshOrd.activatedAt, autoProvision: o.autoProvision, plan: { carrier: o.plan.carrier, pool: o.plan.pool, durationDays: o.plan.durationDays, promo: o.plan.promo, termHours: o.plan.termHours } };
    const repro = freshOrd.status === 'EXPIRED' ? await reprovisionRenewedOrder(tx, reproOrd, clientId, now) : null;
    if (repro) {
      await tx.order.update({ where: { id: orderId }, data: repro.data });
      // Consume one discount cycle ONLY when the discount priced this charge
      // (atomic guarded decrement — see consumeRenewalDiscountCycle).
      if (pricing.source === 'order') await consumeRenewalDiscountCycle(tx, orderId);
      const newExpiry = repro.fullyAssigned ? new Date(now.getTime() + planTermMs(o.plan)) : null;
      await log(tx, clientId, 'ORDER.EXTEND', 'ORDER', orderId,
        `Client renewal · ${money(price)} from balance · re-provisioned ${repro.assignedCount}/${o.qty}${repro.fullyAssigned ? '' : ' · PAID_NOT_PROVISIONED'}`);
      await notify(tx, clientId,
        repro.fullyAssigned
          ? `Order ${orderId} renewed — ${o.qty} fresh ${o.qty === 1 ? 'proxy' : 'proxies'} assigned`
          : `Order ${orderId} renewed — proxies are being provisioned`,
        'SUCCESS', `/orders/${orderId}`);
      return { ok: true, redirect: null, newExpiry: newExpiry ? newExpiry.toISOString() : null };
    }

    // Anchor on the ORIGINAL expiry (renewal-policy PR): renewing in grace
    // extends contiguously from the due date, never `now`. The renewal-closed
    // case is refused before this tx (see the renewalClosed guard above);
    // renewalBase additionally floors to `now` if a full term from expiry would
    // land wholly in the past (grace > duration on a still-bound order), so the
    // client is never charged for a dead-on-arrival term.
    const termMs = planTermMs(o.plan);
    const base = renewalBaseMs(freshOrd.expiresAt, termMs, now);
    const newExpiry = new Date(base.getTime() + termMs);
    await tx.order.update({
      where: { id: orderId },
      data: {
        expiresAt: newExpiry,
        status: freshOrd.status === 'EXPIRED' ? 'ACTIVE' : freshOrd.status,
        activatedAt: freshOrd.activatedAt ?? now,
        renewalBucket: 'RENEWED',
        lastReminderAt: null,
        // A renewed order starts its next term with no failed-auto-renew stamp:
        // the sweep sends its "auto-renew failed" notice only on the first
        // failure of a term, and a stale stamp would make the next one silent.
        autoRenewLastAttemptAt: null,
        exception: freshOrd.exception === 'RENEWAL_NOT_EXTENDED' ? null : freshOrd.exception,
      },
    });
    if (pricing.source === 'order') await consumeRenewalDiscountCycle(tx, orderId);
    await log(tx, clientId, 'ORDER.EXTEND', 'ORDER', orderId,
      `Client renewal · ${money(price)} from balance · new expiry ${fmtDate(newExpiry)}`);
    await notify(tx, clientId, `Order ${orderId} renewed — new expiry ${fmtDate(newExpiry)}`, 'SUCCESS', `/orders/${orderId}`);
    return { ok: true, redirect: null, newExpiry: newExpiry.toISOString() };
  });
}

// Per-order renewal discount (owner decision 2026-08-21): admin grants a
// discount on this order's future PAID renewals — % of unit price or flat $
// off the total — for one cycle, N cycles, or indefinitely. While active it
// REPLACES the plan's renewalDiscountPct (renewalPricing). `null` input clears.
export type OrderRenewalDiscountInput = {
  value: number;
  isPercent: boolean;
  cycles: number | null; // null = indefinite; N >= 1 = remaining paid renewals
} | null;

export async function setOrderRenewalDiscount({
  orderId, input, actor,
}: { orderId: string; input: OrderRenewalDiscountInput; actor: Actor }) {
  return prisma.$transaction(async tx => {
    const ord = await tx.order.findUnique({ where: { id: orderId }, include: { plan: true } });
    if (!ord) throw new Error('Order not found');
    if (ord.status === 'CANCELLED') throw new Error('Cannot set a renewal discount on a cancelled order');
    if (input) {
      if (!Number.isFinite(input.value) || input.value <= 0) throw new Error('Discount value must be > 0');
      if (input.isPercent) {
        if (!Number.isInteger(input.value) || input.value > 100) throw new Error('Percent discount must be an integer 1..100');
      } else {
        // roundCents equality, not float re-scaling (same R1 fix as bounds).
        if (Math.round(input.value * 100) / 100 !== input.value) throw new Error('Discount amount must be whole cents');
        const fullTotal = Math.round(Number(ord.plan.price) * ord.qty * 100) / 100;
        if (input.value > fullTotal) throw new Error(`Discount amount cannot exceed the renewal total (${money(fullTotal)})`);
      }
      if (input.cycles !== null && (!Number.isInteger(input.cycles) || input.cycles < 1 || input.cycles > 120)) {
        throw new Error('Cycles must be an integer 1..120, or indefinite');
      }
    }
    await tx.order.update({
      where: { id: orderId },
      data: input
        ? { renewalDiscountValue: input.value, renewalDiscountIsPercent: input.isPercent, renewalDiscountCyclesLeft: input.cycles }
        : { renewalDiscountValue: null, renewalDiscountIsPercent: null, renewalDiscountCyclesLeft: null },
    });
    await log(tx, actor.id, 'ORDER.UPDATE', 'ORDER', orderId,
      input
        ? `Renewal discount set · ${input.isPercent ? `${input.value}%` : money(input.value)} · ${input.cycles === null ? 'indefinite' : `${input.cycles} cycle${input.cycles === 1 ? '' : 's'}`}${orderRenewalDiscountActive(ord) ? ' (replaced previous)' : ''}`
        : 'Renewal discount cleared');
    return { ok: true };
  });
}

// Client-level discount (owner decision 2026-08-22): a special price for this
// client — integer percent off ALL their orders, new purchases and renewals.
// Never stacks with a plan renewal discount (the LARGER wins — renewalPricing);
// an active per-order grant beats both. `null` clears. Indefinite by design.
// Capped at 99 (owner decision 2026-08-26): a 100% client discount meant free
// EVERYTHING forever — $0 renewals on every order while new purchases bounced
// off the only-Comp-may-be-$0 guard. A truly free client is what per-order
// Comp / 100% renewal grants are for; the $0-renewal handling stays in place
// for those grants (and for any legacy 100% row — the cap is write-side only).
export async function setClientDiscount({
  userId, pct, actor,
}: { userId: string; pct: number | null; actor: Actor }) {
  return prisma.$transaction(async tx => {
    const before = await tx.user.findUnique({ where: { id: userId } });
    if (!before || before.role !== 'CLIENT') throw new Error('Client not found');
    if (pct !== null && (!Number.isInteger(pct) || pct < 1 || pct > 99)) {
      throw new Error('Percent discount must be an integer 1..99');
    }
    await tx.user.update({ where: { id: userId }, data: { clientDiscountPct: pct } });
    const was = before.clientDiscountPct != null ? ` (was −${before.clientDiscountPct}%)` : '';
    await log(tx, actor.id, 'CLIENT.UPDATE', 'CLIENT', userId,
      pct !== null ? `Client discount set · −${pct}% on all orders${was}` : `Client discount cleared${was}`);
    return { ok: true };
  });
}

export async function setClientRisk({
  userId, risk, note, actor,
}: { userId: string; risk: 'NONE' | 'REVIEW' | 'FLAG'; note?: string; actor: Actor }) {
  return prisma.$transaction(async tx => {
    const before = await tx.user.findUnique({ where: { id: userId } });
    if (!before || before.role !== 'CLIENT') throw new Error('Client not found'); // clients only (audit ACC-01)
    if (risk !== 'NONE' && !note?.trim()) throw new Error('Note required when raising risk');
    await tx.user.update({ where: { id: userId }, data: { risk, riskNote: note?.trim() || null } });
    await log(tx, actor.id, 'CLIENT.RISK_UPDATE', 'CLIENT', userId,
      `Risk ${before.risk} → ${risk}${note ? ' · ' + note.trim() : ''}`);
    return { ok: true };
  });
}
