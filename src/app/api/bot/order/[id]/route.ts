import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { botAuthorized, botEmail } from '@/lib/bot-api';
import { planTermHours, termLabel } from '@/lib/plan-term';

export const dynamic = 'force-dynamic';

// Order state for the bot: payment progress, and once the order is ACTIVE the
// live proxies' credentials (the same fields the portal's Proxies page shows).
// Only the Telegram user who owns the order can read it.
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!botAuthorized(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { id } = await ctx.params;
  const tg = new URL(req.url).searchParams.get('telegramId') ?? '';
  if (!/^\d{3,20}$/.test(tg)) return NextResponse.json({ error: 'telegramId required' }, { status: 400 });
  const user = await prisma.user.findUnique({ where: { email: botEmail(tg) }, select: { id: true } });
  const order = user && await prisma.order.findUnique({
    where: { id },
    include: {
      plan: { select: { name: true, durationDays: true, termHours: true, promo: true, region: true, carrier: true } },
      payments: { orderBy: { createdAt: 'desc' }, take: 1 },
      assignments: { where: { releasedAt: null }, include: { proxy: true } },
    },
  });
  if (!order || order.clientId !== user!.id) return NextResponse.json({ error: 'Order not found' }, { status: 404 });
  const p = order.payments[0];
  const live = order.status === 'ACTIVE';
  return NextResponse.json({
    orderId: order.id, status: order.status, paymentStatus: order.paymentStatus,
    amount: Number(order.amount), qty: order.qty,
    // A trial has durationDays 0: its length is in hours (termHours) and in words (term).
    plan: { name: order.plan.name, durationDays: order.plan.durationDays, termHours: planTermHours(order.plan), term: termLabel(order.plan), region: order.plan.region, carrier: order.plan.carrier },
    expiresAt: order.expiresAt ? order.expiresAt.getTime() : null,
    payment: p ? {
      paymentId: p.id, status: p.status, npStatus: p.npStatus, payCurrency: p.payCurrency,
      payAmount: p.payAmount == null ? null : Number(p.payAmount), payAddress: p.payAddress,
      payinExtraId: p.payinExtraId, payExpiresAt: p.payExpiresAt ? p.payExpiresAt.getTime() : null,
    } : null,
    proxies: live ? order.assignments.filter(a => !a.suspendedAt).map(a => ({
      id: a.proxy.id, ip: a.proxy.ip, port: a.proxy.port, username: a.proxy.username, password: a.proxy.password,
      rotationUrl: a.proxy.rotationUrl ?? null, carrier: a.proxy.carrier, region: a.proxy.region, city: a.proxy.city,
    })) : [],
  });
}
