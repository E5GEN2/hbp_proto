// Client-portal expiry rule (audit CLI-03) and dashboard feed facts (CLI-02).
import { expiryInfo, needsRenewal, canRenewNow, expiryLabel, renewalChip, expiryTone, renewalStale, parseExpectedExpiry, RENEWAL_STALE_COPY, orderPaidAt, refundDetail, DAY_MS } from '../src/lib/expiry';
import { payHold } from '../src/lib/renewal-charge';

let pass = 0, fail = 0;
function eq(label: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++; else { fail++; console.error(`✗ ${label}\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`); }
}
const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
const H = 3_600_000;
const at = (ms: number) => expiryInfo(NOW + ms, NOW)!;
const pick = (ms: number) => { const x = at(ms); return [x.daysLeft, x.expiringSoon, x.tone, x.label]; };

eq('no end date', expiryInfo(null, NOW), null);
eq('undefined', expiryInfo(undefined, NOW), null);
eq('Date and number give the same result', expiryInfo(new Date(NOW + 3 * DAY_MS), NOW), expiryInfo(NOW + 3 * DAY_MS, NOW));
eq('NaN date', expiryInfo(new Date('x'), NOW), null);

// The defect: under 12 hours left used to round to 0 days → chip "Active", no Renew.
eq('20 minutes left', pick(20 * 60_000), [1, true, 'danger', '<1h left']);
eq('exactly 1 hour left', pick(H), [1, true, 'danger', '1h left']);
eq('exactly 1 hour ago', at(-H).label, 'Expired 1h ago');
eq('3 hours left', pick(3 * H), [1, true, 'danger', '3h left']);
eq('11 hours left', pick(11 * H), [1, true, 'danger', '11h left']);
eq('23h 59m left', pick(24 * H - 60_000), [1, true, 'danger', '23h left']);
eq('exactly 1 day', pick(DAY_MS), [1, true, 'danger', '1d left']);
eq('1 day + 1 minute: not overstated', pick(DAY_MS + 60_000), [2, true, 'danger', '1d left']);
eq('1 day 6 hours', pick(30 * H), [2, true, 'danger', '1d 6h left']);
eq('47 hours', pick(47 * H), [2, true, 'danger', '1d 23h left']);
eq('exactly 2 days', pick(2 * DAY_MS), [2, true, 'danger', '2d left']);
eq('2.5 days', pick(2.5 * DAY_MS), [3, true, 'warning', '2d left']);
eq('5 days', pick(5 * DAY_MS), [5, true, 'warning', '5d left']);
eq('5 days + 1 h', pick(5 * DAY_MS + H), [6, true, '', '5d left']);
// The other edge: 7.0–7.5 days used to round to 7 → chip "Expiring" + Renew outside the tab.
eq('exactly 7 days: inside the window', pick(7 * DAY_MS), [7, true, '', '7d left']);
eq('7 days + 1 minute: outside', pick(7 * DAY_MS + 60_000), [8, false, '', '7d left']);
eq('7.4 days: outside', pick(7.4 * DAY_MS)[1], false);
eq('30 days', pick(30 * DAY_MS), [30, false, '', '30d left']);

// Past the end date.
eq('exactly at the end: past, not expiring', [at(0).past, at(0).expiringSoon, at(0).label, at(0).daysLeft], [true, false, 'Expired <1h ago', 0]);
eq('10 minutes ago', [at(-10 * 60_000).past, at(-10 * 60_000).label], [true, 'Expired <1h ago']);
eq('5 hours ago', at(-5 * H).label, 'Expired 5h ago');
eq('1 day ago', at(-DAY_MS).label, 'Expired 1d ago');
eq('2.9 days ago', at(-2.9 * DAY_MS).label, 'Expired 2d ago');
eq('past is always danger and never expiring', [at(-3 * DAY_MS).tone, at(-3 * DAY_MS).expiringSoon], ['danger', false]);
eq('past daysLeft is not positive', at(-3 * DAY_MS).daysLeft <= 0, true);
eq('just past: daysLeft is plain zero, not -0', Object.is(at(-H).daysLeft, 0), true);

