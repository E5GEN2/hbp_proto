import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { z } from 'zod';
import { authOptions } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { nextPaymentId } from '@/lib/id';
import { enabledProviders } from '@/lib/runtime-flags';
import { npEnabled, npCreatePayment, npCoin, CRYPTO_MIN_USD, type NpDirectPayment } from '@/lib/nowpayments';
import { cryptoAmountAllowed, cryptoMinCopy } from '@/lib/np-coins';
import { isPromoPlan } from '@/lib/plan-term';
import { renewalPricing } from '@/lib/renewal';
import { loadTierGraceHours, renewalClosed, effectiveGraceHours } from '@/lib/grace';
import { money } from '@/lib/money';
import { autoReleaseEnabled } from '@/lib/runtime-flags';
import { renewalChargeSuperseded, tooLateForNewCharge, TOO_LATE_COPY } from '@/lib/renewal-charge';

const Schema = z.object({
  orderId: z.string().optional(),
  paymentId: z.string().optional(),
  payCoin: z.string(),
  // The USD amount the recovery surface DISPLAYED when the client clicked
  // regenerate ("the price stays the same" copy). Guard only, never a pricing
  // input — mirrors place's expectedTotal: the re-issued charge must not be
  // silently priced differently than the number on the open card (audit B-6).
  expectedTotal: z.number().optional(),
})
  .refine(v => Boolean(v.orderId) !== Boolean(v.paymentId), { message: 'Pass exactly one of orderId / paymentId' });

