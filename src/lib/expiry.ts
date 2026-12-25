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
    three belong in front of the client, so the set keeps them.
    `trial` = the order's plan is a promo plan (Trial): it cannot be renewed,
    so it is never in this set — no "Expiring" tab, chip, KPI or Renew button
    for an order whose whole term is shorter than the 7-day window. */
export function needsRenewal(status: string, expiresAt: Date | number | null | undefined, now: number, trial = false): boolean {
  if (trial || status !== 'ACTIVE') return false;
  const x = expiryInfo(expiresAt, now);
  return !!x && (x.expiringSoon || x.past);
}

/** A payment that stops a renewal of the order (lib/renewal-charge.ts payHold):
    'confirming' — money is on its way or under verification;
    'underpaid'  — a transfer arrived but for less than the charge: it will not
                   confirm by itself, the client has to complete it in Billing. */
export type PayHold = '' | 'confirming' | 'underpaid';

/** The manual Renew button: an ACTIVE order with at most 7 days left or
    already past its end date (the same reach as the set above) — unless
    `blocked`: past the end date with a payment hold, where the chip says why
    ("Confirming" / "Underpaid") and the server would refuse anyway. Past the end date the button is safe only
    because every renewal request carries the end date the client saw
    (renewalStale below). */
export function canRenewNow(status: string, expiresAt: Date | number | null | undefined, now: number, blocked = false, trial = false): boolean {
  return !blocked && needsRenewal(status, expiresAt, now, trial);
}

// ── Promo plan (Trial) ─────────────────────────────────────────────────────
// A trial runs for hours, is not renewed and has no grace. Its card counts
// minutes in the last hour, never says "Expiring" / "Due", and after the end
// offers the regular plans instead of Renew or Buy again.

/** Time label of a trial order: "3h left", "42m left", "Ending now" (the term
    is over and the 5-minute sweep has not closed it yet), "Ended 2h ago". */
export function trialExpiryLabel(status: string, x: ExpiryInfo | null): string {
  if (!x) return '';
  if (x.past) return status === 'ACTIVE' ? 'Ending now' : x.label.replace(/^Expired/, 'Ended');
  if (x.msLeft < HOUR_MS) return `${Math.max(1, Math.floor(x.msLeft / 60_000))}m left`;
  return x.label;
}

/** Where an ended trial sends the client. */
export const TRIAL_NEXT_HREF = '/catalog';
export const TRIAL_NEXT_LABEL = 'Browse plans';

const HOLD_LABEL = { confirming: 'Payment confirming', underpaid: 'Payment incomplete' } as const;

/** Day label for an order card. An ACTIVE order past its end date is not
    "expired" (its proxies work): "Due 5h ago", or the state of the payment
    that is covering it. */
export function expiryLabel(status: string, x: ExpiryInfo | null, hold: PayHold = ''): string {
  if (!x) return '';
  if (status === 'ACTIVE' && x.past) return hold ? HOLD_LABEL[hold] : x.label.replace(/^Expired/, 'Due');
  return x.label;
}

/** Colour of that label and of the dashboard dot: a payment on its way is not an alarm. */
export function expiryTone(x: ExpiryInfo | null, hold: PayHold = ''): ExpiryInfo['tone'] {
  if (!x) return '';
  return x.past && hold ? 'warning' : x.tone;
}

/** Chip for an order in the renewal set. */
export function renewalChip(x: ExpiryInfo | null, hold: PayHold = ''): { text: string; tone: string } {
  if (x?.past) return hold === 'confirming' ? { text: 'Confirming', tone: 'warning' } : hold === 'underpaid' ? { text: 'Underpaid', tone: 'warning' } : { text: 'Past due', tone: 'danger' };
  return { text: 'Expiring', tone: x?.tone || 'warning' };
}

// ── "Already renewed" guard ────────────────────────────────────────────────
// A renewal request says which end date the client was looking at. If the
// order's end date is different now, something else renewed (or changed) it in
// between — auto-renew right after a top-up, the sweep's retry, another tab,
// an admin — and paying again would buy a SECOND term the client did not ask
// for. The request is refused and nothing is charged.

/** undefined = the caller sent no expectation (old link / old client): no check. */
export function renewalStale(expectedMs: number | null | undefined, current: Date | null | undefined): boolean {
  if (expectedMs === undefined) return false;
  return (current ? current.getTime() : null) !== expectedMs;
}

/** `exp` URL parameter → expected end date in ms, or undefined when absent/garbage. */
export function parseExpectedExpiry(raw: string | undefined): number | undefined {
  if (!raw || !/^\d{1,16}$/.test(raw)) return undefined;
  return Number(raw);
}

export const RENEWAL_STALE_COPY = (orderId: string, endsAt: string | null) =>
  `Order ${orderId} has changed since this page was opened${endsAt ? ` — it now ends on ${endsAt}` : ''}. It may already have been renewed. This request charged nothing.`;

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
