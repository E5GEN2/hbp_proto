import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { prisma } from '@/lib/prisma';
import { nextUserId } from '@/lib/id';
import { acquisitionTag } from '@/lib/acquisition';
import { trackServerEvent } from '@/lib/track';

// Server-to-server API for the @odatai_proxy_bot Telegram bot (owner decision
// 2026-12-26: Telegram buyers pay by crypto inside the bot, without the site's
// sign-up and email code). The bot holds BOT_API_KEY; every route refuses
// without it. Unset key = the API is off.

export function botAuthorized(req: Request): boolean {
  const key = process.env.BOT_API_KEY;
  if (!key || key.length < 24) return false;
  const got = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(got), b = Buffer.from(key);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// A Telegram buyer's account: one CLIENT per Telegram user id. Its email is a
// placeholder on the reserved .invalid TLD, which sendEmail never mails
// (isUndeliverableEmail), so nothing bounces; the bot is its contact channel.
// The Telegram chat proves the contact, so it counts as verified.
export function botEmail(telegramId: string): string {
  return `tg${telegramId}@telegram.invalid`;
}

export async function botClient(input: { telegramId: string; name: string; username?: string | null; src?: string | null }) {
  const email = botEmail(input.telegramId);
  const found = await prisma.user.findUnique({ where: { email } });
  if (found) return found;
  const name = (input.name || '').trim().slice(0, 80) || `Telegram ${input.telegramId}`;
  const passwordHash = await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 10); // no password sign-in
  let user, id = '';
  for (let attempt = 0; ; attempt++) {
    id = await nextUserId();
    try {
      // The account and its balance method are created together, so a request
      // that loses the race below never leaves an account without the method.
      user = await prisma.user.create({
        data: {
          id, name, email, passwordHash, role: 'CLIENT', balance: 0,
          emailVerifiedAt: new Date(),
          telegram: input.username ? `@${input.username.replace(/^@/, '')}` : input.telegramId,
          acquisition: acquisitionTag(input.src ?? undefined) ?? 'telegram-bot',
          paymentMethods: { create: { id: `pm_balance_${id.toLowerCase()}`, kind: 'BALANCE', brand: 'Account balance', locked: true } },
        },
      });
      break;
    } catch (e) {
      if ((e as { code?: string })?.code !== 'P2002' || attempt >= 3) throw e;
      // Two first requests of one Telegram user at the same moment: the other
      // one created the account (unique email). Use it instead of failing.
      // No account under this email: the conflict was the id — take the next.
      const other = await prisma.user.findUnique({ where: { email } });
      if (other) return other;
    }
  }
  await prisma.log.create({
    data: { actorId: id, action: 'AUTH.REGISTER', objectType: 'AUTH', objectId: id, detail: `Account created by the Telegram bot for Telegram user ${input.telegramId}` },
  }).catch(() => {});
  await trackServerEvent('register_submitted', { userId: id, path: '/bot', props: { via: 'telegram-bot', src: input.src ?? null } });
  return user;
}

// Plans only the Telegram bot sells (INTERNAL, never listed on the site):
// the US remote phone rental, delivered by hand after payment (autoProvision off).
export const BOT_ONLY_PLANS: ReadonlySet<string> = new Set(['PLAN-PHONE-US-30D']);
export function botOnlyPlan(plan: { id: string; active: boolean; deletedAt: Date | null } | null | undefined): boolean {
  return !!plan && plan.active && !plan.deletedAt && BOT_ONLY_PLANS.has(plan.id);
}
