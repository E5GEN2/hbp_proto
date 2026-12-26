// Settings → Notifications: which operator alerts and which client e-mails
// the system sends. Pure file (no database, no env) — the form, the server
// action, the senders and the tests all read these two lists.
//
// One SystemSetting row, key NOTIFY_KEY, value { ops: {<kind>: false}, email:
// {<kind>: false} }. Only `false` is stored as "off"; a missing row, a missing
// kind or any other value means ON, which is how the system worked before
// these switches existed.

export const NOTIFY_KEY = 'notifications';

// `security`: the alert watches the admin accounts themselves. It can be
// switched off, but the admin chat is told who did it (settings-actions.ts).
type Def = { label: string; desc: string; locked?: string; security?: boolean };

/** Telegram alerts to the operators' chat. */
export const OPS_ALERTS = {
  newOrder:     { label: 'New paid order', desc: 'A client paid for an order, or an admin created one and marked it paid.' },
  crypto:       { label: 'Crypto payment needs attention', desc: 'Partial or late payment, or a provider notice that does not match the provider API.' },
  adminSignIn:  { label: 'Admin sign-in', desc: 'Every sign-in to an admin account.', security: true },
  authAbuse:    { label: 'Sign-in and sign-up abuse', desc: 'Bursts of failed sign-ins or new accounts, and accounts slowed down after many wrong passwords.', security: true },
  resetWaiting: { label: 'Credential reset needs a person', desc: 'A proxy is held after a rental because its password or rotation link could not be changed, or it does not answer.' },
  proxyHealth:  { label: 'Proxy stopped or started answering', desc: 'Result of the background connection check.' },
  credentials:  { label: 'Client password or link change needs a person', desc: 'A change made by a client ended with an unknown result or a broken rotation link.' },
  sweepErrors:  { label: 'Background job errors', desc: 'The 5-minute job failed on a step.', locked: 'Always on: this is the only signal that the automation itself is broken.' },
} as const satisfies Record<string, Def>;

/** E-mails to clients. The portal bell is not affected by these switches. */
export const CLIENT_EMAILS = {
  security:    { label: 'Address confirmation, password reset, password changed', desc: 'Account access and security.', locked: 'Always on: without these a client cannot confirm the address or get back into the account.' },
  welcome:     { label: 'Welcome', desc: 'Sent once, after the address is confirmed.' },
  orderPaid:   { label: 'Order paid or renewed', desc: 'Sent when a crypto payment for an order or a renewal is confirmed.' },
  proxiesReady:{ label: 'Proxies delivered', desc: 'Sent when the proxies of an order are assigned or restored. The "restored" e-mail also follows the client’s own incident switch.' },
  balance:     { label: 'Balance credited', desc: 'Crypto top-up confirmed, or a late payment returned to the balance.' },
  renewalReminder: { label: 'Renewal reminder', desc: 'Sent before an order expires. A client can also switch this off for their own account.' },
  autoRenew:   { label: 'Auto-renew result', desc: 'Renewed, or failed and now in grace or expired.' },
  incident:    { label: 'Order and proxy incidents', desc: 'Order suspended or resumed; proxy faulty, replaced, released or in maintenance. A client can also switch this off for their own account.' },
} as const satisfies Record<string, Def>;

export type OpsAlertKind = keyof typeof OPS_ALERTS;
export type EmailKind = keyof typeof CLIENT_EMAILS;
export type NotifyGroup = 'ops' | 'email';
export type NotifyState = { ops: Record<OpsAlertKind, boolean>; email: Record<EmailKind, boolean> };

const own = (o: object, k: unknown): k is string => typeof k === 'string' && Object.prototype.hasOwnProperty.call(o, k);
export const isOpsAlertKind = (k: unknown): k is OpsAlertKind => own(OPS_ALERTS, k);
export const isEmailKind = (k: unknown): k is EmailKind => own(CLIENT_EMAILS, k);

export function notifyLocked(group: NotifyGroup, kind: string): string | null {
  const d: Def | undefined = group === 'ops' ? (isOpsAlertKind(kind) ? OPS_ALERTS[kind] : undefined) : (isEmailKind(kind) ? CLIENT_EMAILS[kind] : undefined);
  return d?.locked ?? null;
}

/** Stored value → the full on/off table. Anything that is not an explicit
 *  `false` is ON; a locked kind is ON whatever is stored. */
export function readNotifyState(stored: unknown): NotifyState {
  const v = (stored && typeof stored === 'object' ? stored : {}) as { ops?: unknown; email?: unknown };
  const part = (defs: Record<string, Def>, raw: unknown) => {
    const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    return Object.fromEntries(Object.keys(defs).map(k => [k, defs[k].locked ? true : !(own(r, k) && r[k] === false)]));
  };
  return { ops: part(OPS_ALERTS, v.ops) as NotifyState['ops'], email: part(CLIENT_EMAILS, v.email) as NotifyState['email'] };
}

/** The value to store after one switch is set. Keeps only known, unlocked
 *  kinds that are off, so the row never grows and never holds junk. */
export function writeNotifyState(stored: unknown, group: NotifyGroup, kind: string, on: boolean): { ops: Record<string, false>; email: Record<string, false> } {
  const s = readNotifyState(stored);
  if (group === 'ops' && isOpsAlertKind(kind) && !notifyLocked('ops', kind)) s.ops[kind] = on;
  if (group === 'email' && isEmailKind(kind) && !notifyLocked('email', kind)) s.email[kind] = on;
  const offOnly = (t: Record<string, boolean>) => Object.fromEntries(Object.keys(t).filter(k => !t[k]).map(k => [k, false as const]));
  return { ops: offOnly(s.ops), email: offOnly(s.email) };
}

/** Operator alerts that watch the admin accounts themselves. */
export function isSecurityAlert(kind: string): boolean {
  return isOpsAlertKind(kind) && (OPS_ALERTS[kind] as Def).security === true;
}
