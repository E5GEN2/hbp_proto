import { TELEGRAM_SUPPORT_URL } from './support';
import { isUndeliverableEmail } from '@/lib/abuse-guard';
// Transactional email via the Resend REST API. Deliberately no SDK — this
// environment has no local Node toolchain to refresh pnpm-lock, and the API
// is a single POST.
//
// RESEND_API_KEY unset → sendEmail() logs and reports false. Callers must
// treat "not sent" as non-fatal: email never blocks a payment or an order.
// The one flow that REQUIRES email (password reset) checks emailEnabled()
// up front and tells the user recovery is unavailable instead of pretending.

import { appUrl } from './app-url';
import { BRAND_FULL, BRAND_WORDMARK } from './brand';
import { UNVERIFIED_ACCOUNT_TTL_DAYS } from './abuse-guard';

import type { EmailKind } from './notify-rules';
import { emailOn } from './notify-switches';
const RESEND_API = 'https://api.resend.com/emails';

export function emailEnabled() {
  return Boolean(process.env.RESEND_API_KEY);
}

function fromAddress() {
  return process.env.EMAIL_FROM ?? `${BRAND_FULL} <no-reply@odatai.com>`;
}

// `kind` comes from the template (every template sets it). A kind an admin
// switched off in Settings → Notifications is not sent; the caller reads
// `false`, as for any message that was not delivered. No kind = sent.
export async function sendEmail(input: { to: string; subject: string; html: string; text?: string; kind?: EmailKind }): Promise<boolean> {
  if (input.kind && !(await emailOn(input.kind))) return false;
  // Reserved domains (.invalid etc.) have no mailbox — Telegram-bot accounts
  // carry tg<id>@telegram.invalid. Never hand those to the provider.
  if (isUndeliverableEmail(input.to)) return false;
  if (!emailEnabled()) {
    console.warn(`[email] RESEND_API_KEY not set — skipped "${input.subject}" → ${input.to}`);
    return false;
  }
  try {
    const r = await fetch(RESEND_API, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: fromAddress(),
        to: [input.to],
        subject: input.subject,
        html: input.html,
        ...(input.text ? { text: input.text } : {}),
      }),
      // A hung provider must not hold the calling request open (a bulk admin
      // action awaits one send per affected client). A timeout lands in the
      // catch below like any other send failure.
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) {
      const body = await r.text().catch(() => '');
      console.error(`[email] Resend ${r.status} for "${input.subject}" → ${input.to}: ${body.slice(0, 300)}`);
      return false;
    }
    return true;
  } catch (e) {
    console.error(`[email] send failed for "${input.subject}" → ${input.to}`, e);
    return false;
  }
}

// ── Templates ────────────────────────────────────────────────────────────────
// Single-column inline-styled HTML — renders the same in Gmail/Outlook/Apple
// Mail. Brand: Odatai Proxy wordmark, soft-gold accent from the site palette.

const GOLD = '#B58A4A';
const INK = '#0A0F1D';

function shell(title: string, bodyHtml: string) {
  return `<!DOCTYPE html>
<html><body style="margin:0;padding:0;background:#f4f2ee;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f2ee;padding:32px 16px;">
<tr><td align="center">
<table role="presentation" width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;">
  <tr><td style="padding:0 8px 18px;">
    <span style="font:700 17px/1 Arial,Helvetica,sans-serif;color:${INK};letter-spacing:.4px;">${BRAND_WORDMARK}</span>
    <span style="font:700 17px/1 Arial,Helvetica,sans-serif;color:${GOLD};letter-spacing:.4px;">&nbsp;PROXY</span>
  </td></tr>
  <tr><td style="background:#ffffff;border:1px solid #e6e1d8;border-radius:12px;padding:32px;">
    <div style="font:700 19px/1.35 Arial,Helvetica,sans-serif;color:${INK};margin-bottom:14px;">${title}</div>
    ${bodyHtml}
  </td></tr>
  <tr><td style="padding:18px 8px 0;font:400 12px/1.6 Arial,Helvetica,sans-serif;color:#8a8477;">
    Need help? Message support on <a href="${TELEGRAM_SUPPORT_URL}" style="color:${GOLD};">Telegram</a>.<br>
    You received this email because of activity on your ${BRAND_FULL} account.
  </td></tr>
</table>
</td></tr>
</table>
</body></html>`;
}

