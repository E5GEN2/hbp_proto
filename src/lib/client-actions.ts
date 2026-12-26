'use server';

import { parseTelegramHandle } from './telegram-handle';
import { guarded } from './action-guard';

import { revalidatePath } from 'next/cache';
import { getServerSession } from 'next-auth';
import bcrypt from 'bcryptjs';
import { authOptions } from './auth';
import { prisma } from './prisma';
import { mockPaymentsAllowed, enabledProviders } from './runtime-flags';
import { npEnabled, npCreatePayment, npCoin, CRYPTO_MIN_USD, type NpDirectPayment } from './nowpayments';
import { sendEmail, passwordChangedEmail } from './email';
import { headers } from 'next/headers';
import { changeDetail } from './abuse-guard';
import { passwordPolicyError } from './password-policy';
import { creditBalance, roundCents } from './balance';
import { retryAutoRenewAfterTopUp } from './auto-renew';
import { money } from './money';
import { nextPaymentId, nextInvoiceId } from './id';
import * as T from './transitions';

async function getClientUserId() {
  const session = await getServerSession(authOptions);
  if (!session) throw new Error('Not signed in');
  if (session.user.role !== 'CLIENT') throw new Error('This action is for client accounts only');
  if (!session.user.emailVerified) throw new Error('Verify your email to continue');
  return session.user.id;
}

function bust() {
  revalidatePath('/dashboard');
  revalidatePath('/orders');
  revalidatePath('/proxies');
  revalidatePath('/billing');
  revalidatePath('/settings');
  // NOTE deliberately no '/admin' revalidation: these are CLIENT-only actions,
  // the Router Cache is per-browser (a client invalidating admin routes buys
  // nothing), and admin pages are fully dynamic anyway. Each revalidatePath
  // adds in-band work to the action response — the renew-redirect measured
  // ~12s with six of them.
}

export const clientCancelOrderAction = guarded(async function clientCancelOrderAction(orderId: string) {
  const clientId = await getClientUserId();
  const r = await T.clientCancelNewOrder({ orderId, clientId });
  bust();
  return r;
});

export const clientToggleAutoRenewAction = guarded(async function clientToggleAutoRenewAction(orderId: string, on: boolean) {
  const clientId = await getClientUserId();
  const r = await T.clientToggleAutoRenew({ orderId, clientId, on });
  bust();
  return r;
});

export const clientRequestRefundAction = guarded(async function clientRequestRefundAction(paymentId: string, reason: string) {
  const clientId = await getClientUserId();
  const r = await T.clientRequestRefund({ paymentId, clientId, reason });
  bust();
  return r;
});

export const clientRequestReplacementAction = guarded(async function clientRequestReplacementAction(proxyId: string, reason: string) {
  const clientId = await getClientUserId();
  const r = await T.clientRequestReplacement({ proxyId, clientId, reason });
  bust();
  return r;
});

export const clientRenewOrderAction = guarded(async function clientRenewOrderAction(orderId: string, expectedExpiresAt?: number | null) {
  const clientId = await getClientUserId();
  const expected = expectedExpiresAt === null || (typeof expectedExpiresAt === 'number' && Number.isFinite(expectedExpiresAt)) ? expectedExpiresAt : undefined;
  const r = await T.clientRenewOrder({ orderId, clientId, expectedExpiresAt: expected });
  // The insufficient-balance branch only computes a checkout redirect — no DB
  // write happened, so skip revalidation entirely: the client is navigating
  // away and every busted path made them wait for it (~12s, audit follow-up).
  if (!('redirect' in r && r.redirect)) bust();
  return r;
});

export type ProfileSaveInput = {
  name?: string;
  telegram?: string | null;
  country?: string | null;
};

export const saveProfileAction = guarded(async function saveProfileAction(input: ProfileSaveInput) {
  const clientId = await getClientUserId();
  // One rule with the sign-up form (lib/telegram-handle).
  const tg = parseTelegramHandle(input.telegram);
  if (tg.error) throw new Error(tg.error);
  await prisma.user.update({
    where: { id: clientId },
    data: {
      ...(input.name !== undefined && { name: input.name.trim() }),
      ...(input.telegram !== undefined && { telegram: tg.value }),
      ...(input.country !== undefined && { country: input.country || null }),
    },
  });
  await prisma.log.create({
    data: { actorId: clientId, action: 'CLIENT.UPDATE', objectType: 'CLIENT', objectId: clientId, detail: 'Profile updated by client' },
  });
  bust();
  return { ok: true };
});

