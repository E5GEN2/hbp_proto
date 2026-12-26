import type { NextAuthOptions } from 'next-auth';
import CredentialsProvider from 'next-auth/providers/credentials';
import bcrypt from 'bcryptjs';
import { prisma } from './prisma';
import { hitRateLimit } from './rate-limit';
import { reserveLoginAttempt, recordLoginFailure, releaseLoginAttempt, forgiveLoginFailures } from './login-throttle';
import { AUTH_LOGIN, AUTH_LOGIN_FAILED, loginDetail, loginFailedDetail, loginUa } from './auth-audit';
import { sendAdminTelegram, adminSignInAlert, adminLoginThrottleAlert, adminBurstAlert } from './telegram';
import {
  AUTH_LOGIN_THROTTLED, BURST_WINDOW_MS, BurstMeter, KNOWN_IP_MS, LOGIN_ACCT_DAY_MAX, LOGIN_ACCT_DAY_MS,
  CHANGE_DETAIL_PREFIX, KNOWN_AFTER_CHANGE_MS,
  LOGIN_ACCT_MAX, LOGIN_ACCT_WINDOW_MS, LOGIN_FAILED_BURST_ALERT, LOGIN_FAILED_HOUR_ALERT, RESET_DETAIL_PREFIX,
  THROTTLE_ALERTS_PER_HOUR, knownIpPrefix, loginAccountKey, loginGhostKey, normalizeIp,
  throttleMessage, throttleWhy, throttledDetail, type AccountThrottle,
} from './abuse-guard';
import { emailEnabled } from './email';
import { appUrl } from './app-url';
import type { UserRole } from '@/generated/prisma/enums';
import { trackServerEvent } from './track';

// Login throttle (brute-force / credential-stuffing), tier 1: by SOURCE IP.
// A hard per-email lockout would let anyone lock a known email (incl. admin)
// out of a correct password — an unauth DoS (NIST 800-63B advises against
// it) — so the per-account tier below exempts addresses the account has used
// before. Per-IP is safe here because AUTH.REGISTER logs confirm
// the edge writes the REAL client IP as the first x-forwarded-for entry (so no
// "all clients collapse into one bucket" outage), and:
//   • counts FAILURES only — a correct password never spends the budget;
//   • a successful login takes back the failures this IP made against THAT
//     account, and no others (audit ACC-03, login-throttle.ts): mistyping
//     your own password is forgiven, guessing at somebody else's is not;
//   • an unknown IP is NOT throttled — the shared 'unknown' bucket must never
//     block a real credential.
// Numbers: LOGIN_IP_MAX / LOGIN_IP_WINDOW_MS in abuse-guard.ts.

// Tier 2: by ACCOUNT, for addresses the account has never signed in from
// (rules and numbers in abuse-guard.ts). A source that changes IP on every
// request passes tier 1 untouched — the 2026-12-13 probe sent 40+ wrong
// passwords that way — and this is what stops it.
async function isKnownIp(userId: string, ip: string): Promise<boolean> {
  const prefix = knownIpPrefix(ip);
  if (!prefix) return false;
  const since = new Date(Date.now() - KNOWN_IP_MS);
  // A new password — by reset link or in Settings — means somebody else may
  // have had the old one, so sign-ins before it no longer vouch for an
  // address. The row of the reset / change itself does: it proves the mailbox
  // or the current password, and that address may sign in at once — the way
  // out for an owner on a new network while the account is being hammered.
  const lastChange = await prisma.log.findFirst({
    where: { objectType: 'AUTH', objectId: userId, action: { in: ['AUTH.PASSWORD_RESET', 'AUTH.PASSWORD_CHANGE'] }, at: { gte: since } },
    orderBy: { at: 'desc' }, select: { at: true },
  });
  const hit = await prisma.log.findFirst({
    where: {
      objectType: 'AUTH', objectId: userId,
      OR: [
        {
          action: AUTH_LOGIN, detail: { startsWith: `Signed in from ${prefix}` },
          at: { gte: lastChange ? new Date(lastChange.at.getTime() + KNOWN_AFTER_CHANGE_MS) : since },
        },
        { action: 'AUTH.PASSWORD_RESET', at: { gte: lastChange?.at ?? since }, detail: { startsWith: `${RESET_DETAIL_PREFIX} from ${prefix}` } },
        { action: 'AUTH.PASSWORD_CHANGE', at: { gte: lastChange?.at ?? since }, detail: { startsWith: `${CHANGE_DETAIL_PREFIX} from ${prefix}` } },
      ],
    },
    select: { id: true },
  });
  return !!hit;
}

