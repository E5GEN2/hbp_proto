// The "Your order" line above the sign-up form. Pure, so it unit-tests standalone.
import { termLabel } from './plan-term';

const usd = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

export function registerOrderLine(plan: { promo: boolean; termHours: number | null; durationDays: number; price: number }): string | null {
  if (!(plan.price > 0)) return null;
  const term = termLabel(plan);
  return plan.promo
    ? `${term} of a dedicated US 5G mobile proxy — ${usd(plan.price)}`
    : `Dedicated US 5G mobile proxy, ${term} — ${usd(plan.price)}`;
}