// First x-forwarded-for hop, same contract as clientIp() in rate-limit.ts.
async function requestIp(): Promise<string> {
  try {
    const h = await headers();
    return h.get('x-forwarded-for')?.split(',')[0]?.trim() || h.get('x-real-ip')?.trim() || 'unknown';
  } catch { return 'unknown'; }
}

export const changePasswordAction = guarded(async function changePasswordAction(currentPassword: string, newPassword: string) {
  const policyErr = passwordPolicyError(newPassword ?? '');
  if (policyErr) throw new Error(policyErr);
  const clientId = await getClientUserId();
  // Re-authenticate before changing: a left-open or hijacked session must not
  // be able to take over the account by silently swapping the password (B-7).
  const me = await prisma.user.findUnique({ where: { id: clientId } });
  if (!me) throw new Error('Not signed in');
  const ok = await bcrypt.compare(currentPassword ?? '', me.passwordHash);
  if (!ok) throw new Error('Current password is incorrect');
  const passwordHash = await bcrypt.hash(newPassword, 10);
  await prisma.user.update({ where: { id: clientId }, data: { passwordHash } });
  await prisma.log.create({
    // The address is recorded: a password change revokes the addresses that
    // signed in before it (auth.ts isKnownIp), and this one must stay known.
    data: { actorId: clientId, action: 'AUTH.PASSWORD_CHANGE', objectType: 'AUTH', objectId: clientId, detail: changeDetail(await requestIp()) },
  });
  // Security notice — transactional (never pref-gated). The Settings page has
  // promised this alert since day one; until P1-4 it never existed. Best-effort:
  // a mail failure must not fail the completed password change.
  await sendEmail({ to: me.email, ...passwordChangedEmail() });
  return { ok: true };
});

export const saveNotifPrefsAction = guarded(async function saveNotifPrefsAction(prefs: {
  emailRenewal?: boolean;
  emailIncidents?: boolean;
  emailMarketing?: boolean;
  telegramAll?: boolean;
}) {
  const clientId = await getClientUserId();
  // Explicit allowlist (adversarial review R2, P1): the TS shape is erased at
  // runtime and server actions accept caller-controlled JSON, so spreading
  // `prefs` straight into user.update let a scripted call write ANY User
  // column onto the caller's own row — clientDiscountPct (self-granted
  // pricing), balance, role. Only these four booleans pass; anything else,
  // including non-boolean values for them, is dropped.
  const data: { emailRenewal?: boolean; emailIncidents?: boolean; emailMarketing?: boolean; telegramAll?: boolean } = {};
  for (const k of ['emailRenewal', 'emailIncidents', 'emailMarketing', 'telegramAll'] as const) {
    if (typeof prefs?.[k] === 'boolean') data[k] = prefs[k];
  }
  if (Object.keys(data).length > 0) {
    await prisma.user.update({ where: { id: clientId }, data });
  }
  await prisma.log.create({
    data: { actorId: clientId, action: 'CLIENT.UPDATE', objectType: 'CLIENT', objectId: clientId, detail: 'Notification prefs updated by client' },
  });
  bust();
  return { ok: true };
});