async function wrongPasswords24h(userId: string): Promise<number> {
  const since = new Date(Date.now() - LOGIN_ACCT_DAY_MS);
  const count = (from: Date) => prisma.log.count({
    where: { objectType: 'AUTH', objectId: userId, action: AUTH_LOGIN_FAILED, at: { gte: from }, detail: { contains: 'wrong password' } },
  });
  const n = await count(since);
  if (n < LOGIN_ACCT_DAY_MAX) return n;
  // A new password makes the earlier guesses irrelevant: count from there.
  const changed = await prisma.log.findFirst({
    where: { objectType: 'AUTH', objectId: userId, action: { in: ['AUTH.PASSWORD_RESET', 'AUTH.PASSWORD_CHANGE'] }, at: { gte: since } },
    orderBy: { at: 'desc' }, select: { at: true },
  });
  return changed ? count(changed.at) : n;
}

/** null = let the attempt through to the password check. `userId` null = the
    email is not registered: only the in-memory tier applies (in a shared
    bucket, see loginGhostKey), with the same numbers and the same answer, so
    the limit does not show which emails have an account. */
async function accountThrottle(email: string, userId: string | null, ip: string): Promise<AccountThrottle | null> {
  // No mail key = no password reset = no way out of a hold. Stay off.
  if (!emailEnabled()) return null;
  // Recorded BEFORE any await, so parallel requests cannot all slip under it.
  const burst = hitRateLimit(userId ? loginAccountKey(userId) : loginGhostKey(email), LOGIN_ACCT_MAX, LOGIN_ACCT_WINDOW_MS) > 0;
  if (!userId) return burst ? 'burst' : null;
  try {
    const tier: AccountThrottle | null = burst ? 'burst' : (await wrongPasswords24h(userId)) >= LOGIN_ACCT_DAY_MAX ? 'daily' : null;
    if (!tier) return null;
    return (await isKnownIp(userId, ip)) ? null : tier;
  } catch (e) {
    // The log table is unreachable: keep the in-memory tier (it needs no DB),
    // skip the 24 h tier. A DB fault must not open the burst limit.
    console.warn('[auth] account throttle lookup failed', e);
    return burst ? 'burst' : null;
  }
}

const AUTH_LOG_URL = () => appUrl('/admin/logs?type=auth');
const HOUR_MS = 3_600_000;

function sendMeterAlert(meter: BurstMeter, kind: 'login_failed' | 'accounts_throttled', count: number, window: string) {
  const now = Date.now();
  if (!meter.hit(now)) return;
  void sendAdminTelegram(adminBurstAlert({ kind, count: count || meter.count, window, adminUrl: AUTH_LOG_URL() }), 'authAbuse')
    .then(ok => { if (!ok) meter.undelivered(now); }).catch(() => {});
}

const failedLogins = new BurstMeter(LOGIN_FAILED_BURST_ALERT, BURST_WINDOW_MS);
const failedLoginsHour = new BurstMeter(LOGIN_FAILED_HOUR_ALERT, HOUR_MS);

function noteFailedLogin() {
  sendMeterAlert(failedLogins, 'login_failed', 0, '10 minutes');
  sendMeterAlert(failedLoginsHour, 'login_failed', 0, '1 hour');
}

// One log row per held account per hour, however long the guessing runs —
// refused attempts are otherwise written nowhere, so a flood cannot grow the
// log table. The ops chat gets the first THROTTLE_ALERTS_PER_HOUR client
// accounts in full, then one digest line on the very next one. An ADMIN
// account is always reported: filling the budget with decoy accounts must not
// hide guessing on the account that matters most.
const throttleNotedAt = new Map<string, number>();
const throttledAccounts = new BurstMeter(1, HOUR_MS);