// For interpolating free-text (admin-typed reasons) into email HTML.
export function escapeHtml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function p(text: string) {
  return `<div style="font:400 14px/1.6 Arial,Helvetica,sans-serif;color:#3d3a33;margin:0 0 14px;">${text}</div>`;
}

function cta(label: string, href: string) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 14px;"><tr>
<td style="background:${INK};border-radius:8px;">
<a href="${href}" style="display:inline-block;padding:12px 26px;font:600 14px/1 Arial,Helvetica,sans-serif;color:#ffffff;text-decoration:none;">${label}</a>
</td></tr></table>`;
}

export function passwordResetEmail(link: string) {
  return {
    kind: 'security' as EmailKind,
    subject: `Reset your ${BRAND_FULL} password`,
    html: shell(
      'Reset your password',
      p(`We received a request to reset the password for your ${BRAND_FULL} account. Click the button below to choose a new one.`) +
      cta('Set new password', link) +
      p(`This link expires in <strong>60 minutes</strong> and can be used once. If the button doesn't work, copy this address into your browser:<br><a href="${link}" style="color:${GOLD};word-break:break-all;">${link}</a>`) +
      p('If you didn’t request this, you can safely ignore this email — your password stays unchanged.'),
    ),
    text: `Reset your ${BRAND_FULL} password: ${link}\nThe link expires in 60 minutes. If you didn't request this, ignore this email.`,
  };
}

// Signup email-ownership proof (owner revision 2026-07-22): one email carries
// BOTH ways to confirm — the 6-digit code (typed on /verify) and the magic
// link. Transactional — never pref-gated.
export function emailVerificationEmail(code: string, link: string, ttlMinutes: number) {
  return {
    kind: 'security' as EmailKind,
    subject: `Verify your ${BRAND_FULL} email`,
    html: shell(
      'Confirm your email',
      p('Enter this code on the verification page to activate your account:') +
      `<div style="font:700 30px/1.2 'SF Mono',Menlo,Consolas,monospace;letter-spacing:8px;color:${INK};background:#f4f2ee;border:1px solid #e6e1d8;border-radius:10px;padding:16px 20px;text-align:center;margin:0 0 14px;">${code}</div>` +
      p('Or simply click the button:') +
      cta('Verify email', link) +
      p(`The code and link expire in <strong>${ttlMinutes} minutes</strong>. If the button doesn't work, copy this address into your browser:<br><a href="${link}" style="color:${GOLD};word-break:break-all;">${link}</a>`) +
      p(`If you didn’t create a ${BRAND_FULL} account, you can safely ignore this email — an account that is not confirmed is removed after ${UNVERIFIED_ACCOUNT_TTL_DAYS} days.`),
    ),
    text: `Your ${BRAND_FULL} verification code: ${code}\nOr verify by link: ${link}\nThe code and link expire in ${ttlMinutes} minutes. If you didn't sign up, ignore this email: an account that is not confirmed is removed after ${UNVERIFIED_ACCOUNT_TTL_DAYS} days.`,
  };
}

export function welcomeEmail(name: string) {
  return {
    kind: 'welcome' as EmailKind,
    subject: `Welcome to ${BRAND_FULL}`,
    html: shell(
      `Welcome, ${name}!`,
      p(`Your ${BRAND_FULL} account is ready. Order mobile proxies, manage credentials and track renewals from your dashboard.`) +
      cta('Open dashboard', appUrl('/dashboard')) +
      p('Questions? Our support team is one message away on Telegram.'),
    ),
    text: `Welcome to ${BRAND_FULL}, ${name}! Your account is ready: ${appUrl('/dashboard')}`,
  };
}

export function orderPaidEmail(orderId: string, active: boolean) {
  return {
    kind: 'orderPaid' as EmailKind,
    subject: `Payment received — order ${orderId}`,
    html: shell(
      'Payment received',
      p(`Your crypto payment for order <strong>${orderId}</strong> is confirmed.`) +
      p(active
        ? 'Your proxies are active — credentials are available on the order page.'
        : 'Our team is preparing your proxies. Typical delivery is within 24 hours — we’ll notify you the moment they’re live.') +
      cta('View order', appUrl(`/orders/${orderId}`)),
    ),
    text: `Payment for order ${orderId} confirmed. ${active ? 'Your proxies are active.' : 'Provisioning is in progress.'} ${appUrl(`/orders/${orderId}`)}`,
  };
}

