// Settings → Notifications: the two lists, the stored shape, and that every
// e-mail template names a kind the form knows.
import {
  OPS_ALERTS, CLIENT_EMAILS, isSecurityAlert, readNotifyState, writeNotifyState, notifyLocked, isOpsAlertKind, isEmailKind,
} from '../src/lib/notify-rules';
import * as E from '../src/lib/email';

let pass = 0, fail = 0;
function eq(name: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++; else { fail++; console.error(`FAIL ${name}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`); }
}

const all = readNotifyState(null);
eq('no row: every alert and e-mail is on', [Object.values(all.ops).every(Boolean), Object.values(all.email).every(Boolean)], [true, true]);
eq('the tables list every kind', [Object.keys(all.ops), Object.keys(all.email)], [Object.keys(OPS_ALERTS), Object.keys(CLIENT_EMAILS)]);
eq('junk values mean on', readNotifyState({ ops: { newOrder: 0, crypto: 'false', adminSignIn: null }, email: 'x' }).ops, all.ops);
eq('junk row shapes mean on', [readNotifyState('x'), readNotifyState([]), readNotifyState({ ops: [] })].map(s => Object.values(s.ops).every(Boolean)), [true, true, true]);
eq('explicit false is off', readNotifyState({ ops: { newOrder: false }, email: { welcome: false } }), { ops: { ...all.ops, newOrder: false }, email: { ...all.email, welcome: false } });
eq('locked kinds are on whatever is stored', [readNotifyState({ ops: { sweepErrors: false } }).ops.sweepErrors, readNotifyState({ email: { security: false } }).email.security], [true, true]);
eq('locked kinds give a reason; others do not', [!!notifyLocked('ops', 'sweepErrors'), !!notifyLocked('email', 'security'), notifyLocked('ops', 'newOrder'), notifyLocked('email', 'welcome'), notifyLocked('ops', 'nope')], [true, true, null, null, null]);

let v = writeNotifyState(null, 'ops', 'newOrder', false);
eq('switch off: only the off kind is stored', v, { ops: { newOrder: false }, email: {} });
v = writeNotifyState(v, 'email', 'welcome', false);
eq('a second switch keeps the first', v, { ops: { newOrder: false }, email: { welcome: false } });
v = writeNotifyState(v, 'ops', 'newOrder', true);
eq('switch on removes the entry', v, { ops: {}, email: { welcome: false } });
eq('a locked kind cannot be stored off', [writeNotifyState(null, 'ops', 'sweepErrors', false), writeNotifyState(null, 'email', 'security', false)], [{ ops: {}, email: {} }, { ops: {}, email: {} }]);
eq('an unknown kind is ignored, junk is dropped', writeNotifyState({ ops: { nope: false, newOrder: false }, extra: 1 }, 'ops', 'alsoNope', false), { ops: { newOrder: false }, email: {} });
eq('a kind of the other group is ignored', writeNotifyState(null, 'ops', 'welcome', false), { ops: {}, email: {} });
eq('prototype names are not kinds', [isOpsAlertKind('constructor'), isEmailKind('toString'), isOpsAlertKind('__proto__'), isEmailKind(1)], [false, false, false, false]);

eq('alerts that watch the admin accounts', Object.keys(OPS_ALERTS).filter(isSecurityAlert), ['adminSignIn', 'authAbuse']);
eq('an e-mail kind or junk is not a security alert', [isSecurityAlert('security'), isSecurityAlert('constructor')], [false, false]);

// Every template sets a kind from the list, so no e-mail can skip the switch.
const templates: Record<string, { kind?: string }> = {
  passwordResetEmail: E.passwordResetEmail('https://x'), emailVerificationEmail: E.emailVerificationEmail('123456', 'https://x', 30),
  welcomeEmail: E.welcomeEmail('A'), orderPaidEmail: E.orderPaidEmail('ORD-1', true), proxiesReadyEmail: E.proxiesReadyEmail('ORD-1', 1, false),
  orderRenewedEmail: E.orderRenewedEmail('ORD-1', '1 Jan'), renewalReminderEmail: E.renewalReminderEmail('ORD-1', '1 Jan'),
  autoRenewedEmail: E.autoRenewedEmail('ORD-1', '1 Jan', 'balance'), autoRenewFailedGraceEmail: E.autoRenewFailedGraceEmail('ORD-1', '1 Jan', 'x'),
  autoRenewFailedExpiredEmail: E.autoRenewFailedExpiredEmail('ORD-1'), incidentEmail: E.incidentEmail('s', ['l'], '/orders'),
  passwordChangedEmail: E.passwordChangedEmail(), depositConfirmedEmail: E.depositConfirmedEmail('$1', '$2'),
  trialExtraChargeCreditedEmail: E.trialExtraChargeCreditedEmail('$1', '$2', 'ORD-1'), lateRenewalCreditedEmail: E.lateRenewalCreditedEmail('$1', '$2', 'ORD-1'),
};
const exported = Object.keys(E).filter(k => /Email$/.test(k) && k !== 'sendEmail');
eq('the test covers every exported template', exported.filter(k => !(k in templates)), []);
eq('every template has a known kind', Object.entries(templates).filter(([, t]) => !isEmailKind(t.kind)).map(([k]) => k), []);
eq('account-access e-mails are the locked kind', ['passwordResetEmail', 'emailVerificationEmail', 'passwordChangedEmail'].map(k => templates[k].kind), ['security', 'security', 'security']);
eq('no other template is the locked kind', Object.entries(templates).filter(([, t]) => t.kind === 'security').length, 3);

console.log(`notify: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
