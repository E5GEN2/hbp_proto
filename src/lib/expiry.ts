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
  /** Whole units, rounded down: "5d left", "1d 6h left", "7h left", "<1h left"; past: "Expired 3h ago", "Expired 2d ago". */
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
  // Never overstated: whole units rounded DOWN ("47 h" must not read "2d left"),
  // with the hours kept while under two days.
  const d = Math.floor(msLeft / DAY_MS), h = Math.floor((msLeft % DAY_MS) / HOUR_MS);
  const label = msLeft < HOUR_MS ? '<1h left' : d === 0 ? `${h}h left` : d === 1 && h > 0 ? `1d ${h}h left` : `${d}d left`;
  return {
    msLeft, daysLeft, past: false,
    expiringSoon: msLeft <= EXPIRING_WINDOW_MS,
    tone: daysLeft <= 2 ? 'danger' : daysLeft <= 5 ? 'warning' : '',
    label,
  };
}

/** The set behind the Expiring tab, the chip, and the dashboard KPI and list:
    an ACTIVE order with at most 7 days left — or already past its end date.
    An order is ACTIVE past its end in three cases: its auto-renew charge
    failed and it runs in the grace window; a crypto renewal payment is being
    confirmed; or the sweep (every 5 minutes) has not processed it yet. All
    three belong in front of the client, so the set keeps them. */
export function needsRenewal(status: string, expiresAt: Date | number | null | undefined, now: number): boolean {
  if (status !== 'ACTIVE') return false;
  const x = expiryInfo(expiresAt, now);
  return !!x && (x.expiringSoon || x.past);
}

/** The manual Renew button: ACTIVE, not ended yet, at most 7 days left (the
    same window on the list and on the order page). NOT offered past the end
    date: there the auto-renew retry (sweep, and at once after a deposit) is
    the renewal path, and a manual renewal next to it can charge a second
    term. Offering it needs the checkout to detect "already renewed" first. */
export function canRenewNow(status: string, expiresAt: Date | number | null | undefined, now: number): boolean {
  return status === 'ACTIVE' && !!expiryInfo(expiresAt, now)?.expiringSoon;
}

/** Day label for an order card. An ACTIVE order past its end date is not
    "expired" (its proxies work): it reads "Due 5h ago". */
export function expiryLabel(status: string, x: ExpiryInfo | null): string {
  if (!x) return '';
  return status === 'ACTIVE' && x.past ? x.label.replace(/^Expired/, 'Due') : x.label;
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