// The delivery notice — the promise orderPaidEmail makes ("we'll notify you
// the moment they're live") and resumeOrder repeats ("we'll notify you when
// they're ready"). Until now that moment only ever produced an in-app bell, so
// a client whose order is fulfilled by hand — the normal case — had to be
// watching the portal to find out. Two variants, mirroring the sweep's own
// backfill wording: the first fill ACTIVATES the order, a later one RESTORES a
// deficit. See the gating note at the call site (transitions.assignProxyManually).
export function proxiesReadyEmail(orderId: string, qty: number, restored: boolean) {
  const count = `${qty} mobile ${qty === 1 ? 'proxy' : 'proxies'}`;
  return {
    kind: 'proxiesReady' as EmailKind,
    subject: restored ? `Proxies restored — order ${orderId}` : `Your proxies are ready — order ${orderId}`,
    html: shell(
      restored ? 'Proxies restored' : 'Your proxies are ready',
      p(restored
        ? `Order <strong>${orderId}</strong> is back to its full ${count} — the replacement is attached and live.`
        : `${count} ${qty === 1 ? 'is' : 'are'} now live on order <strong>${orderId}</strong>.`) +
      p('Your credentials — host, port, login, password and the rotation link — are under Assigned Proxies on the order page.') +
      cta('View order', appUrl(`/orders/${orderId}`)),
    ),
    text: restored
      ? `Order ${orderId} is back to its full ${count}. Credentials: ${appUrl(`/orders/${orderId}`)}`
      : `${count} ${qty === 1 ? 'is' : 'are'} live on order ${orderId}. Credentials: ${appUrl(`/orders/${orderId}`)}`,
  };
}

export function orderRenewedEmail(orderId: string, newExpiry: string) {
  return {
    kind: 'orderPaid' as EmailKind,
    subject: `Order ${orderId} renewed`,
    html: shell(
      'Order renewed',
      p(`Your renewal payment is confirmed. Order <strong>${orderId}</strong> now runs until <strong>${newExpiry}</strong>.`) +
      cta('View order', appUrl(`/orders/${orderId}`)),
    ),
    text: `Order ${orderId} renewed — new expiry ${newExpiry}. ${appUrl(`/orders/${orderId}`)}`,
  };
}

export function renewalReminderEmail(orderId: string, expiresOn: string) {
  return {
    kind: 'renewalReminder' as EmailKind,
    subject: `Order ${orderId} expires soon`,
    html: shell(
      'Renewal reminder',
      p(`Order <strong>${orderId}</strong> expires on <strong>${expiresOn}</strong>. Renew before then to keep your proxies — after expiry they are released and a later renewal assigns fresh ones.`) +
      cta('Renew now', appUrl(`/orders/${orderId}`)),
    ),
    text: `Order ${orderId} expires on ${expiresOn}. Renew to keep your proxies: ${appUrl(`/orders/${orderId}`)}`,
  };
}

export function autoRenewedEmail(orderId: string, newExpiry: string, via: string) {
  return {
    kind: 'autoRenew' as EmailKind,
    subject: `Order ${orderId} auto-renewed`,
    html: shell(
      'Order auto-renewed',
      p(`Your order <strong>${orderId}</strong> was renewed automatically (${via}). It now runs until <strong>${newExpiry}</strong>.`) +
      cta('View order', appUrl(`/orders/${orderId}`)),
    ),
    text: `Order ${orderId} auto-renewed (${via}) — new expiry ${newExpiry}. ${appUrl(`/orders/${orderId}`)}`,
  };
}

export function autoRenewFailedGraceEmail(orderId: string, graceEnd: string, reason: string) {
  return {
    kind: 'autoRenew' as EmailKind,
    subject: `Action needed — auto-renew failed for ${orderId}`,
    html: shell(
      'Auto-renew failed',
      p(`We couldn’t renew order <strong>${orderId}</strong> automatically: ${reason}.`) +
      p(`Your proxies <strong>keep working until ${graceEnd}</strong>. Top up your balance and we’ll retry, or renew manually from the order page.`) +
      cta('Renew now', appUrl(`/orders/${orderId}`)),
    ),
    text: `Auto-renew failed for ${orderId}: ${reason}. Proxies keep working until ${graceEnd} — top up your balance or renew manually: ${appUrl(`/orders/${orderId}`)}`,
  };
}

