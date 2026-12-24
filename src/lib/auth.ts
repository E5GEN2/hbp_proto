import type { NextAuthOptions } from 'next-auth';
import CredentialsProvider from 'next-auth/providers/credentials';
import bcrypt from 'bcryptjs';
import { prisma } from './prisma';
import { peekRateLimit, recordHit, clearRateLimit, hitRateLimit } from './rate-limit';
import { AUTH_LOGIN, AUTH_LOGIN_FAILED, loginDetail, loginFailedDetail, loginUa } from './auth-audit';
import { sendAdminTelegram, adminSignInAlert, adminLoginThrottleAlert, adminBurstAlert } from './telegram';
import {
  AUTH_LOGIN_THROTTLED, BURST_WINDOW_MS, BurstMeter, KNOWN_IP_MS, LOGIN_ACCT_DAY_MAX, LOGIN_ACCT_DAY_MS,
  LOGIN_ACCT_MAX, LOGIN_ACCT_WINDOW_MS, LOGIN_FAILED_BURST_ALERT, RESET_DETAIL_PREFIX, knownIpPrefix,
  throttleMessage, throttleWhy, throttledDetail, type AccountThrottle,
} from './abuse-guard';
import { appUrl } from './app-url';
import type { UserRole } from '@/generated/prisma/enums';

// Login throttle (brute-force / credential-stuffing), tier 1: by SOURCE IP.
// A hard per-email lockout would let anyone lock a known email (incl. admin)
// out of a correct password — an unauth DoS (NIST 800-63B advises against
// it) — so the per-account tier below exempts addresses the account has used
// before. Per-IP is safe here because AUTH.REGISTER logs confirm
// the edge writes the REAL client IP as the first x-forwarded-for entry (so no
// "all clients collapse into one bucket" outage), and:
//   • counts FAILURES only — a correct password never spends the budget;
//   • a successful login CLEARS the IP bucket — one legit user un-sticks a
//     shared NAT for everyone behind it;
//   • an unknown IP is NOT throttled — the shared 'unknown' bucket must never
//     block a real credential.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_IP_MAX = 10;

// Tier 2: by ACCOUNT, for addresses the account has never signed in from
// (rules and numbers in abuse-guard.ts). A source that changes IP on every
// request passes tier 1 untouched — the 2026-12-13 probe sent 40+ wrong
// passwords that way — and this is what stops it.
async function isKnownIp(userId: string, ip: string): Promise<boolean> {
  const prefix = knownIpPrefix(ip);
  if (!prefix) return false;
  const hit = await prisma.log.findFirst({
    where: {
      objectType: 'AUTH', objectId: userId, at: { gte: new Date(Date.now() - KNOWN_IP_MS) },
      OR: [
        { action: AUTH_LOGIN, detail: { startsWith: `Signed in from ${prefix}` } },
        // Finishing a password reset proves the mailbox, so that address may
        // sign in at once — the way out for an owner on a new network while
        // somebody else is hammering the account.
        { action: 'AUTH.PASSWORD_RESET', detail: { startsWith: `${RESET_DETAIL_PREFIX} from ${prefix}` } },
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

/** null = let the attempt through to the password check. */
async function accountThrottle(userId: string, ip: string): Promise<AccountThrottle | null> {
  // Recorded BEFORE any await, so parallel requests cannot all slip under it.
  const burst = hitRateLimit(`login:acct:${userId}`, LOGIN_ACCT_MAX, LOGIN_ACCT_WINDOW_MS) > 0;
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

// One log row + one ops message per account per hour, however long the
// guessing runs — refused attempts are otherwise not written anywhere, so a
// flood cannot grow the log table.
const throttleNotedAt = new Map<string, number>();
const failedLogins = new BurstMeter(LOGIN_FAILED_BURST_ALERT, BURST_WINDOW_MS);

function noteFailedLogin() {
  const now = Date.now();
  if (!failedLogins.hit(now)) return;
  void sendAdminTelegram(adminBurstAlert({
    kind: 'login_failed', count: failedLogins.count, minutes: BURST_WINDOW_MS / 60_000, adminUrl: appUrl('/admin/logs?type=auth'),
  })).then(ok => { if (!ok) failedLogins.undelivered(now); }).catch(() => {});
}

// authorize()'s req.headers is a plain object (not a Fetch Headers), so this
// mirrors clientIp() from rate-limit.ts against that shape. First-hop x-f-f.
function loginIp(req: unknown): string {
  const h = ((req as { headers?: Record<string, string | string[] | undefined> })?.headers) ?? {};
  const xff = h['x-forwarded-for'] ?? h['X-Forwarded-For'];
  const first = (Array.isArray(xff) ? xff[0] : xff)?.split(',')[0]?.trim();
  const real = h['x-real-ip'] ?? h['X-Real-Ip'];
  return first || (Array.isArray(real) ? real[0] : real) || 'unknown';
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
        const ipKey = `login:ip:${ip}`;

        // Over the per-IP cap → reject before the DB read + bcrypt (cheap to
        // shed a flood). This can only affect a single client IP (real, per the
        // XFF logs), and a successful login from that IP clears the bucket, so a
        // legitimate user is never stranded. Thrown message surfaces to the
        // login page (res.error) so a throttled user knows to wait.
        if (throttled && peekRateLimit(ipKey, LOGIN_IP_MAX, LOGIN_WINDOW_MS)) {
          throw new Error('Too many sign-in attempts. Please wait a few minutes and try again.');
        }

        const user = await prisma.user.findUnique({ where: { email } });
        const ua = loginUa(req);

        // Per-account tier — before bcrypt, so a refused guess learns nothing
        // about the password. It applies with or without a client IP: an
        // address we cannot read is simply never "known".
        const held = user ? await accountThrottle(user.id, ip) : null;
        if (user && held) {
          if (throttled) recordHit(ipKey, LOGIN_WINDOW_MS);
          noteFailedLogin();
          const now = Date.now();
          if (now - (throttleNotedAt.get(user.id) ?? 0) >= 3_600_000) {
            throttleNotedAt.set(user.id, now);
            void audit(AUTH_LOGIN_THROTTLED, null, user.id, throttledDetail({ ip, tier: held, ua }));
            void sendAdminTelegram(adminLoginThrottleAlert({
              userId: user.id, name: user.name, role: user.role, ip,
              why: throttleWhy(held), adminUrl: appUrl('/admin/logs?type=auth'),
            })).catch(() => {});
          }
          throw new Error(throttleMessage());
        }

        const ok = user ? await bcrypt.compare(credentials.password, user.passwordHash) : false;
        if (!user || !ok) {
          if (throttled) recordHit(ipKey, LOGIN_WINDOW_MS); // count failures only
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
        // without touching the throttle.
        if (user.status === 'BLOCKED') {
          void audit(AUTH_LOGIN_FAILED, null, user.id, loginFailedDetail({ ip, ua, reason: 'blocked', email }));
          return null;
        }

        if (throttled) clearRateLimit(ipKey); // a valid login un-sticks this IP (incl. shared NAT)
        void audit(AUTH_LOGIN, user.id, user.id, loginDetail({ ip, ua, role: user.role }));
        if (isAdminRole(user.role)) {
          // Real-time copy for the owner (Railway incident 2026-10-21 follow-up):
          // an admin sign-in from an unexpected place must not wait for a log
          // review. Fire-and-forget — a Telegram outage never delays a sign-in.
          void sendAdminTelegram(adminSignInAlert({
            userId: user.id, name: user.name, role: user.role, ip, ua, adminUrl: appUrl('/admin/logs?type=auth'),
          })).catch(() => {});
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