function noteThrottled(user: { id: string; name: string; role: string }, ip: string, ua: string, tier: AccountThrottle) {
  const now = Date.now();
  if (now - (throttleNotedAt.get(user.id) ?? 0) < HOUR_MS) return;
  if (throttleNotedAt.size > 2_000) {
    for (const [id, at] of throttleNotedAt) if (now - at >= HOUR_MS) throttleNotedAt.delete(id);
  }
  throttleNotedAt.set(user.id, now);
  void audit(AUTH_LOGIN_THROTTLED, null, user.id, throttledDetail({ ip, tier, ua }));
  if (isAdminRole(user.role as UserRole) || hitRateLimit('login:acct-alerts', THROTTLE_ALERTS_PER_HOUR, HOUR_MS) === 0) {
    void sendAdminTelegram(adminLoginThrottleAlert({
      userId: user.id, name: user.name, role: user.role, ip, why: throttleWhy(tier), adminUrl: AUTH_LOG_URL(),
    }), 'authAbuse').catch(() => {});
  } else {
    sendMeterAlert(throttledAccounts, 'accounts_throttled', THROTTLE_ALERTS_PER_HOUR, '1 hour');
  }
}

// authorize()'s req.headers is a plain object (not a Fetch Headers), so this
// mirrors clientIp() from rate-limit.ts against that shape. First-hop x-f-f.
function loginIp(req: unknown): string {
  const h = ((req as { headers?: Record<string, string | string[] | undefined> })?.headers) ?? {};
  const xff = h['x-forwarded-for'] ?? h['X-Forwarded-For'];
  const first = (Array.isArray(xff) ? xff[0] : xff)?.split(',')[0]?.trim();
  const real = h['x-real-ip'] ?? h['X-Real-Ip'];
  return normalizeIp(first || (Array.isArray(real) ? real[0] : real)) || 'unknown';
}

// Best-effort sign-in audit row (AUTH.LOGIN / AUTH.LOGIN_FAILED, see
// auth-audit.ts). A log failure must never block or fail a sign-in.
async function audit(action: string, actorId: string | null, objectId: string | null, detail: string) {
  try {
    await prisma.log.create({ data: { actorId, action, objectType: 'AUTH', objectId, detail } });
  } catch (e) {
    console.warn('[auth] audit log failed', e);
  }
}

declare module 'next-auth' {
  interface Session {
    user: {
      id: string;
      email: string;
      name: string;
      role: UserRole;
      emailVerified: boolean;
    };
  }
  interface User {
    id: string;
    email: string;
    name: string;
    role: UserRole;
  }
}

declare module 'next-auth/jwt' {
  interface JWT {
    id: string;
    role: UserRole;
  }
}