export function autoRenewFailedExpiredEmail(orderId: string) {
  return {
    kind: 'autoRenew' as EmailKind,
    subject: `Order ${orderId} expired — auto-renew could not complete`,
    html: shell(
      'Order expired',
      p(`We couldn’t renew order <strong>${orderId}</strong> automatically and its term has ended.`) +
      p('You can renew it manually from the order page — your configuration is preserved.') +
      cta('Renew order', appUrl(`/orders/${orderId}`)),
    ),
    text: `Order ${orderId} expired — auto-renew could not complete. Renew manually: ${appUrl(`/orders/${orderId}`)}`,
  };
}

// Generic incident notice (P1-4): proxy faulty/replaced/released, maintenance,
// order suspend/resume. The ONLY email class gated by User.emailIncidents —
// callers check the pref before queueing; transactional mail never gates.
export function incidentEmail(subject: string, lines: string[], linkPath: string, linkLabel = 'View details') {
  return {
    kind: 'incident' as EmailKind,
    subject,
    html: shell(subject, lines.map(p).join('') + cta(linkLabel, appUrl(linkPath))),
    text: `${lines.map(l => l.replace(/<[^>]+>/g, '')).join(' ')} ${appUrl(linkPath)}`,
  };
}

// Security notice on a completed password change (transactional, never gated).
// The Settings page promises exactly this alert — now it exists.
export function passwordChangedEmail() {
  return {
    kind: 'security' as EmailKind,
    subject: `Your ${BRAND_FULL} password was changed`,
    html: shell(
      'Password changed',
      p(`The password for your ${BRAND_FULL} account was just changed.`) +
      p('If this was you, no action is needed. If you did NOT do this, reset your password immediately and contact support.') +
      cta('Reset password', appUrl('/forgot')),
    ),
    text: `Your ${BRAND_FULL} password was changed. If this wasn't you, reset it immediately: ${appUrl('/forgot')}`,
  };
}

export function depositConfirmedEmail(amount: string, newBalance: string) {
  return {
    kind: 'balance' as EmailKind,
    subject: 'Balance top-up confirmed',
    html: shell(
      'Top-up confirmed',
      p(`Your crypto deposit of <strong>${amount}</strong> is confirmed. New balance: <strong>${newBalance}</strong>.`) +
      cta('View billing', appUrl('/billing')),
    ),
    text: `Deposit of ${amount} confirmed. New balance: ${newBalance}. ${appUrl('/billing')}`,
  };
}

// A renewal crypto charge that arrived AFTER its window (resurrected) is credited
// to balance rather than auto-applied (it could double-extend an order that was
// renewed meanwhile). Say so plainly — an order-agnostic "top-up confirmed" mail
// would read as an unsolicited deposit for an order that looks un-renewed.
// A second payment landed on a TRIAL order that was already paid (the client
// asked for a fresh address and paid both). A trial is not renewed, so the
// money is on the balance — and the mail must not say "renew".
export function trialExtraChargeCreditedEmail(amount: string, newBalance: string, orderId: string) {
  return {
    kind: 'balance' as EmailKind,
    subject: 'Your payment was added to your balance',
    html: shell(
      'Payment credited to your balance',
      p(`We received a second payment of <strong>${amount}</strong> for trial order <strong>${orderId}</strong>, which was already paid. A trial is not renewed, so we added this payment to your account balance. New balance: <strong>${newBalance}</strong>.`) +
      p('You can use it for a regular plan whenever you are ready.') +
      cta('Browse plans', appUrl('/catalog')),
    ),
    text: `We received a second payment of ${amount} for trial order ${orderId}, which was already paid. It was added to your balance (new balance ${newBalance}). Use it for a regular plan: ${appUrl('/catalog')}`,
  };
}

export function lateRenewalCreditedEmail(amount: string, newBalance: string, orderId: string) {
  return {
    kind: 'balance' as EmailKind,
    subject: 'Your payment was added to your balance',
    html: shell(
      'Payment credited to your balance',
      p(`Your payment of <strong>${amount}</strong> for order <strong>${orderId}</strong> arrived after its renewal window, so we added it to your account balance instead of renewing automatically. New balance: <strong>${newBalance}</strong>.`) +
      p(`You can renew ${orderId} from your balance whenever you're ready.`) +
      cta('View order', appUrl(`/orders/${orderId}`)),
    ),
    text: `Your payment of ${amount} for order ${orderId} arrived after its renewal window and was added to your balance (new balance ${newBalance}). Renew it from your balance any time: ${appUrl(`/orders/${orderId}`)}`,
  };
}
