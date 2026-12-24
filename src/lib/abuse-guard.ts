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
export const CHANGE_DETAIL_PREFIX = 'Client changed password';
// A sign-in that checked the OLD password can write its log row a moment
// after the reset row (bcrypt takes ~100 ms). Sign-in rows vouch for an
// address only when they are this much newer than the password.
export const KNOWN_AFTER_CHANGE_MS = 10_000;

/** Trimmed and lower-cased, so the text written to a log row and the text
    searched for later are the same whatever case the edge sends. An
    IPv4-mapped IPv6 address is reduced to its IPv4 form. */
export function normalizeIp(ip: string | null | undefined): string {
  return (ip ?? '').trim().toLowerCase().replace(/^::ffff:(?=\d{1,3}(\.\d{1,3}){3}$)/, '');
}

const VOUCH = ' · this address may sign in';

/** AUTH.PASSWORD_RESET / AUTH.PASSWORD_CHANGE rows. The address is followed
    by ' ·' so the pattern from knownIpPrefix (an IPv4 address closed with a
    space) matches it. */
export function resetDetail(ip: string): string {
  const v = normalizeIp(ip);
  return knownIpPrefix(v) ? `${RESET_DETAIL_PREFIX} from ${v}${VOUCH}` : RESET_DETAIL_PREFIX;
}
export function changeDetail(ip: string): string {
  const v = normalizeIp(ip);
  return knownIpPrefix(v) ? `${CHANGE_DETAIL_PREFIX} from ${v}${VOUCH}` : CHANGE_DETAIL_PREFIX;
}

/** Bucket key of the per-IP sign-in limiter. Uses the same unit as the
    known-address rule (IPv6: the /64), so a source that changes only the
    host half of its address stays in one bucket. */
export function loginIpKey(ip: string): string {
  return `login:ip:${ipUnit(ip) || 'unknown'}`;
}

/**
 * The unit one source counts as: an IPv4 address, or the /64 of an IPv6
 * address in one canonical spelling ('2001:db8:5:0'), whatever way it was
 * written — '2001:db8:5::1' and '2001:0db8:5:0:a:b:c:d' are one unit.
 * (knownIpPrefix cannot do this: it must be a literal prefix of log text.)
 * Anything that is not a well-formed address is its own unit, as typed.
 */
export function ipUnit(ip: string): string {
  const v = normalizeIp(ip);
  if (!v.includes(':') || !/^[0-9a-f:]+$/.test(v)) return v;
  const halves = v.split('::');
  if (halves.length > 2) return v;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return v;
  const groups = [...left, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...right];
  if (groups.some(g => g.length < 1 || g.length > 4)) return v;
  return groups.slice(0, 4).map(g => g.replace(/^0+(?=.)/, '')).join(':');
}

// Per-IP tier. 20, not the earlier 10: since audit ACC-03 a successful
// sign-in no longer empties the bucket for everybody behind a shared address
// (see login-throttle.ts), so the room for honest mistakes is doubled instead.
export const LOGIN_IP_MAX = 20;
export const LOGIN_IP_WINDOW_MS = 15 * 60_000;

/** Bucket of the failures one IP unit made against one target — a user id,
    or a loginGhostKey for an email with no account. */
export function loginPairKey(ip: string, target: string): string {
  return `login:pair:${loginIpKey(ip).slice('login:ip:'.length)}|${target}`;
}

/** Bucket key of the per-account burst tier, for a registered account. */
export function loginAccountKey(userId: string): string {
  return `login:acct:${userId}`;
}

/** The same tier for an email with NO account: the answer must not show
    which emails are registered, so those attempts are counted too — but in a
    fixed set of GHOST_BUCKETS, because the email is attacker-chosen text and
    one key per typed email would let a flood grow the map without bound.
    Unrelated unregistered emails may share a bucket; they are refused either
    way, only the wording differs. */
export const GHOST_BUCKETS = 4096;
export function loginGhostKey(email: string): string {
  const v = email.trim().toLowerCase();
  let h = 0x811c9dc5;
  for (let i = 0; i < v.length; i++) { h ^= v.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return `login:ghost:${(h >>> 0) % GHOST_BUCKETS}`;
}

/**
 * The text an address must start with to count as the same network, or null
 * when the address is missing or not a plain IP (it then matches nothing).
 *   IPv4 — the whole address, closed with a space so 1.2.3.4 ≠ 1.2.3.40.
 *   IPv6 — the /64 (its first four groups): privacy extensions change the
 *          host half daily, and a whole home or phone sits in one /64.
 * Only [0-9a-f:.] passes, so the result is safe inside a LIKE pattern.
 */
export function knownIpPrefix(ip: string): string | null {
  const v = normalizeIp(ip);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) return `${v} `;
  if (!/^[0-9a-f:]+$/.test(v) || !v.includes(':')) return null;
  const head = v.split(':').slice(0, 4);
  // The first four groups are written out ('2a01:cb00:1:2::5' included): that
  // is the /64. A '::' INSIDE them hides how long the prefix is, and the text
  // cannot be matched as a prefix — fall back to the exact address.
  if (head.length < 4 || head.some(g => g === '')) return `${v} `;
  return `${head.join(':')}:`;
}

export type AccountThrottle = 'burst' | 'daily';

export function throttleMessage(tier: AccountThrottle): string {
  return tier === 'burst'
    ? 'Too many sign-in attempts on this account. Wait 15 minutes, or reset your password and sign in on the same device and network.'
    : 'Too many wrong passwords on this account today. Reset your password, then sign in on the same device and network.';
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
