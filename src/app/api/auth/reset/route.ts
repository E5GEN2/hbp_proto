import { NextResponse } from 'next/server';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { passwordPolicyError } from '@/lib/password-policy';
import { sendEmail, passwordChangedEmail } from '@/lib/email';
import { clientIp, clearRateLimit } from '@/lib/rate-limit';
import { loginAccountKey, resetDetail } from '@/lib/abuse-guard';
import { forgiveLoginFailures } from '@/lib/login-throttle';

const Schema = z.object({
  token: z.string().min(20).max(200),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128, 'Password must be at most 128 characters'),
});

export async function POST(req: Request) {
  const parse = Schema.safeParse(await req.json().catch(() => null));
  if (!parse.success) {
    return NextResponse.json({ error: parse.error.issues[0]?.message ?? 'Invalid input' }, { status: 400 });
  }
  const { token, password } = parse.data;

  // Same policy as registration — a weak password must not arrive through
  // "forgot password" (owner item 1).
  const policyErr = passwordPolicyError(password);
  if (policyErr) return NextResponse.json({ error: policyErr }, { status: 400 });

  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const row = await prisma.passwordResetToken.findUnique({
    where: { tokenHash },
    include: { user: true },
  });
  if (!row || row.usedAt || row.expiresAt < new Date() || row.user.status === 'BLOCKED') {
    return NextResponse.json(
      { error: 'This reset link is invalid or has expired. Request a new one.' },
      { status: 400 },
    );
  }

  const ip = clientIp(req);
  const passwordHash = await bcrypt.hash(password, 10);
  await prisma.$transaction([
    prisma.user.update({ where: { id: row.userId }, data: { passwordHash } }),
    prisma.passwordResetToken.update({ where: { id: row.id }, data: { usedAt: new Date() } }),
    // Any other outstanding links die with this one.
    prisma.passwordResetToken.deleteMany({ where: { userId: row.userId, usedAt: null } }),
    prisma.log.create({
      data: {
        actorId: row.userId, action: 'AUTH.PASSWORD_RESET', objectType: 'AUTH', objectId: row.userId,
        // The address is recorded so the account's sign-in limit treats it as
        // known: whoever completed the reset may sign in from here at once.
        detail: resetDetail(ip),
      },
    }),
  ]);

  // Same security notice the logged-in change-password path sends (P1-4):
  // a hijacked reset link must not complete an account takeover silently.
  // Best-effort — the reset itself already committed.
  // The reset proved the mailbox. Whoever completed it must be able to sign
  // in now: take back the failures this address collected against THIS
  // account while it was held (not the address's whole bucket — a reset of
  // one's own account must not wipe guesses aimed at others, audit ACC-03),
  // and the account's short-term attempt count.
  forgiveLoginFailures(ip, row.userId);
  clearRateLimit(loginAccountKey(row.userId));

  await sendEmail({ to: row.user.email, ...passwordChangedEmail() });

  return NextResponse.json({ ok: true });
}
