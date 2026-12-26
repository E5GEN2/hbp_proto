import { Suspense } from 'react';
import { prisma } from '@/lib/prisma';
import { safeReturn } from '@/lib/safe-return';
import { planOpenToClients } from '@/lib/checkout-policy';
import { registerOrderLine } from '@/lib/register-order-line';
import { RegisterForm } from './RegisterForm';

export const dynamic = 'force-dynamic';

// What the visitor is about to buy, read from the checkout ?return link, so a
// visitor sent here from an ad or the Telegram bot sees the offer above the
// form. Term and price come from the plan itself (the same plan the checkout
// will open), never from text in the code; no line when the plan is not on sale.
async function orderLine(ret: string | null): Promise<string | null> {
  if (!ret || !ret.startsWith('/checkout')) return null;
  const q = new URLSearchParams(ret.split('?')[1] ?? '');
  const planId = q.get('plan'), days = Number(q.get('duration'));
  if (!planId && !(Number.isInteger(days) && days > 0)) return null;
  try {
    const live = (await prisma.catalogItem.findMany({ where: { kind: 'REGION', enabled: true }, select: { value: true } })).map(r => r.value);
    if (planId) {
      const plan = await prisma.plan.findFirst({ where: { id: planId.slice(0, 64), promo: true } });
      if (!plan || !planOpenToClients(plan, new Set(live))) return null;
      return registerOrderLine({ promo: true, termHours: plan.termHours, durationDays: plan.durationDays, price: Number(plan.price) });
    }
    // The same plans the checkout lists for this duration: on sale, in a live
    // location; the link's own ?location= when it names a live one, else the
    // cheapest (the checkout opens on that one).
    const location = q.get('location');
    const plan = await prisma.plan.findFirst({
      where: { durationDays: days, active: true, visibility: 'PUBLIC', deletedAt: null, promo: false, region: location && live.includes(location) ? location : { in: live } },
      orderBy: { price: 'asc' },
    });
    return plan ? registerOrderLine({ promo: false, termHours: null, durationDays: plan.durationDays, price: Number(plan.price) }) : null;
  } catch { return null; } // the form must open even when this read fails
}

export default async function RegisterPage(props: { searchParams: Promise<{ return?: string | string[] }> }) {
  const sp = await props.searchParams;
  const raw = Array.isArray(sp.return) ? sp.return[0] : sp.return;
  const line = await orderLine(safeReturn(raw ?? null) ?? null);
  return (
    <Suspense fallback={<div className="auth-card">Loading…</div>}>
      <RegisterForm orderLine={line} />
    </Suspense>
  );
}
