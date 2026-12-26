import { NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { botAuthorized, botClient } from '@/lib/bot-api';
import { placeOrderForUser } from '@/lib/checkout-place';
import { clientCancelNewOrder } from '@/lib/transitions';
import { repeatOrderAction, deadTrialOrder } from '@/lib/bot-order-rules';
import { npCoin } from '@/lib/nowpayments';
import { cryptoAmountAllowed, cryptoMinCopy } from '@/lib/np-coins';
import { isPromoPlan } from '@/lib/promo';

export const dynamic = 'force-dynamic';

const Schema = z.object({
  telegramId: z.string().regex(/^\d{3,20}$/),
  name: z.string().max(120).default(''),
  username: z.string().max(64).nullish(),
  src: z.string().max(64).nullish(),
  planId: z.string().max(64),
  qty: z.number().int().min(1).max(20).default(1),
  coin: z.string().max(16),
});

// Place a crypto order for a Telegram buyer and return the pay details
// (address, amount, expiry). Same purchase code path as the portal checkout:
// prices, capacity, the one-trial-per-account rule and NOWPayments settlement
// (IPN → settle-payment → auto-provision) are all unchanged.
export async function POST(req: Request) {
  if (!botAuthorized(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const parse = Schema.safeParse(await req.json().catch(() => null));
  if (!parse.success) return NextResponse.json({ error: parse.error.issues[0]?.message ?? 'Bad input' }, { status: 400 });
  const b = parse.data;

  const user = await botClient({ telegramId: b.telegramId, name: b.name, username: b.username, src: b.src });
  if (user.status !== 'ACTIVE' || user.blockedAt) return NextResponse.json({ error: 'This account cannot place orders — contact support.' }, { status: 403 });

  // Refuse an unusable coin BEFORE the replace-unpaid step below, so asking
  // for a coin the amount is too small for never cancels a good order.
  const plan = await prisma.plan.findUnique({ where: { id: b.planId } });
  if (!plan) return NextResponse.json({ error: 'Plan unavailable' }, { status: 400 });
  const total = Number(plan.price) * b.qty, promo = isPromoPlan(plan);
  if (!npCoin(b.coin) || !cryptoAmountAllowed(b.coin, total, promo)) {
    return NextResponse.json({ error: npCoin(b.coin) ? cryptoMinCopy(total, promo) : 'Unknown coin.' }, { status: 400 });
  }

  const body = { planId: b.planId, qty: b.qty, autoExtend: false, paymentMethod: 'crypto', payCoin: b.coin };
  let res = await placeOrderForUser(user.id, body, { bot: true });
  if (res.status === 409) {
    const j = await res.clone().json().catch(() => ({} as any));
    if (j?.orderId && !j?.promoUsed) {
      // One unpaid order per plan, and the buyer asked again. The charge that
      // exists is answered again whenever it can still be paid: its address
      // is the one the buyer already has, so coins sent to it (and not yet
      // reported by the processor) land on a live order. It is replaced only
      // when it is dead, or the buyer asked for another coin or quantity.
      const [order, pay] = await Promise.all([
        prisma.order.findUnique({ where: { id: j.orderId }, select: { qty: true, clientId: true } }),
        prisma.payment.findFirst({ where: { orderId: j.orderId, status: 'AWAITING' }, orderBy: { createdAt: 'desc' } }),
      ]);
      if (order && order.clientId === user.id && repeatOrderAction(pay, order, { coin: b.coin, qty: b.qty }, new Date()) === 'resume') {
        return NextResponse.json({ ok: true, orderId: j.orderId, resumed: true, payment: panel(pay!), userId: user.id });
      }
      try { await clientCancelNewOrder({ orderId: j.orderId, clientId: user.id }); }
      catch (e: any) { return NextResponse.json({ error: e?.message ?? 'Could not replace the unpaid order.' }, { status: 409 }); }
      res = await placeOrderForUser(user.id, body, { bot: true });
    } else if (j?.orderId && j?.promoUsed) {
      // "Trial already used" for an order that never started and that no
      // money can be on (its charge failed or expired): cleared, so the buyer
      // is not locked out until the sweep cancels it.
      const order = await prisma.order.findUnique({
        where: { id: j.orderId },
        select: { clientId: true, status: true, activatedAt: true, payments: { select: { status: true, npStatus: true } } },
      });
      if (order && order.clientId === user.id && deadTrialOrder(order)) {
        try {
          await clientCancelNewOrder({ orderId: j.orderId, clientId: user.id });
          res = await placeOrderForUser(user.id, body, { bot: true });
        } catch { /* keep the first answer */ }
      }
    }
  }
  const out = await res.json().catch(() => ({}));
  return NextResponse.json({ ...out, userId: user.id }, { status: res.status });
}

function panel(p: { id: string; payCurrency: string | null; payAmount: any; payAddress: string | null; payinExtraId: string | null; payExpiresAt: Date | null }) {
  return {
    paymentId: p.id, payCurrency: p.payCurrency,
    // The exact decimal text, as the first answer gives it (never a rounded
    // number or exponent form): the buyer copies this amount.
    payAmount: p.payAmount == null ? null : (typeof p.payAmount?.toFixed === 'function' ? p.payAmount.toFixed() : String(p.payAmount)),
    payAddress: p.payAddress, payinExtraId: p.payinExtraId, payExpiresAt: p.payExpiresAt ? p.payExpiresAt.getTime() : null,
  };
}
