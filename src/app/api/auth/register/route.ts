import { NextResponse } from 'next/server';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { nextUserId } from '@/lib/id';
import { sendEmail, welcomeEmail, emailEnabled } from '@/lib/email';
import { clientIp, hitRateLimit, peekRateLimit } from '@/lib/rate-limit';
import { passwordPolicyError } from '@/lib/password-policy';
import { issueVerification } from '@/lib/email-verification';
import { safeReturn } from '@/lib/safe-return';
import { acquisitionTag } from '@/lib/acquisition';
import { sendAdminTelegram, adminBurstAlert } from '@/lib/telegram';
import { appUrl } from '@/lib/app-url';
import { parseTelegramHandle } from '@/lib/telegram-handle';
import { trackServerEvent } from '@/lib/track';
import { BURST_WINDOW_MS, BurstMeter, SIGNUP_BURST_ALERT, SIGNUP_DAY_ALERT, isUndeliverableEmail } from '@/lib/abuse-guard';

const Schema = z.object({
  // One character is a full name in Chinese, Japanese and Korean (e.g. 王), so
  // only an empty name is refused. Every message names its field: a bare
  // "String must contain at least 2 character(s)" sent a buyer round the form
  // nine times on 2026-12-26 before they found which field it meant.
  name: z.string().trim().min(1, 'Please enter your name.').max(80, 'Name is too long (80 characters at most).'),
  email: z.string().trim().email('Please enter a valid email address.').toLowerCase(),
  password: z.string().min(8, 'Password must be at least 8 characters.').max(128, 'Password is too long (128 characters at most).'),
  return: z.string().max(512).optional(), // purchase intent — threaded into the magic link
  telegram: z.string().max(120, 'Telegram username is too long.').optional(), // optional contact — see lib/telegram-handle
  src: z.string().max(64).optional(), // where the visitor came from (?src= on the link) — see lib/acquisition
});

const ATTEMPT_LIMIT = 10; // POSTs per IP per 10 minutes
const ATTEMPT_WINDOW_MS = 10 * 60 * 1000;
const SIGNUP_LIMIT = 3; // accounts per IP per hour
const SIGNUP_GLOBAL_LIMIT = 30; // accounts per hour site-wide — backstop if per-IP keying fails
const SIGNUP_WINDOW_MS = 60 * 60 * 1000;
// Site-wide burst cap (probe of 2026-12-13: 10 accounts in 17 seconds, each
// from a different IP — the per-IP limits never fired and the hourly backstop
// was not reached). Normal traffic is 0–3 sign-ups a day.
const SIGNUP_BURST_LIMIT = 8; // accounts per 10 minutes site-wide
const SIGNUP_BURST_WINDOW_MS = 10 * 60 * 1000;

// Ops signals: a burst of new accounts, and the moment a site-wide cap starts
// refusing sign-ups (real visitors are refused too while it is full).
const signups = new BurstMeter(SIGNUP_BURST_ALERT, BURST_WINDOW_MS);
// Slow meter: a source that paces itself under the 10-minute threshold.
const signupsDay = new BurstMeter(SIGNUP_DAY_ALERT, 24 * 3_600_000, 6 * 3_600_000);
const capped = new BurstMeter(1, BURST_WINDOW_MS);

function alertOps(meter: BurstMeter, kind: 'signup' | 'signup_capped', window: string) {
  const now = Date.now();
  if (!meter.hit(now)) return;
  void sendAdminTelegram(adminBurstAlert({
    kind, count: meter.count, window, adminUrl: appUrl('/admin/logs?type=auth'),
  }), 'authAbuse').then(ok => { if (!ok) meter.undelivered(now); }).catch(() => {});
}

// A site-wide cap is full: nothing this visitor did, and nothing they can
// fix — say so, instead of the "too many attempts" a per-IP limit gives.
function paused(retryAfterSec: number) {
  alertOps(capped, 'signup_capped', '10 minutes');
  const minutes = Math.max(1, Math.ceil(retryAfterSec / 60));
  return NextResponse.json(
    { error: `Sign-ups are briefly paused. Please try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.` },
    { status: 429, headers: { 'Retry-After': String(retryAfterSec) } },
  );
}

function tooMany(retryAfterSec: number) {
  return NextResponse.json(
    { error: 'Too many attempts — please try again later.' },
    { status: 429, headers: { 'Retry-After': String(retryAfterSec) } },
  );
}