export const depositAction = guarded(async function depositAction({ amount: rawAmount, method, payCoin }: { amount: number; method: 'card' | 'crypto'; payCoin?: string }) {
  // 2dp-normalize before ANY use — payment.gross, the ledger row and the
  // credit must all carry the identical value (review find).
  const amount = roundCents(rawAmount);
  const clientId = await getClientUserId();
  if (method === 'card' && !mockPaymentsAllowed()) throw new Error('Card top-ups are not available yet — use crypto or contact support.');
  // Admin provider toggles gate NEW charges (audit B-4)
  const providers = await enabledProviders();
  if (method === 'card' && !providers.stripe) throw new Error('Card top-ups are currently disabled.');
  if (method === 'crypto' && !providers.crypto) throw new Error('Crypto top-ups are currently disabled.');
  if (!Number.isFinite(amount) || amount < 1 || amount > 10000) throw new Error('Deposit must be between $1 and $10,000');
  const me = await prisma.user.findUnique({ where: { id: clientId } });
  if (!me) throw new Error('Not found');

  const payId = await nextPaymentId();
  const invId = await nextInvoiceId();

  const isInstant = method === 'card';
  const now = new Date();

  // Real crypto top-up: NOWPayments direct payment — the client pays on OUR
  // page (no redirect); balance is credited by the IPN webhook once the
  // transfer lands, never by the client.
  let npPay: NpDirectPayment | null = null;
  if (method === 'crypto' && npEnabled()) {
    const coin = npCoin(payCoin);
    if (!coin) throw new Error('Pick the cryptocurrency you want to pay with.');
    // Flat crypto floor (NP per-coin minimums are unreliable) — see CRYPTO_MIN_USD.
    if (amount < CRYPTO_MIN_USD) throw new Error(`Minimum crypto top-up is $${CRYPTO_MIN_USD}.`);
    npPay = await npCreatePayment({
      amountUsd: amount,
      payCurrency: coin.code,
      paymentId: payId,
      description: `Balance top-up ${money(amount)}`,
    });
  }
  const externalRef = npPay ? npPay.npPaymentId : null;

  await prisma.$transaction(async tx => {
    await tx.payment.create({
      data: {
        id: payId,
        kind: 'TOPUP',
        orderId: null,
        clientId,
        provider: method === 'card' ? 'Stripe' : npEnabled() ? 'NOWPayments' : 'CoinPayments',
        method: method === 'card' ? 'Wallet top-up' : npEnabled() ? 'Crypto' : 'USDT-TRC20',
        gross: amount, fees: 0, net: amount,
        status: isInstant ? 'CONFIRMED' : 'AWAITING',
        confirmedAt: isInstant ? now : null,
        externalRef,
        payCurrency: npPay?.payCurrency ?? null,
        payAmount: npPay?.payAmount ?? null,
        payAddress: npPay?.payAddress ?? null,
        payinExtraId: npPay?.payinExtraId ?? null,
        payExpiresAt: npPay?.expiresAt ?? null,
      },
    });
    if (isInstant) {
      // Atomic credit (P1-1) — the old absolute write from the pre-tx `me`
      // read lost one of two concurrent deposits.
      const newBal = await creditBalance(tx, clientId, amount);
      await tx.balanceLedgerEntry.create({
        data: { userId: clientId, op: 'TOPUP', amount, balanceAfter: newBal, refPaymentId: payId, note: `Deposit ${method}` },
      });
      await tx.invoice.create({ data: { id: invId, paymentId: payId, orderId: null, clientId, amount } });
      await tx.notification.create({
        data: { id: `n${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, userId: clientId,
                title: `Deposit of ${money(amount)} added to your balance · new bal ${money(newBal)}`,
                kind: 'SUCCESS', link: '/billing' },
      });
    }
    await tx.log.create({
      data: { actorId: clientId, action: isInstant ? 'PAYMENT.CONFIRM' : 'PAYMENT.PENDING', objectType: 'PAYMENT', objectId: payId,
              detail: `Deposit ${method} · ${money(amount)}` },
    });
  });

  // An instant (already-credited) top-up may cover a grace-window order whose
  // auto-renew failed for lack of funds — retry immediately, not on the 24h sweep.
  if (isInstant) await retryAutoRenewAfterTopUp(clientId);

  bust();
  return {
    ok: true, paymentId: payId, instant: isInstant,
    ...(npPay ? {
      payment: {
        paymentId: payId,
        payCurrency: npPay.payCurrency,
        payAmount: npPay.payAmount,
        payAddress: npPay.payAddress,
        payinExtraId: npPay.payinExtraId,
        payExpiresAt: npPay.expiresAt ? npPay.expiresAt.getTime() : null,
      },
    } : {}),
  };
});
