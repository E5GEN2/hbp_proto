// Sign-in and sign-up abuse rules that do not depend on the source IP.
//
// Why (probe of 2026-12-13): one actor created 20 accounts in 16 minutes and
// sent 40+ wrong passwords at two accounts, each request from a different
// residential IP. Every limit the portal had was keyed by IP, so none of them
// fired. The rules here key on the ACCOUNT and on the SITE instead.
//
// Pure — no DB, no clock, no env — so scripts/test-abuse-guard.ts covers it.

// ── Sign-up: addresses that can never receive the verification email ──────
// RFC 2606 / RFC 6761 reserve these names for documentation and testing; no
// mailbox exists behind them. Disposable-mail providers are deliberately NOT
// listed: real paying clients use them, and email verification already proves
// the mailbox works.
const RESERVED_DOMAINS = ['example.com', 'example.net', 'example.org'];
const RESERVED_TLDS = ['test', 'example', 'invalid', 'localhost', 'local'];

export function isUndeliverableEmail(email: string): boolean {
  const domain = (email.split('@').pop() ?? '').trim().toLowerCase().replace(/\.$/, '');
  if (!domain || !domain.includes('.')) return true;
  if (RESERVED_DOMAINS.some(d => domain === d || domain.endsWith('.' + d))) return true;
  return RESERVED_TLDS.includes(domain.split('.').pop() ?? '');
}

// ── Sign-in: per-account limits ───────────────────────────────────────────
// Two tiers, both applied only to an address that has never signed in to the
// account (see knownIpPrefix): the owner on their usual network is never
// slowed down. An owner on a NEW network can be held while somebody else is
// guessing; the way out is a password reset, which proves the mailbox and
// makes the address it was completed from known at once. That is why both
// tiers are off when email is not configured — there would be no way out.
// A completed reset also revokes what was known before it: a person who once
// signed in with a stolen password does not stay exempt.
//   • LOGIN_ACCT_MAX attempts per LOGIN_ACCT_WINDOW_MS, counted in memory
//     before the password check, so a parallel burst cannot overshoot it;
//   • LOGIN_ACCT_DAY_MAX wrong passwords per 24 h, counted from the
//     AUTH.LOGIN_FAILED log rows, so a slow drip and a redeploy do not reset
//     it. A completed password reset starts the count again.
export const LOGIN_ACCT_MAX = 10;
export const LOGIN_ACCT_WINDOW_MS = 15 * 60_000;
export const LOGIN_ACCT_DAY_MAX = 30;
export const LOGIN_ACCT_DAY_MS = 24 * 3_600_000;
// How far back a successful sign-in still makes an address "known".
export const KNOWN_IP_MS = 90 * 86_400_000;

export const AUTH_LOGIN_THROTTLED = 'AUTH.LOGIN_THROTTLED';
export const RESET_DETAIL_PREFIX = 'Password reset via email link';

/** Trimmed and lower-cased, so the text written to a log row and the text
    searched for later are the same whatever case the edge sends. */
export function normalizeIp(ip: string | null | undefined): string {
  return (ip ?? '').trim().toLowerCase();
}

/** AUTH.PASSWORD_RESET row. The address is followed by ' ·' so the pattern
    from knownIpPrefix (an IPv4 address closed with a space) matches it. */
export function resetDetail(ip: string): string {
  const v = normalizeIp(ip);
  return knownIpPrefix(v) ? `${RESET_DETAIL_PREFIX} from ${v} · this address may sign in` : RESET_DETAIL_PREFIX;
}

/** Bucket key of the per-IP sign-in limiter. Uses the same unit as the
    known-address rule (IPv6: the /64), so a source that changes only the
    host half of its address stays in one bucket. */
export function loginIpKey(ip: string): string {
  const v = normalizeIp(ip);
  return `login:ip:${(knownIpPrefix(v) ?? v).trim() || 'unknown'}`;
}

/** Bucket key of the per-account burst tier. Keyed on the address typed, not
    on the user row, so a registered and an unregistered email are refused
    alike after the same number of attempts. */
export function loginAccountKey(email: string): string {
  return `login:acct:${email.trim().toLowerCase().slice(0, 254)}`;
}

/**
 * The text an address must start with to count as the same network, or null
 * when the address is missing or not a plain IP (it then matches nothing).
 *   IPv4 — the whole address, closed with a space so 1.2.3.4 ≠ 1.2.3.40.
 *   IPv6 — the /64: privacy extensions change the host half daily, and a
 *          whole home or phone sits in one /64.
 * Only [0-9a-f:.] passes, so the result is safe inside a LIKE pattern.
 */
