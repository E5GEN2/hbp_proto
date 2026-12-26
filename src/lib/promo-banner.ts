// The one source of the trial banner (public rail, auth rail, portal bar).
// Server-only: reads the active promo plan. Pure rules live in lib/promo.ts.
import { prisma } from './prisma';
import { allocatedByPlan } from './plan-availability';
import { promoBannerVisible, promoHeadlineText, promoUsedWhere, promoOtherPlanWhere, type ActivePromo } from './promo';
import { termLabel } from './plan-term';
import { money } from './money';

/** The active promo plan as a banner, or null when there is none to sell.
 *  Never throws: a banner must not break the landing or the sign-in page. */
export async function getActivePromo(): Promise<ActivePromo | null> {
  try {
    // "Only one active promo plan" is enforced on write (transitions.ts + a
    // partial unique index), so findFirst is the plan.
    const plan = await prisma.plan.findFirst({
      where: { promo: true, active: true, deletedAt: null, visibility: 'PUBLIC' },
      orderBy: { createdAt: 'desc' },
    });
    if (!plan) return null;
    const [regions, held] = await Promise.all([
      prisma.catalogItem.findMany({ where: { kind: 'REGION', enabled: true }, select: { value: true } }),
      allocatedByPlan([plan.id]),
    ]);
    if (!promoBannerVisible(plan, new Set(regions.map(r => r.value)), held.get(plan.id) ?? 0)) return null;
    return { planId: plan.id, text: promoHeadlineText(plan), price: money(Number(plan.price)), termLabel: termLabel(plan) };
  } catch (err) {
    console.error('[promo-banner] lookup failed', err);
    return null;
  }
}

/** The banner for ONE signed-in client: null once the client has used the
 *  trial (same rule as the purchase check — lib/promo.ts promoUsedWhere) or
 *  has bought any other plan (promoOtherPlanWhere). */
export async function getPromoForClient(clientId: string): Promise<ActivePromo | null> {
  const promo = await getActivePromo();
  if (!promo) return null;
  try {
    const gone = await prisma.order.findFirst({
      where: { OR: [promoUsedWhere(clientId, promo.planId), promoOtherPlanWhere(clientId, promo.planId)] },
      select: { id: true },
    });
    return gone ? null : promo;
  } catch (err) {
    console.error('[promo-banner] client check failed', err);
    return null;
  }
}