export async function POST(req: Request) {
  const ip = clientIp(req);
  const attemptWait = hitRateLimit(`register:attempt:${ip}`, ATTEMPT_LIMIT, ATTEMPT_WINDOW_MS);
  if (attemptWait) return tooMany(attemptWait);

  const json = await req.json().catch(() => null);
  const parse = Schema.safeParse(json);
  if (!parse.success) {
    return NextResponse.json({ error: parse.error.issues[0]?.message ?? 'Invalid input' }, { status: 400 });
  }
  const { name, email, password } = parse.data;
  // example.com, *.test and the like have no mailbox: the verification code
  // could never arrive, so the account could never be used.
  if (isUndeliverableEmail(email)) {
    return NextResponse.json({ error: 'Please use a real email address — we send the verification code to it.' }, { status: 400 });
  }
  // Optional. Checked before any limit is consumed: a typo must cost nothing.
  const tg = parseTelegramHandle(parse.data.telegram);
  if (tg.error) return NextResponse.json({ error: tg.error }, { status: 400 });
  const returnPath = safeReturn(parse.data.return);

  // Owner item 1: 8+ chars, an uppercase letter, a digit — one shared policy
  // for every place a new password is accepted.
  const policyErr = passwordPolicyError(password);
  if (policyErr) return NextResponse.json({ error: policyErr }, { status: 400 });

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    return NextResponse.json({ error: 'Email already registered' }, { status: 409 });
  }

  // Counted after the duplicate check so probing an existing email
  // consumes attempt slots only, not signup slots.
  // The site-wide caps are looked at first WITHOUT taking a slot: a visitor
  // refused because the site is full must not lose their own per-IP slots on
  // retries that created no account.
  const siteWait = peekRateLimit('register:new:burst', SIGNUP_BURST_LIMIT, SIGNUP_BURST_WINDOW_MS)
    || peekRateLimit('register:new:global', SIGNUP_GLOBAL_LIMIT, SIGNUP_WINDOW_MS);
  if (siteWait) return paused(siteWait);
  const signupWait = hitRateLimit(`register:new:${ip}`, SIGNUP_LIMIT, SIGNUP_WINDOW_MS);
  if (signupWait) return tooMany(signupWait);
  // No await between the look and the take, so the caps cannot be overshot.
  const globalWait = hitRateLimit('register:new:burst', SIGNUP_BURST_LIMIT, SIGNUP_BURST_WINDOW_MS)
    || hitRateLimit('register:new:global', SIGNUP_GLOBAL_LIMIT, SIGNUP_WINDOW_MS);
  if (globalWait) return paused(globalWait);

  const id = await nextUserId();
  const passwordHash = await bcrypt.hash(password, 10);

  // Owner items 2-3: the portal opens only after the email is confirmed.
  // Without a mail key there is no way to deliver the code — verification
  // honestly disables itself (auto-verified) instead of locking every new
  // client out forever; same stance as /forgot's 503.
  const requireVerification = emailEnabled();

  await prisma.user.create({
    data: { id, name, email, passwordHash, role: 'CLIENT', balance: 0, emailVerifiedAt: requireVerification ? null : new Date(), telegram: tg.value, acquisition: acquisitionTag(parse.data.src) },
  });

  // Seed locked balance payment method
  await prisma.paymentMethod.create({
    data: {
      id: `pm_balance_${id.toLowerCase()}`,
      userId: id,
      kind: 'BALANCE',
      brand: 'Account balance',
      locked: true,
    },
  });

  // Raw proxy headers recorded alongside the resolved IP so the Railway
  // x-forwarded-for contract can be audited from real traffic (see rate-limit.ts).
  const rawXff = (req.headers.get('x-forwarded-for') ?? '—').slice(0, 120);
  const rawRealIp = (req.headers.get('x-real-ip') ?? '—').slice(0, 45);
  // Best-effort — neither a mail outage nor a log failure must fail the signup.
  await prisma.log
    .create({
      data: {
        actorId: id, action: 'AUTH.REGISTER', objectType: 'AUTH', objectId: id,
        detail: `Account created from ${ip} (xff: ${rawXff}; real-ip: ${rawRealIp})`,
      },
    })
    .catch(() => {});
  alertOps(signups, 'signup', '10 minutes');
  alertOps(signupsDay, 'signup', '24 hours');
  // Analytics funnel: account created (ties this visitor to the new user id).
  await trackServerEvent('register_submitted', { userId: id, path: '/register' });
  let sent = true;
  if (requireVerification) {
    // The welcome email moves to AFTER verification (confirm route) — the
    // first mail a new client sees is the code/link they actually need.
    sent = await issueVerification(id, email, returnPath);
  } else {
    // Fail-open path: no mail key, so the portal can't gate on an email that
    // can never arrive (same stance as /forgot's 503). Loud in the logs so a
    // rotated/missing key in production doesn't silently skip the gate.
    console.warn(`[register] RESEND_API_KEY unset — ${id} auto-verified (email verification disabled)`);
    await sendEmail({ to: email, ...welcomeEmail(name) });
  }

  return NextResponse.json({ ok: true, userId: id, verify: requireVerification, sent });
}