export function knownIpPrefix(ip: string): string | null {
  const v = normalizeIp(ip);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) return `${v} `;
  if (!/^[0-9a-f:]+$/.test(v) || !v.includes(':')) return null;
  const groups = v.split(':');
  const head = groups.slice(0, 4);
  // A '::' inside the first four groups hides how long the prefix is — fall
  // back to the exact address.
  if (groups.length !== 8 || head.some(g => g === '')) return `${v} `;
  return `${head.join(':')}:`;
}

export type AccountThrottle = 'burst' | 'daily';

export function throttleMessage(tier: AccountThrottle): string {
  return tier === 'burst'
    ? 'Too many sign-in attempts on this account. Wait 15 minutes, or reset your password to sign in now.'
    : 'Too many wrong passwords on this account today. Reset your password to sign in.';
}

export function throttleWhy(tier: AccountThrottle): string {
  return tier === 'burst'
    ? `More than ${LOGIN_ACCT_MAX} attempts in ${LOGIN_ACCT_WINDOW_MS / 60_000} minutes`
    : `${LOGIN_ACCT_DAY_MAX} wrong passwords in 24 hours`;
}

export function throttledDetail(o: { ip: string; tier: AccountThrottle; ua: string }): string {
  return `Sign-in refused from ${o.ip} · ${throttleWhy(o.tier).toLowerCase()} · new addresses are held, known ones still sign in · ${o.ua}`;
}

// ── Site-wide burst detector ──────────────────────────────────────────────
/**
 * Counts events in a fixed window and says when the ops chat is owed a
 * message: once when the count reaches `threshold`, then at most once per
 * `repeatMs` while the burst goes on. O(1) memory whatever the flood size.
 *
 *   if (meter.hit(now)) { const ok = await send(...); if (!ok) meter.undelivered(now); }
 *
 * hit() arms the throttle at once, so a flood cannot start a second send
 * while the first is in flight; a failed send re-opens it after RETRY_MS.
 */
export class BurstMeter {
  static readonly RETRY_MS = 60_000;
  private windowStart = -Infinity;
  private n = 0;
  private alertedAt = -Infinity;

  constructor(
    readonly threshold: number,
    readonly windowMs: number,
    readonly repeatMs: number = 3_600_000,
  ) {}

  hit(nowMs: number): boolean {
    if (nowMs - this.windowStart >= this.windowMs) { this.windowStart = nowMs; this.n = 0; }
    this.n++;
    if (this.n < this.threshold || nowMs - this.alertedAt < this.repeatMs) return false;
    this.alertedAt = nowMs;
    return true;
  }

  undelivered(nowMs: number): void {
    this.alertedAt = nowMs - this.repeatMs + BurstMeter.RETRY_MS;
  }

  get count(): number { return this.n; }
}

// Normal traffic is 0–3 sign-ups a day and a handful of mistyped passwords.
// Each signal has a fast and a slow meter: a source that paces itself under
// the 10-minute threshold still trips the slow one.
export const BURST_WINDOW_MS = 10 * 60_000;
export const SIGNUP_BURST_ALERT = 6;            // new accounts in 10 minutes, site-wide
export const SIGNUP_DAY_ALERT = 12;             // new accounts in 24 hours
export const LOGIN_FAILED_BURST_ALERT = 30;     // failed sign-ins in 10 minutes, site-wide
export const LOGIN_FAILED_HOUR_ALERT = 60;      // failed sign-ins in 1 hour
// Per-account "password guessing" messages to the ops chat per hour. Past
// this, one digest line replaces them, so guessing spread over many accounts
// cannot flood the chat and push out other alerts.
export const THROTTLE_ALERTS_PER_HOUR = 5;

// ── Never-verified accounts ───────────────────────────────────────────────
// A client account whose email was never confirmed cannot open the portal,
// place an order or pay. After this long it is removed by the sweep.
export const UNVERIFIED_ACCOUNT_TTL_DAYS = 7;
export const UNVERIFIED_PURGE_BATCH = 50;

/** One CLIENT.DELETE row per removed account, written in the same
    transaction as the delete. `maskedEmail` comes from auth-audit maskEmail:
    enough for support to confirm "yes, that sign-up expired". */
export function purgeDetail(o: { maskedEmail: string; createdAt: Date }): string {
  return `Removed by sweep — email ${o.maskedEmail} was not confirmed within ${UNVERIFIED_ACCOUNT_TTL_DAYS} days of sign-up on ${o.createdAt.toISOString().slice(0, 10)} (no orders, payments, balance or admin changes)`;
}
