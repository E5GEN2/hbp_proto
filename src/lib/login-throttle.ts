// Per-IP sign-in failure counter (tier 1 of the sign-in limit; the per-account
// tier is in auth.ts, the pure rules in abuse-guard.ts).
//
// Audit ACC-03: a successful sign-in used to delete the whole bucket of its
// IP, for ANY account. An attacker with one own account (sign-up is free, and
// an unverified account can sign in) repeated "guess 10 times at a victim,
// sign in to my own account" and the limit never fired.
//
// Now every failure is counted twice: in the IP bucket, and in a bucket of
// the pair (IP, account aimed at). A success — a correct password, or a
// completed password reset — takes out of the IP bucket only the failures of
// ITS OWN pair. A person who mistyped their own password is still let off by
// their own success; failures aimed at other accounts stay until they age out.
//
// What is lost: one person's success no longer un-sticks a shared address for
// everybody behind it. LOGIN_IP_MAX is doubled to make up for that.
import { countHits, forgiveHits, recordHit, clearRateLimit, peekRateLimit } from './rate-limit';
import { LOGIN_IP_MAX, LOGIN_IP_WINDOW_MS, loginIpKey, loginPairKey } from './abuse-guard';

/** Seconds until this IP may try again, or 0. */
export function ipHeldFor(ip: string): number {
  return peekRateLimit(loginIpKey(ip), LOGIN_IP_MAX, LOGIN_IP_WINDOW_MS);
}

/** One failed (or refused) attempt from `ip` aimed at `target` — a user id,
    or the ghost key of an email that has no account. */
export function recordLoginFailure(ip: string, target: string): void {
  recordHit(loginIpKey(ip), LOGIN_IP_WINDOW_MS);
  recordHit(loginPairKey(ip, target), LOGIN_IP_WINDOW_MS);
}

/** `userId` has just proved itself from `ip`: forget the failures this IP
    made against that account, and only those. */
export function forgiveLoginFailures(ip: string, userId: string): void {
  const pair = loginPairKey(ip, userId);
  forgiveHits(loginIpKey(ip), countHits(pair, LOGIN_IP_WINDOW_MS));
  clearRateLimit(pair);
}