// One rule for tab, chip, KPI and button.
eq('ACTIVE, 3 h left', needsRenewal('ACTIVE', NOW + 3 * H, NOW), true);
eq('ACTIVE, exactly 7 days', needsRenewal('ACTIVE', NOW + 7 * DAY_MS, NOW), true);
eq('ACTIVE, 8 days left', needsRenewal('ACTIVE', NOW + 8 * DAY_MS, NOW), false);
eq('ACTIVE, past the end: in the set', needsRenewal('ACTIVE', NOW - H, NOW), true);
eq('ACTIVE, past the end (grace): Renew button', canRenewNow('ACTIVE', NOW - H, NOW), true);
eq('ACTIVE, past the end, renewal blocked (payment hold / plan): no Renew button', canRenewNow('ACTIVE', NOW - H, NOW, true), false);
eq('ACTIVE, 3 h left, renewal blocked: no Renew button', canRenewNow('ACTIVE', NOW + 3 * H, NOW, true), false);
eq('ACTIVE, no end date: no Renew button', canRenewNow('ACTIVE', null, NOW), false);
eq('ACTIVE, 20 min left: Renew button', canRenewNow('ACTIVE', NOW + 20 * 60_000, NOW), true);
eq('ACTIVE, exactly 7 days: Renew button', canRenewNow('ACTIVE', NOW + 7 * DAY_MS, NOW), true);
eq('ACTIVE, 7 days + 1 min: no Renew button', canRenewNow('ACTIVE', NOW + 7 * DAY_MS + 60_000, NOW), false);
eq('EXPIRED: this rule does not apply', canRenewNow('EXPIRED', NOW + H, NOW), false);
eq('ACTIVE, 2 days past the end', needsRenewal('ACTIVE', NOW - 2 * DAY_MS, NOW), true);
eq('ACTIVE, no end date', needsRenewal('ACTIVE', null, NOW), false);
for (const st of ['NEW', 'PROVISIONING', 'SUSPENDED', 'EXPIRED', 'CANCELLED']) {
  eq(`${st} with 3 h left is not in the set`, needsRenewal(st, NOW + 3 * H, NOW), false);
  eq(`${st} past the end is not in the set`, needsRenewal(st, NOW - H, NOW), false);
}
eq('label: ACTIVE past the end is due, not expired', expiryLabel('ACTIVE', at(-5 * H)), 'Due 5h ago');
eq('label: ACTIVE just past the end', expiryLabel('ACTIVE', at(-60_000)), 'Due <1h ago');
eq('label: EXPIRED past the end', expiryLabel('EXPIRED', at(-5 * H)), 'Expired 5h ago');
eq('label: ACTIVE with time left', expiryLabel('ACTIVE', at(3 * H)), '3h left');
eq('label: no end date', expiryLabel('ACTIVE', null), '');
eq('label: past the end, payment confirming', expiryLabel('ACTIVE', at(-5 * H), 'confirming'), 'Payment confirming');
eq('label: past the end, payment incomplete', expiryLabel('ACTIVE', at(-5 * H), 'underpaid'), 'Payment incomplete');
eq('label: EXPIRED keeps its own wording whatever the payment', expiryLabel('EXPIRED', at(-5 * H), 'confirming'), 'Expired 5h ago');
eq('tone: past due is an alarm', expiryTone(at(-H)), 'danger');
eq('tone: past the end with a payment on its way is not', expiryTone(at(-H), 'confirming'), 'warning');
eq('tone: underpaid', expiryTone(at(-H), 'underpaid'), 'warning');
eq('tone: time left is not changed by a payment', expiryTone(at(3 * H), 'confirming'), 'danger');
eq('tone: no end date', expiryTone(null, 'confirming'), '');
eq('label: time left, payment confirming — still the time left', expiryLabel('ACTIVE', at(3 * H), 'confirming'), '3h left');
eq('chip: past due', renewalChip(at(-H)), { text: 'Past due', tone: 'danger' });
eq('chip: past the end, payment confirming', renewalChip(at(-H), 'confirming'), { text: 'Confirming', tone: 'warning' });
eq('chip: past the end, partial payment', renewalChip(at(-H), 'underpaid'), { text: 'Underpaid', tone: 'warning' });
eq('chip: 3 h left', renewalChip(at(3 * H)), { text: 'Expiring', tone: 'danger' });
eq('chip: 6 d left has no tone of its own → warning', renewalChip(at(6 * DAY_MS)), { text: 'Expiring', tone: 'warning' });

