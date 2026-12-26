import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { botAuthorized, botOnlyPlan } from '@/lib/bot-api';
import { planOpenToClients } from '@/lib/checkout-policy';
import { isPromoPlan } from '@/lib/promo';
import { planTermHours, termLabel } from '@/lib/plan-term';
import { npEnabled, NP_COINS } from '@/lib/nowpayments';
import { promoCoins, CRYPTO_MIN_USD } from '@/lib/np-coins';

export const dynamic = 'force-dynamic';

// Plans the bot may sell (the same rule the checkout page lists by), each with
// free seats and the coins its price can be paid with.
export async function GET(req: Request) {
  if (!botAuthorized(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const [plans, regions, alloc] = await Promise.all([
    prisma.plan.findMany({ where: { active: true, deletedAt: null }, orderBy: { price: 'asc' } }),
    prisma.catalogItem.findMany({ where: { kind: 'REGION', enabled: true }, select: { value: true } }),
    prisma.order.groupBy({ by: ['planId'], _sum: { qty: true }, where: { status: { in: ['ACTIVE', 'PROVISIONING', 'SUSPENDED', 'NEW', 'PENDING_RENEWAL'] } } }),
  ]);
  const live = new Set(regions.map(r => r.value));
  const used = new Map(alloc.map(a => [a.planId, a._sum.qty ?? 0]));
  const coinsFor = (price: number, promo: boolean) =>
    !npEnabled() ? [] : (promo ? promoCoins(price) : price >= CRYPTO_MIN_USD ? NP_COINS : []).map(c => ({ code: c.code, label: c.label, network: c.network, memo: !!c.memo }));
  return NextResponse.json({
    plans: plans.filter(p => planOpenToClients(p, live) || botOnlyPlan(p)).map(p => {
      const price = Number(p.price), promo = isPromoPlan(p);
      return {
        id: p.id, name: p.name, price, durationDays: p.durationDays, termHours: planTermHours(p), term: termLabel(p), region: p.region, carrier: p.carrier,
        promo, botOnly: botOnlyPlan(p), free: Math.max(0, p.availableQuota - (used.get(p.id) ?? 0)), coins: coinsFor(price, promo),
      };
    }),
  });
}