export const authOptions: NextAuthOptions = {
  session: { strategy: 'jwt', maxAge: 60 * 60 * 24 * 7 },
  pages: {
    signIn: '/login',
  },
  providers: [
    CredentialsProvider({
      name: 'Credentials',
      credentials: {
        email: { label: 'Email', type: 'email' },
        password: { label: 'Password', type: 'password' },
      },
      async authorize(credentials, req) {
        if (!credentials?.email || !credentials.password) return null;
        const email = credentials.email.toLowerCase();
        const ip = loginIp(req);
        const throttled = ip !== 'unknown'; // only throttle when we have a real client IP

        // Over the per-IP cap → reject before the DB read + bcrypt (cheap to
        // shed a flood). The slot is taken here, before the first await, and
        // given back below if the password turns out right — so a parallel
        // burst cannot get more guesses checked than the cap. This can only
        // affect a single client IP (real, per the XFF logs). Thrown message
        // surfaces to the login page (res.error) so a throttled user knows to
        // wait.
        if (throttled && !reserveLoginAttempt(ip)) {
          throw new Error('Too many sign-in attempts. Please wait a few minutes and try again.');
        }

        // A fault that is not a verdict on the password (database down, pool
        // exhausted) must not cost the address its budget: give the slot back.
        const giveBack = <T,>(p: Promise<T>) => p.catch(e => { if (throttled) releaseLoginAttempt(ip); throw e; });
        const user = await giveBack(prisma.user.findUnique({ where: { email } }));
        const ua = loginUa(req);

        // Per-account tier — before bcrypt, so a refused guess learns nothing
        // about the password. It applies with or without a client IP: an
        // address we cannot read is simply never "known".
        const held = await accountThrottle(email, user?.id ?? null, ip);
        if (held) {
          // Counted for the IP like any failure. A password reset completed
          // from this address takes these back (reset route), so the way out
          // promised in the message is not blocked by them.
          if (throttled) recordLoginFailure(ip, user?.id ?? loginGhostKey(email));
          noteFailedLogin();
          if (user) noteThrottled(user, ip, ua, held);
          throw new Error(throttleMessage(held));
        }

        const ok = user ? await giveBack(bcrypt.compare(credentials.password, user.passwordHash)) : false;
        if (!user || !ok) {
          if (throttled) recordLoginFailure(ip, user?.id ?? loginGhostKey(email)); // count failures only
          noteFailedLogin();
          // Audited — and bounded: over-cap attempts are rejected above before
          // they reach the DB, so a flood cannot grow this table past the cap.
          // Fire-and-forget (audit() never rejects): the row must not add a
          // round-trip — or, with an exhausted pool, a connect-timeout wait —
          // to the sign-in path.
          void audit(AUTH_LOGIN_FAILED, null, user?.id ?? null,
            loginFailedDetail({ ip, ua, reason: user ? 'wrong_password' : 'unknown_email', email }));
          return null;
        }
        // Correct password but blocked account: not a brute-force signal — deny
        // and give the slot back.
        if (user.status === 'BLOCKED') {
          if (throttled) releaseLoginAttempt(ip);
          void audit(AUTH_LOGIN_FAILED, null, user.id, loginFailedDetail({ ip, ua, reason: 'blocked', email }));
          return null;
        }

        if (throttled) { releaseLoginAttempt(ip); forgiveLoginFailures(ip, user.id); } // this account's own mistypes only (ACC-03)
        void audit(AUTH_LOGIN, user.id, user.id, loginDetail({ ip, ua, role: user.role }));
        // Analytics funnel (clients only; never throws).
        if (!isAdminRole(user.role)) await trackServerEvent('login', { userId: user.id, path: '/login' });
        if (isAdminRole(user.role)) {
          // Real-time copy for the owner (Railway incident 2026-10-21 follow-up):
          // an admin sign-in from an unexpected place must not wait for a log
          // review. Fire-and-forget — a Telegram outage never delays a sign-in.
          void sendAdminTelegram(adminSignInAlert({
            userId: user.id, name: user.name, role: user.role, ip, ua, adminUrl: appUrl('/admin/logs?type=auth'),
          }), 'adminSignIn').catch(() => {});
        }
        return {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
        };
      },
    }),
  ],
  callbacks: {
    async jwt({ token, user }) {
      if (user) {
        token.id = user.id;
        token.role = user.role;
      }
      return token;
    },
    async session({ session, token }) {
      if (token && session.user) {
        // Live status re-check on EVERY session read (audit B-7, decision:
        // instant): a BLOCKED (or deleted) user is signed out on their next
        // request instead of riding out the 7-day JWT. Returning null makes
        // getServerSession() null, so every layout/action guard bounces to
        // /login. Role is refreshed from the DB too, so role changes also
        // apply without waiting for token expiry.
        const u = await prisma.user.findUnique({
          where: { id: token.id },
          select: { status: true, role: true, emailVerifiedAt: true, email: true },
        });
        if (!u || u.status === 'BLOCKED') return null as any;
        // USR-id recycling guard (2026-08-06 incident): the launch-prep
        // sequence reset re-minted ids that still-valid 7-day JWTs reference,
        // so a stale token's id could resolve to a DIFFERENT, newer user and
        // silently sign the holder in as them. Email is unique per user and
        // never recycled — if the token's email no longer matches the row at
        // token.id, the token is stale; refuse it so getServerSession() is
        // null and every guard bounces to /login for a fresh sign-in.
        if (token.email && u.email !== token.email) return null as any;
        session.user.id = token.id;
        session.user.role = u.role;
        // Same freshness as the block check — a verification flip is visible
        // on the very next request, no token rotation needed. Do NOT null the
        // session for unverified users: /verify needs a live session. Admins
        // are implicitly verified (they have no verify flow).
        session.user.emailVerified = isAdminRole(u.role) || !!u.emailVerifiedAt;
      }
      return session;
    },
  },
};

export function isAdminRole(role: UserRole) {
  return role === 'ADMIN_SUPER' || role === 'ADMIN_OPS' || role === 'ADMIN_SUPPORT';
}