// Floating-rate charges live ~7 days, so a lapsed charge is rare now — but it
// stays a NORMAL, recoverable outcome (and the common one again if the
// fixed-rate trap in nowpayments.ts ever regresses to 10-minute windows).
// This endpoint issues a fresh direct payment so the client doesn't have to
// start over:
//   · {orderId}: NEW order (re-arms paymentStatus, replaces the dead charge)
//     or a settled order with a dead RENEWAL charge (re-issues it; the IPN
//     renewal branch extends the order when it lands);
//   · {paymentId}: a TOPUP deposit charge — same recovery for balance top-ups
//     (deposits used to be a dead end: repay was order-only, audit 2026-08-11).
// A still-live AWAITING charge whose window has lapsed client-side (the
// 'expired' IPN simply hasn't arrived yet — or, post-policy-change, never
// flips it at all) is failed here first — otherwise the countdown-zero
// "Get a fresh address" button would always 409.
// Races: the partial unique index payments_one_awaiting_per_order is the
// durable guard for orders (concurrent inserts die with P2002 → 409); in-tx
// updateMany guards catch cancel-vs-repay interleavings and are the only
// guard for deposits (orderId null is outside the index — same as the deposit
// wizard itself, which can already open several independent top-ups).
export async function POST(req: Request) {
  const session = await getServerSession(authOptions);
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  // Client accounts only (audit ACC-01 follow-up): an admin session passed
  // this gate (admins count as email-verified) and could place an order, a
  // payment and an invoice onto its own ADM- id — rows no admin page shows.
  if (session.user.role !== 'CLIENT') return NextResponse.json({ error: 'This action is for client accounts only' }, { status: 403 });
  if (!session.user.emailVerified) return NextResponse.json({ error: 'Verify your email to continue' }, { status: 403 });
  const userId = session.user.id;

  const parse = Schema.safeParse(await req.json().catch(() => null));
  if (!parse.success) return NextResponse.json({ error: 'Bad input' }, { status: 400 });
  const { orderId } = parse.data;

  if (!npEnabled()) return NextResponse.json({ error: 'Crypto payments are temporarily unavailable.' }, { status: 400 });
  const providers = await enabledProviders();
  if (!providers.crypto) return NextResponse.json({ error: 'Crypto payments are currently disabled.' }, { status: 400 });
  const coin = npCoin(parse.data.payCoin);
  if (!coin) return NextResponse.json({ error: 'Pick the cryptocurrency you want to pay with.' }, { status: 400 });

  // ── Deposit (TOPUP) re-issue ─────────────────────────────────────────────
  if (parse.data.paymentId) {
    const old = await prisma.payment.findUnique({ where: { id: parse.data.paymentId } });
    if (!old || old.clientId !== userId || old.orderId) return NextResponse.json({ error: 'Deposit not found' }, { status: 404 });
    // Only a dead-or-lapsed direct charge is re-issuable; CONFIRMED means the
    // money landed, MANUAL_REVIEW means funds are attached to THIS charge — a
    // fresh address there would invite paying twice.
    if (!(old.provider === 'NOWPayments' && old.payAddress) || !(old.status === 'AWAITING' || old.status === 'FAILED')) {
      return NextResponse.json({ error: 'This deposit cannot be re-issued.' }, { status: 400 });
    }
    const amount = Number(old.gross);
    if (amount < CRYPTO_MIN_USD) return NextResponse.json({ error: `Minimum crypto payment is $${CRYPTO_MIN_USD}.` }, { status: 400 });

    const newId = await nextPaymentId();
    let np: NpDirectPayment;
    try {
      np = await npCreatePayment({
        amountUsd: amount,
        payCurrency: coin.code,
        paymentId: newId,
        description: `Balance top-up (re-issued)`,
      });
    } catch (e: any) {
      return NextResponse.json({ error: e?.message ?? 'Crypto payment processor is unavailable.' }, { status: 502 });
    }

    try {
      await prisma.$transaction(async tx => {
        // Retire the old charge with a status-guarded updateMany (optimistic
        // concurrency — a plain re-read takes no row lock, so a concurrent
        // settle/park between read and create would slip through; audit C11).
        // A no-op flip (FAILED→FAILED) still yields count 1 while the row is
        // FAILED, and 0 the instant a settle/park moves it — the guard we want.
        const guardStatus = old.status === 'AWAITING' ? 'AWAITING' : 'FAILED';
        const flipped = await tx.payment.updateMany({ where: { id: old.id, status: guardStatus }, data: { status: 'FAILED' } });
        if (flipped.count === 0) throw new Error('REPAY_RACE'); // settled / parked meanwhile — back off
        await tx.payment.create({
          data: {
            id: newId,
            orderId: null,
            clientId: userId,
            kind: 'TOPUP',
            provider: 'NOWPayments',
            method: 'Crypto',
            gross: amount, fees: 0, net: amount,
            status: 'AWAITING',
            externalRef: np.npPaymentId,
            payCurrency: np.payCurrency,
            payAmount: np.payAmount,
            payAddress: np.payAddress,
            payinExtraId: np.payinExtraId,
            payExpiresAt: np.expiresAt,
          },
        });
        await tx.log.create({
          data: {
            actorId: userId, action: 'PAYMENT.PENDING', objectType: 'PAYMENT', objectId: newId,
            detail: `Re-issued crypto deposit charge (was ${old.id}) · ${money(amount)} · ${np.payCurrency}`,
          },
        });
      });
    } catch (e: any) {
      if (e?.message === 'REPAY_RACE') {
        return NextResponse.json({ error: 'This deposit just changed state — reload the page.' }, { status: 409 });
      }
      throw e;
    }

    return NextResponse.json({
      ok: true,
      payment: {
        paymentId: newId,
        payCurrency: np.payCurrency,
        payAmount: np.payAmount,
        payAddress: np.payAddress,
        payinExtraId: np.payinExtraId,
        payExpiresAt: np.expiresAt ? np.expiresAt.getTime() : null,
      },
    });
  }

  if (!orderId) return NextResponse.json({ error: 'Bad input' }, { status: 400 }); // refine guarantees this; narrows the type

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { plan: true, client: { select: { tier: true, graceHoursOverride: true, clientDiscountPct: true } } },
  });
  if (!order || order.clientId !== userId) return NextResponse.json({ error: 'Order not found' }, { status: 404 });
  if (order.status === 'CANCELLED' || order.status === 'PENDING_RENEWAL') {
    return NextResponse.json({ error: 'This order is no longer awaiting payment.' }, { status: 400 });
  }
  const isNewOrder = order.status === 'NEW';
  if (!isNewOrder && !order.plan.renewalAllowed) {
    return NextResponse.json({ error: 'Renewals are not available for this plan.' }, { status: 400 });
  }
  // Same guard as handleRenewal / clientRenewOrder (R2 — this route was the
  // missed third originator): a paid-but-never-activated order (PROVISIONING,
  // expiresAt null) has no term to extend. Without this, the "fresh address"
  // button on such an order would ORIGINATE a renewal charge whose settle
  // stamps expiresAt on a PROVISIONING row — an unexpirable zombie term.
  if (!isNewOrder && (!order.activatedAt || !order.expiresAt)) {
    return NextResponse.json({ error: 'This order has no active term to extend — renewal opens once its proxies are delivered.' }, { status: 400 });
  }
  // Repay re-issues a lapsed direct charge; for a RENEWAL charge it must honour
  // the same past-grace policy as place/clientRenewOrder, or it becomes a
  // bypass — re-issuing a renewal charge (at the discounted price) that
  // reactivates a policy-dead order. New-order charges are exempt (never
  // activated, no grace). renewalClosed = clock + live-assignment based
  // (renewal-policy PR).
  if (!isNewOrder) {
    const tierGrace = await loadTierGraceHours();
    const liveCount = await prisma.assignment.count({ where: { orderId: order.id, releasedAt: null } });
    if (renewalClosed(order.expiresAt, liveCount, order.client, tierGrace, Date.now())) {
      return NextResponse.json({ error: 'This order has fully expired — start a new order to get fresh proxies.' }, { status: 400 });
    }
    // The proxies are still bound only because an earlier unpaid charge holds
    // them for a short time (audit LC-04), and a re-issue does not restart
    // that clock. Do not hand out an address that cannot be paid in time.
    const graceEnd = order.expiresAt!.getTime() + effectiveGraceHours(order.client, tierGrace) * 3_600_000;
    // With auto-release switched off nothing releases the proxies, so there
    // is no clock to protect and the renewal stays open (custom contracts).
    if (await autoReleaseEnabled() && tooLateForNewCharge(graceEnd, Date.now())) {
      return NextResponse.json({ error: TOO_LATE_COPY }, { status: 400 });
    }
  }

  // Funds already attached to a charge on this order (under verification) — a
  // fresh address would invite paying twice. Mirror the deposit branch + the
  // checkout page's holding screen (audit C6/C9). Re-checked inside the tx
  // below via the AWAITING-only guard, but this is the fast, friendly reject.
  const review = await prisma.payment.findFirst({ where: { orderId: order.id, status: 'MANUAL_REVIEW' }, select: { id: true } });
  if (review) {
    return NextResponse.json({ error: 'A payment for this order is being verified — no need to pay again.' }, { status: 409 });
  }

  const awaiting = await prisma.payment.findFirst({ where: { orderId: order.id, status: 'AWAITING' } });
  // The client only reaches "get a fresh address" from the expired/failed
  // recovery view, so honor it for any AWAITING NOWPayments DIRECT charge —
  // do NOT gate on the server clock. A skewed client clock (device set fast)
  // would otherwise dead-end a paying customer: the client shows "expired" and
  // offers regenerate, but the server still sees the charge live → 409 with no
  // way forward. The old address is abandoned; a late 'finished' IPN on it
  // still settles via resurrectFailed. A non-direct AWAITING charge
  // (unexpected for crypto) is left untouched.
  if (awaiting && !(awaiting.provider === 'NOWPayments' && awaiting.payAddress)) {
    return NextResponse.json({ error: 'A payment is already awaiting confirmation for this order.' }, { status: 409 });
  }
  // Re-issue needs evidence a direct charge existed for this order — repay is
  // a recovery surface, not a way to originate charges (renewals originate in
  // /api/checkout/place).
  if (!awaiting) {
    const hadDirect = await prisma.payment.findFirst({
      where: { orderId: order.id, provider: 'NOWPayments', payAddress: { not: null } },
      select: { id: true },
    });
    if (!hadDirect) return NextResponse.json({ error: 'Nothing to re-issue for this order.' }, { status: 400 });
    // The dead charge was superseded: the order was renewed another way after
    // it was opened (usually from the balance, which retires an unpaid crypto
    // renewal charge — audit MON-02). Re-issuing it would sell a second term
    // to a client who only followed the "payment window closed" recovery.
    // A new renewal starts from the order page (/api/checkout/place).
    if (!isNewOrder && await renewalChargeSuperseded(prisma, order.id)) {
      return NextResponse.json({ error: 'This order was already renewed — open the order to see its new expiry.', renewed: true }, { status: 409 });
    }
  }

  // NEW order → the original amount; renewal → the same discounted price the
  // renewal charge paths use (never client-supplied).
  const repayPricing = isNewOrder ? null : renewalPricing(order.plan, order, order.client);
  const total = isNewOrder ? Number(order.amount) : repayPricing!.total;
  // Displayed-total guard (mirrors place): pricing moved since the recovery
  // card rendered (admin edited the client discount / plan / order grant) —
  // refuse instead of re-issuing at a price the card never showed, right under
  // its "the price stays the same" copy. Cent-compare; abort-only.
  if (parse.data.expectedTotal !== undefined && Math.round(parse.data.expectedTotal * 100) !== Math.round(total * 100)) {
    return NextResponse.json({
      // `total` lets the recovery card update its displayed amount in place —
      // the client then regenerates AT the shown (current) price, no dead end.
      error: `The ${isNewOrder ? 'order' : 'renewal'} total is now ${money(total)} — pricing changed while this page was open. The amount shown has been updated; generate the address again to pay the current price.`,
      priceChanged: true,
      total,
    }, { status: 409 });
  }
  // Flat crypto floor (NP per-coin minimums are unreliable) — see CRYPTO_MIN_USD.
  // A promo plan below it accepts only the coins measured to take a payment
  // that small (np-coins.ts PROMO_COINS) — the same rule as the place route.
  if (!cryptoAmountAllowed(coin.code, total, isNewOrder && isPromoPlan(order.plan))) {
    return NextResponse.json({ error: cryptoMinCopy(total, isNewOrder && isPromoPlan(order.plan), false) }, { status: 400 });
  }

  // Peer-writer double-extend guard (renewal re-issue): if the order was renewed
  // since this recovery card loaded (a balance renewal from a top-up, or another
  // rail), minting a fresh crypto renewal charge would extend it a SECOND time at
  // settle — repay is the fourth renewal originator and lacked this guard. Fast
  // reject here before minting an NP address; the in-tx lock below is authoritative.
  if (!isNewOrder) {
    const freshExp = await prisma.order.findUnique({ where: { id: order.id }, select: { expiresAt: true } });
    if (freshExp?.expiresAt?.getTime() !== order.expiresAt?.getTime()) {
      return NextResponse.json({ error: "This order's expiry just changed — reload and renew from its current date.", renewed: true }, { status: 409 });
    }
  }

  const paymentId = await nextPaymentId();

  let npPay: NpDirectPayment;
  try {
    npPay = await npCreatePayment({
      amountUsd: total,
      payCurrency: coin.code,
      paymentId,
      description: `${isNewOrder ? `Order ${order.id}` : `Renewal of order ${order.id}`} — ${order.qty} × ${order.plan.name} (re-issued)`,
    });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message ?? 'Crypto payment processor is unavailable.' }, { status: 502 });
  }

  try {
    await prisma.$transaction(async tx => {
      // Re-check for parked funds INSIDE the tx: between the pre-check above
      // and here, an IPN can park a charge in MANUAL_REVIEW (funds detected on
      // a dead charge). Issuing a fresh address then would invite paying twice
      // (re-review C7).
      const parked = await tx.payment.findFirst({
        where: { orderId: order.id, status: 'MANUAL_REVIEW' }, select: { id: true },
      });
      if (parked) throw new Error('REPAY_REVIEW');
      // Retire the lapsed AWAITING charge FIRST (frees the partial unique index
      // slot). This also fixes the lock order: retiring locks the PAYMENT row, so
      // repay acquires payment-then-order — matching settle-payment's renewal
      // branch (payment via guardedConfirm, then order), which avoids an ABBA
      // deadlock with a concurrent settle of this same charge. Guarded update: if
      // an IPN or a concurrent repay already flipped it, count 0 → back off.
      if (awaiting) {
        const flipped = await tx.payment.updateMany({
          where: { id: awaiting.id, status: 'AWAITING' },
          data: { status: 'FAILED' },
        });
        if (flipped.count === 0) throw new Error('REPAY_RACE');
      }
      // THEN the peer-writer double-extend guard under the order row lock (renewal
      // re-issue only): refuse if the order was renewed between the fast check
      // above and here (mirrors place/route.ts + clientRenewOrder). Rolls back the
      // retirement above with the tx, so no charge is created.
      if (!isNewOrder) {
        await tx.$queryRaw`SELECT id FROM orders WHERE id = ${order.id} FOR UPDATE`;
        const lockedExp = await tx.order.findUnique({ where: { id: order.id }, select: { expiresAt: true } });
        if (lockedExp?.expiresAt?.getTime() !== order.expiresAt?.getTime()) throw new Error('REPAY_RENEWED');
      }
      await tx.payment.create({
        data: {
          id: paymentId,
          orderId: order.id,
          clientId: userId,
          provider: 'NOWPayments',
          method: 'Crypto',
          gross: total, fees: 0, net: total,
          status: 'AWAITING',
          externalRef: npPay.npPaymentId,
          payCurrency: npPay.payCurrency,
          payAmount: npPay.payAmount,
          payAddress: npPay.payAddress,
          payinExtraId: npPay.payinExtraId,
          payExpiresAt: npPay.expiresAt,
          // Renewal charge-time snapshot: cycle consumed at settle only when
          // the per-order discount priced THIS re-issued charge (review R1).
          renewalDiscountApplied: isNewOrder ? null : repayPricing!.source === 'order',
        },
      });
      if (isNewOrder) {
        // Re-arm the unpaid order — guarded so a concurrent cancel between the
        // pre-check and this tx can't be resurrected into AWAITING.
        const armed = await tx.order.updateMany({
          where: { id: order.id, status: 'NEW' },
          data: { paymentStatus: 'AWAITING' },
        });
        if (armed.count === 0) throw new Error('REPAY_RACE');
      }
      await tx.log.create({
        data: {
          actorId: userId, action: 'PAYMENT.PENDING', objectType: 'PAYMENT', objectId: paymentId,
          detail: `Re-issued crypto charge for ${order.id}${isNewOrder ? '' : ' (renewal)'} · ${money(total)} · ${npPay.payCurrency}`,
        },
      });
    });
  } catch (e: any) {
    if (e?.message === 'REPAY_REVIEW') {
      return NextResponse.json({ error: 'A payment for this order is being verified — no need to pay again.' }, { status: 409 });
    }
    if (e?.message === 'REPAY_RACE' || e?.code === 'P2002') {
      // The charge this request meant to replace is no longer awaiting. One
      // cause is a balance renewal that retired it and extended the order
      // (audit MON-02) — then "a payment is awaiting" would be false.
      if (!isNewOrder) {
        const cur = await prisma.order.findUnique({ where: { id: order.id }, select: { expiresAt: true } });
        if (cur?.expiresAt?.getTime() !== order.expiresAt?.getTime()) {
          return NextResponse.json({ error: 'This order was already renewed — open the order to see its new expiry.', renewed: true }, { status: 409 });
        }
      }
      return NextResponse.json({ error: 'A payment is already awaiting confirmation for this order.' }, { status: 409 });
    }
    if (e?.message === 'REPAY_RENEWED') {
      return NextResponse.json({ error: "This order's expiry just changed — reload and renew from its current date.", renewed: true }, { status: 409 });
    }
    if (e?.code === 'P2034') {
      // Write conflict / deadlock (self-healing) — ask the client to retry rather
      // than surfacing a 500; by then a concurrent settle has likely completed.
      return NextResponse.json({ error: 'This payment is being processed — try again in a moment.' }, { status: 409 });
    }
    throw e;
  }

  return NextResponse.json({
    ok: true,
    payment: {
      paymentId,
      payCurrency: npPay.payCurrency,
      payAmount: npPay.payAmount,
      payAddress: npPay.payAddress,
      payinExtraId: npPay.payinExtraId,
      payExpiresAt: npPay.expiresAt ? npPay.expiresAt.getTime() : null,
    },
  });
}
