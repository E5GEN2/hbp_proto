// One rule for "how long until this order ends" in the client portal (audit
// CLI-03). The Orders list rounded, the order and proxy pages rounded up, and
// the dashboard had no lower bound — so with under 12 hours left the list
// dropped the Renew button and showed the chip "Active", and day counts
// differed by one between pages. Every client page now reads this. Pure.

export const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** An ACTIVE order is "expiring soon" in its last 7 days. */
export const EXPIRING_WINDOW_MS = 7 * DAY_MS;

export type ExpiryInfo = {
  /** Exact time left; zero or negative once the end date has passed. */
  msLeft: number;
  /** Whole days left, rounded UP (1 during the whole last day); ≤ 0 once past. */
  daysLeft: number;
  /** Not ended yet and at most 7 days left — the Expiring tab, chip, KPI and Renew button. */
  expiringSoon: boolean;
  /** The end date has passed. */
  past: boolean;
  /** '', 'warning' (≤ 5 days) or 'danger' (≤ 2 days, or past). */
  tone: '' | 'warning' | 'danger';
  /** "5d left"; in the last day whole hours, rounded down: "7h left", "<1h left"; past: "Expired 3h ago", "Expired 2d ago". */
  label: string;
};

export function expiryInfo(expiresAt: Date | number | null | undefined, now: number): ExpiryInfo | null {
  if (expiresAt == null) return null;
  const msLeft = (typeof expiresAt === 'number' ? expiresAt : expiresAt.getTime()) - now;
  if (!Number.isFinite(msLeft)) return null;
  if (msLeft <= 0) {
    const ago = -msLeft;
    const label = ago < HOUR_MS ? 'Expired <1h ago' : ago < DAY_MS ? `Expired ${Math.floor(ago / HOUR_MS)}h ago` : `Expired ${Math.floor(ago / DAY_MS)}d ago`;
    return { msLeft, daysLeft: Math.ceil(msLeft / DAY_MS) || 0, expiringSoon: false, past: true, tone: 'danger', label };
  }
  const daysLeft = Math.ceil(msLeft / DAY_MS);
  // In the last day a day count would read "1d left" for 20 minutes and for
  // 23 hours alike; hours say when to act.
  const label = msLeft < HOUR_MS ? '<1h left' : msLeft < DAY_MS ? `${Math.floor(msLeft / HOUR_MS)}h left` : `${daysLeft}d left`;
  return {
    msLeft, daysLeft, past: false,
    expiringSoon: msLeft <= EXPIRING_WINDOW_MS,
    tone: daysLeft <= 2 ? 'danger' : daysLeft <= 5 ? 'warning' : '',
    label,
  };
}

/** The Expiring tab, the chip, the dashboard KPI and list, and the Renew
    button share this: an ACTIVE order with at most 7 days left — or already
    past its end date. An order stays ACTIVE past its end only inside the
    auto-renew grace window (the charge failed, the proxies still work); that
    is the most urgent case, and the server accepts a renewal for it, so it
    must be flagged and renewable, not dropped as "not expiring". */
export function needsRenewal(status: string, expiresAt: Date | number | null | undefined, now: number): boolean {
  if (status !== 'ACTIVE') return false;
  const x = expiryInfo(expiresAt, now);
  return !!x && (x.expiringSoon || x.past);
}

/** Day label for an order card. An ACTIVE order past its end date is not
    "expired" (its proxies work): it reads "Renewal overdue". */
export function expiryLabel(status: string, x: ExpiryInfo | null): string {
  if (!x) return '';
  return status === 'ACTIVE' && x.past ? 'Renewal overdue' : x.label;
}

// ── Dashboard "Recent activity" facts (audit CLI-02) ───────────────────────

/** When an order was paid: its first confirmed payment — not the placement
    time (a crypto order can be paid days after it was placed). Falls back to
    the placement time when no payment carries a confirmation (comp orders). */
export function orderPaidAt(createdAt: Date, payments: { confirmedAt: Date | null }[]): Date {
  let first: Date | null = null;
  for (const p of payments) if (p.confirmedAt && (!first || p.confirmedAt.getTime() < first.getTime())) first = p.confirmedAt;
  return first ?? createdAt;
}

/** Refund line. No destination: a refund is returned outside the portal and is
    never credited to the balance, so "returned to Balance" was false. */
export function refundDetail(amount: string): string {
  return `${amount} refunded.`;
}