// "Already renewed" guard: a renewal request names the end date the client saw.
const E = NOW - 2 * H;
eq('stale: same end date → go on', renewalStale(E, new Date(E)), false);
eq('stale: order was renewed meanwhile → refuse', renewalStale(E, new Date(E + 30 * DAY_MS)), true);
eq('stale: 1 ms apart → refuse', renewalStale(E, new Date(E + 1)), true);
eq('stale: no expectation sent (old link) → no check', renewalStale(undefined, new Date(E + 30 * DAY_MS)), false);
eq('stale: expected none, order has none', renewalStale(null, null), false);
eq('stale: expected none, order has an end date', renewalStale(null, new Date(E)), true);
eq('stale: expected a date, order has none (clock held)', renewalStale(E, null), true);
eq('exp param: digits', parseExpectedExpiry(String(E)), E);
eq('exp param: absent', parseExpectedExpiry(undefined), undefined);
eq('exp param: empty', parseExpectedExpiry(''), undefined);
eq('exp param: not a number', parseExpectedExpiry('12a'), undefined);
eq('exp param: negative', parseExpectedExpiry('-5'), undefined);
eq('exp param: float', parseExpectedExpiry('1.5'), undefined);
eq('exp param: too long', parseExpectedExpiry('1'.repeat(17)), undefined);
eq('stale copy: this request charged nothing (no claim about earlier payments)', /This request charged nothing/.test(RENEWAL_STALE_COPY('ORD-1', '24 Jan 2027')), true);
eq('stale copy names the new end date', /now ends on 24 Jan 2027/.test(RENEWAL_STALE_COPY('ORD-1', '24 Jan 2027')), true);

// Which payments hide the Renew button (the server would refuse a renewal).
const ch = (status: string, npStatus: string | null, renewal: boolean | null) => ({ status, npStatus, createdAt: new Date(NOW), renewalDiscountApplied: renewal });
eq('hold: none', payHold([]), '');
eq('hold: under manual review', payHold([ch('MANUAL_REVIEW', null, null)]), 'confirming');
eq('hold: renewal charge, transfer seen', payHold([ch('AWAITING', 'confirming', false)]), 'confirming');
eq('hold: renewal charge, partial transfer → not "confirming"', payHold([ch('AWAITING', 'partially_paid', false)]), 'underpaid');
eq('hold: partial transfer + a payment under review → confirming', payHold([ch('AWAITING', 'partially_paid', false), ch('MANUAL_REVIEW', 'partially_paid', false)]), 'confirming');
eq('hold: renewal charge, no transfer seen → client may still renew', payHold([ch('AWAITING', 'waiting', false)]), '');
eq('hold: purchase charge awaiting is not a renewal', payHold([ch('AWAITING', 'confirming', null)]), '');

// CLI-02: paid time and refund wording.
const placed = new Date(NOW - 5 * DAY_MS);
eq('paid = the confirmation, not the placement', orderPaidAt(placed, [{ confirmedAt: new Date(NOW - 2 * DAY_MS) }]).getTime(), NOW - 2 * DAY_MS);
eq('several payments (renewals): the first confirmation', orderPaidAt(placed, [{ confirmedAt: new Date(NOW - DAY_MS) }, { confirmedAt: new Date(NOW - 3 * DAY_MS) }, { confirmedAt: null }]).getTime(), NOW - 3 * DAY_MS);
eq('no confirmed payment (comp order): placement time', orderPaidAt(placed, []).getTime(), placed.getTime());
eq('unconfirmed only: placement time', orderPaidAt(placed, [{ confirmedAt: null }]).getTime(), placed.getTime());
eq('refund names no destination', refundDetail('$60.00'), '$60.00 refunded.');

console.log(`expiry + feed facts: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
