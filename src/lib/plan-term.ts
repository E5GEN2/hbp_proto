// The ONE place that turns a plan into a term (promo plan PR, 2026-12-25).
// A normal plan is sold in whole days (Plan.durationDays). A promo plan
// (Plan.promo, e.g. "Trial — 1 hour for $1") is sold in hours (Plan.termHours)
// and stores durationDays = 0. Every expiry calculation and every client-facing
// plan label goes through this file, so a promo plan can never be given a
// zero-length term or be called "0 days".
// Pure — no prisma, no server-only imports (client components use the labels).

import { durationLabel, planDisplayName } from './catalog';

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

/** Longest promo term the admin form accepts (3 days). */
export const PROMO_MAX_TERM_HOURS = 72;

export type TermPlan = {
  durationDays: number;
  promo?: boolean | null;
  termHours?: number | null;
};

export function isPromoPlan(plan: { promo?: boolean | null } | null | undefined): boolean {
  return !!plan?.promo;
}

/** Length of one term in milliseconds. Throws on a plan with no term: a paid
 *  order must never be activated with a term that ends at once. */
export function planTermMs(plan: TermPlan): number {
  const ms = isPromoPlan(plan)
    ? (plan.termHours ?? 0) * HOUR_MS
    : plan.durationDays * DAY_MS;
  if (!Number.isFinite(ms) || ms <= 0) throw new Error('This plan has no term set — contact support');
  return ms;
}

/** The term in whole hours for any plan (a trial: its hours; a day plan: days × 24). */
export function planTermHours(plan: TermPlan): number {
  return isPromoPlan(plan) ? (plan.termHours ?? 0) : plan.durationDays * 24;
}

/** "1 hour" / "3 hours" for a promo plan; the day label ("30 days") otherwise. */
export function termLabel(plan: TermPlan): string {
  if (isPromoPlan(plan)) {
    const h = plan.termHours ?? 0;
    return h === 1 ? '1 hour' : `${h} hours`;
  }
  return durationLabel(plan.durationDays);
}

/** Client-facing plan name: "Trial · 1 hour" / "30 days · Mobile". The
 *  internal Plan.name stays admin-only (catalog.planDisplayName canon). */
export function planTitle(plan: TermPlan): string {
  return isPromoPlan(plan) ? `Trial · ${termLabel(plan)}` : planDisplayName(plan.durationDays);
}

/** Short admin form of the term: "1h" / "30d" (logs, option labels). */
export function termShort(plan: TermPlan): string {
  return isPromoPlan(plan) ? `${plan.termHours ?? 0}h` : `${plan.durationDays}d`;
}
