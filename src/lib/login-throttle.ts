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
//
// The attempt is counted BEFORE the password is checked (reserveLoginAttempt)
// and given back if the password was right. The check used to come first and
// the count after the database read and bcrypt, so a burst of parallel
// requests from one address all passed the check before any was counted.
import { countHits, forgiveHits, recordHit, clearRateLimit, hitRateLimit } from './rate-limit';
import { LOGIN_IP_MAX, LOGIN_IP_WINDOW_MS, loginIpKey, loginPairKey } from './abuse-guard';

/** Takes one slot of this IP's budget. False = the budget is used up: refuse
    the attempt without looking at the password. No await inside, so parallel
    requests cannot overshoot the cap. */
export function reserveLoginAttempt(ip: string): boolean {
  return hitRateLimit(loginIpKey(ip), LOGIN_IP_MAX, LOGIN_IP_WINDOW_MS) === 0;
}

/** The reserved attempt failed (or was refused by the account tier). `target`
    is the user id aimed at, or the ghost key of an email with no account. The
    IP slot is already taken; this notes whom it was aimed at. */
export function recordLoginFailure(ip: string, target: string): void {
  recordHit(loginPairKey(ip, target), LOGIN_IP_WINDOW_MS);
}

/** The reserved attempt was not a wrong guess (right password, including the
    right password of a blocked account): give the slot back. */
export function releaseLoginAttempt(ip: string): void {
  forgiveHits(loginIpKey(ip), 1);
}

/** `userId` has just proved itself from `ip`: forget the failures this IP
    made against that account, and only those. */
export function forgiveLoginFailures(ip: string, userId: string): void {
  const pair = loginPairKey(ip, userId);
  forgiveHits(loginIpKey(ip), countHits(pair, LOGIN_IP_WINDOW_MS));
  clearRateLimit(pair);
}
