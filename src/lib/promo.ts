// Pure rules of the promo plan (Trial — e.g. 1 hour for $1). Owner decisions
// 2026-12-25:
//   · one purchase per account, per promo plan;
//   · one proxy per purchase;
//   · no renewal, no auto-renew, no grace — at the end of the term the order
//     expires and its proxy is released on the same sweep run;
//   · at most ONE promo plan is active at a time (it drives the site banner).
// The term itself lives in lib/plan-term.ts. No prisma here — the place route,
// the transitions and the tests all import this file.

import { isPromoPlan, PROMO_MAX_TERM_HOURS, termLabel, type TermPlan } from './plan-term';

export const PROMO_HEADLINE_MAX = 80;

// What the admin form sends for the promo part of a plan.
export type PromoInput = {
  promo: boolean;
  termHours: number | null | undefined;
  promoHeadline?: string | null;
};

/** Why this plan input is not a valid promo plan, or null when it is fine. */
export function promoInputError(input: PromoInput & { price: number }): string | null {
  if (!input.promo) return null;
  const h = input.termHours;
  if (h == null || !Number.isInteger(h) || h < 1 || h > PROMO_MAX_TERM_HOURS) {
    return `A promo plan needs a term of 1 to ${PROMO_MAX_TERM_HOURS} whole hours`;
  }
  if (!(input.price > 0)) return 'A promo plan needs a price above $0';
  if ((input.promoHeadline ?? '').trim().length > PROMO_HEADLINE_MAX) {
    return `Banner text is too long — ${PROMO_HEADLINE_MAX} characters at most`;
  }
  return null;
}

// The plan columns a promo plan does not choose. The server writes these on
// every create/update of a promo plan, whatever the form sent: a trial is
// never renewed (by hand or automatically) and is not sold in days.
export const PROMO_FORCED_FIELDS = {
  durationDays: 0,
  renewalAllowed: false,
  autoRenewDefault: false,
  renewalDiscountPct: 0,
  preRenewalReminderHours: 0,
} as const;

// ── One purchase per account ───────────────────────────────────────────────
// An order of this promo plan counts as "used" unless it was cancelled before
// it ever activated (an abandoned crypto charge, a cancelled unpaid order).
// An activated-then-cancelled or refunded trial still counts: the proxy was
// handed over.
export function promoOrderCountsAsUsed(o: { status: string; activatedAt: Date | null }): boolean {
  return !(o.status === 'CANCELLED' && o.activatedAt == null);
}

/** Prisma where-shape of promoOrderCountsAsUsed for one client and plan. */
export function promoUsedWhere(clientId: string, planId: string) {
  return { clientId, planId, NOT: { status: 'CANCELLED' as const, activatedAt: null } };
}

// ── When the banner leaves a client (owner decision 2026-12-26) ─────────────
// The banner has no close button. A signed-in client stops seeing it when:
//   1. the plan is switched off (promoBannerVisible), or
//   2. the client used the trial (promoUsedWhere), or
//   3. the client bought any other plan (promoOtherPlanWhere).
// "Bought" = the order was paid: it reached provisioning or later. An order
// that still waits for payment, or was cancelled before payment, is not a
// purchase.
const BOUGHT_STATUSES = ['PROVISIONING', 'ACTIVE', 'SUSPENDED', 'EXPIRED', 'PENDING_RENEWAL'] as const;
export function orderCountsAsBought(o: { status: string; activatedAt: Date | null }): boolean {
  return o.activatedAt != null || (BOUGHT_STATUSES as readonly string[]).includes(o.status);
}
/** Prisma where-shape of orderCountsAsBought for one client's orders of every
 *  plan except the promo plan. */
export function promoOtherPlanWhere(clientId: string, promoPlanId: string) {
  return { clientId, planId: { not: promoPlanId }, OR: [{ activatedAt: { not: null } }, { status: { in: [...BOUGHT_STATUSES] } }] };
}

export const PROMO_USED_COPY = 'This trial is limited to one per account, and it has already been used on this account. Choose a regular plan to continue.';
export const PROMO_QTY_COPY = 'A trial is one proxy — the quantity cannot be changed.';

/** A promo purchase is always one proxy. */
export function promoQtyOk(qty: number): boolean {
  return qty === 1;
}

// ── Banner / checkout wording ──────────────────────────────────────────────
/** Default banner sentence when the admin left "Banner text" empty. The price
 *  is rendered separately (gold), so it is not part of this string. */
export function promoHeadlineText(plan: TermPlan & { promoHeadline?: string | null }): string {
  const custom = (plan.promoHeadline ?? '').trim();
  if (custom) return custom;
  return `Try a 5G mobile proxy for ${termLabel(plan)}`;
}

// ── Site banner (pure part; the query lives in lib/promo-banner.ts) ─────────
/** What every banner surface shows. One source, so the public rail, the auth
 *  rail and the portal bar always name the offer the same way. */
export type ActivePromo = {
  planId: string;
  text: string;       // sentence without the price, e.g. "Try a 5G mobile proxy for 1 hour"
  price: string;      // formatted, e.g. "$1"
  termLabel: string;  // "1 hour"
};

/** The banner is shown only while the offer can really be bought: plan active,
 *  public, not deleted, in an enabled location, not marked sold out, and with
 *  a free seat. So it appears on activation and disappears on disable or
 *  sell-out with no separate switch. */
export function promoBannerVisible(
  plan: { promo: boolean; active: boolean; deletedAt: Date | null; visibility: string; region: string; availableQuota: number; capacityState?: string | null },
  liveRegions: ReadonlySet<string>,
  heldSeats: number,
): boolean {
  return plan.promo && plan.active && !plan.deletedAt && plan.visibility === 'PUBLIC'
    && liveRegions.has(plan.region) && plan.capacityState !== 'SOLD_OUT'
    && plan.availableQuota - heldSeats > 0;
}

export const promoCheckoutPath = (planId: string) => `/checkout?plan=${encodeURIComponent(planId)}`;
/** Signed-out visitors go through the existing return-aware sign-in flow. */
export const promoGuestHref = (planId: string, page: '/login' | '/register' = '/login') =>
  `${page}?return=${encodeURIComponent(promoCheckoutPath(planId))}`;

const escHtml = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The public-site rail (landing, Plans section under the cards). Markup only — styles are `.promo-rail*` in
 *  globals.css. No close button (owner decision 2026-12-26): the rail leaves
 *  only when the offer does. */
export function renderPromoRailHtml(p: ActivePromo): string {
  const id = escHtml(p.planId);
  return (
    `<div class="promo-rail promo-rail--plans" data-promo-rail="${id}" role="region" aria-label="Trial offer">` +
    `<span class="promo-rail__tag">Trial</span>` +
    `<span class="promo-rail__text"><span class="promo-rail__long">${escHtml(p.text)}</span><span class="promo-rail__short">${escHtml(p.termLabel)}</span></span>` +
    `<b class="promo-rail__price">— ${escHtml(p.price)}</b>` +
    `<a class="promo-rail__cta" href="${escHtml(promoGuestHref(p.planId))}"><span class="promo-rail__long">Start trial</span><span class="promo-rail__short">Start</span> <span class="arr">→</span></a>` +
    `</div>`
  );
}

export { isPromoPlan };
