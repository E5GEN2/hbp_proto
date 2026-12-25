// Standalone assertion test for the Admin → Settings rules (no test runner in
// the repo — same pattern as test-grace.ts).
// Run: pnpm exec tsx scripts/test-settings.ts
import {
  SETTINGS_TABS, resolveSettingsTab,
  SYSTEM_SWITCHES, isSystemSwitchKey, readSystemSwitch,
  validateGraceInput, graceChanges, graceShortened, fmtHours, GRACE_HOURS_MAX,
  isManagedCatalogKind, cleanCatalogValue, inUseMessage, CATALOG_VALUE_MAX,
} from '../src/lib/settings-rules';

let pass = 0, fail = 0;
function eq(label: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; } else { fail++; console.error(`✗ ${label}\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`); }
}

// ── Tabs ────────────────────────────────────────────────────────────────────
eq('six tabs', SETTINGS_TABS.map(t => t.v), ['orders', 'payments', 'catalog', 'banner', 'notifications', 'team']);
eq('no tab param → first tab', resolveSettingsTab(undefined), 'orders');
eq('empty tab param → first tab', resolveSettingsTab(''), 'orders');
eq('unknown tab never renders an empty panel', resolveSettingsTab('nope'), 'orders');
eq('exact tab', resolveSettingsTab('payments'), 'payments');
eq('tab is case/space tolerant', resolveSettingsTab('  Catalog '), 'catalog');
for (const [old, now] of [['grace', 'orders'], ['flags', 'orders'], ['providers', 'payments'], ['announcements', 'banner'], ['admins', 'team'], ['api', 'orders'], ['display', 'orders'], ['help', 'orders'], ['provisioning', 'orders'], ['notifications', 'notifications'], ['catalog', 'catalog']] as const) {
  eq(`old tab "${old}" → "${now}"`, resolveSettingsTab(old), now);
}
eq('prototype pollution key is not a tab', resolveSettingsTab('__proto__'), 'orders');
eq('constructor is not a tab', resolveSettingsTab('constructor'), 'orders');

// ── System switches ─────────────────────────────────────────────────────────
eq('exactly the four live switches', Object.keys(SYSTEM_SWITCHES).sort(), ['autoReleaseAfterGrace', 'freezeNewOrders', 'systemAutoProvisionOnPayment', 'upstreamResetOnRelease']);
eq('credential reset is off until an admin turns it on', readSystemSwitch('upstreamResetOnRelease', undefined, false), false);
eq('live key accepted', isSystemSwitchKey('freezeNewOrders'), true);
for (const k of ['flags', 'grace', 'providers', 'marketing.announcement', 'autoReplaceOnFaulty', 'require2FAForRefund', 'requireNoteOnSuspend', 'display', '', 'toString', '__proto__', 'hasOwnProperty']) {
  eq(`key "${k}" refused`, isSystemSwitchKey(k), false);
}
eq('non-string key refused', isSystemSwitchKey(1 as unknown), false);
eq('null key refused', isSystemSwitchKey(null), false);
// Missing row = the reader's own default (runtime-flags.ts): release ON, others OFF.
eq('auto-release, row missing → ON (as the sweep assumes)', readSystemSwitch('autoReleaseAfterGrace', undefined, false), true);
eq('freeze, row missing → OFF', readSystemSwitch('freezeNewOrders', undefined, false), false);
eq('auto-fill, row missing → OFF', readSystemSwitch('systemAutoProvisionOnPayment', undefined, false), false);
eq('stored true → ON', readSystemSwitch('freezeNewOrders', true, true), true);
eq('stored false → OFF', readSystemSwitch('autoReleaseAfterGrace', false, true), false);
eq('stored junk ("true" string) → OFF, like the readers (=== true)', readSystemSwitch('freezeNewOrders', 'true', true), false);
eq('stored null → OFF', readSystemSwitch('autoReleaseAfterGrace', null, true), false);

// ── Grace validation ────────────────────────────────────────────────────────
const GOOD = { VIPGraceHours: 72, ProGraceHours: 48, StandardGraceHours: 24, preRenewalReminderHours: 72 };
eq('numbers accepted', validateGraceInput(GOOD), { ok: true, values: GOOD });
eq('numeric strings accepted (what the form sends)', validateGraceInput({ VIPGraceHours: '72', ProGraceHours: ' 48 ', StandardGraceHours: '24', preRenewalReminderHours: '0' }),
  { ok: true, values: { ...GOOD, preRenewalReminderHours: 0 } });
eq('zero is valid everywhere', (validateGraceInput({ VIPGraceHours: 0, ProGraceHours: 0, StandardGraceHours: 0, preRenewalReminderHours: 0 }) as any).ok, true);
eq('max is valid', (validateGraceInput({ ...GOOD, VIPGraceHours: GRACE_HOURS_MAX }) as any).ok, true);
eq('max+1 refused', validateGraceInput({ ...GOOD, VIPGraceHours: GRACE_HOURS_MAX + 1 }).ok, false);
eq('empty field refused (was silently 0)', validateGraceInput({ ...GOOD, StandardGraceHours: '' }).ok, false);
eq('missing field refused', validateGraceInput({ VIPGraceHours: 72, ProGraceHours: 48, StandardGraceHours: 24 }).ok, false);
eq('negative refused', validateGraceInput({ ...GOOD, ProGraceHours: -1 }).ok, false);
eq('fraction refused', validateGraceInput({ ...GOOD, ProGraceHours: 1.5 }).ok, false);
eq('fraction string refused', validateGraceInput({ ...GOOD, ProGraceHours: '1.5' }).ok, false);
eq('exponent string refused', validateGraceInput({ ...GOOD, ProGraceHours: '1e2' }).ok, false);
eq('NaN refused', validateGraceInput({ ...GOOD, ProGraceHours: NaN }).ok, false);
eq('boolean refused', validateGraceInput({ ...GOOD, ProGraceHours: true }).ok, false);
eq('null refused', validateGraceInput({ ...GOOD, ProGraceHours: null }).ok, false);
eq('object refused', validateGraceInput({ ...GOOD, ProGraceHours: {} }).ok, false);
eq('error names the field in plain words', (validateGraceInput({ ...GOOD, StandardGraceHours: '' }) as any).error, 'Standard grace: enter whole hours from 0 to 720');
// The retired fields can no longer block a save: a reminder of 12 h used to be
// refused because the never-read "second reminder" (24) had to be smaller.
eq('reminder below the old second-reminder value is accepted', (validateGraceInput({ ...GOOD, preRenewalReminderHours: 12, secondReminderHours: 24, thirdReminderHours: 24 }) as any).ok, true);
eq('extra keys are dropped from the result', validateGraceInput({ ...GOOD, defaultGraceHours: 9, keepProxyDuringGrace: true }), { ok: true, values: GOOD });

// ── Grace diff / shorten ────────────────────────────────────────────────────
eq('no change', graceChanges(GOOD, { ...GOOD }), []);
eq('one change', graceChanges(GOOD, { ...GOOD, VIPGraceHours: 96 }), [{ field: 'VIPGraceHours', from: 72, to: 96 }]);
eq('two changes keep field order', graceChanges(GOOD, { ...GOOD, preRenewalReminderHours: 24, ProGraceHours: 24 }).map(c => c.field), ['ProGraceHours', 'preRenewalReminderHours']);
eq('longer grace → no confirmation', graceShortened(GOOD, { ...GOOD, VIPGraceHours: 96 }), []);
eq('shorter grace → confirmation', graceShortened(GOOD, { ...GOOD, StandardGraceHours: 12 }), ['StandardGraceHours']);
eq('shorter reminder alone → no confirmation (releases nothing)', graceShortened(GOOD, { ...GOOD, preRenewalReminderHours: 1 }), []);
eq('mixed: only shortened tiers listed', graceShortened(GOOD, { VIPGraceHours: 24, ProGraceHours: 96, StandardGraceHours: 0, preRenewalReminderHours: 72 }), ['VIPGraceHours', 'StandardGraceHours']);

eq('fmtHours 0', fmtHours(0), '0 h');
eq('fmtHours 24', fmtHours(24), '24 h (1 day)');
eq('fmtHours 72', fmtHours(72), '72 h (3 days)');
eq('fmtHours 36', fmtHours(36), '36 h');

// ── Catalog ─────────────────────────────────────────────────────────────────
for (const k of ['CARRIER', 'REGION', 'POOL', 'DURATION']) eq(`kind ${k} editable`, isManagedCatalogKind(k), true);
for (const k of ['PROTOCOL', 'ROTATION', 'TRAFFIC', 'VISIBILITY', 'CURRENCY', 'carrier', '', null, 5]) eq(`kind ${String(k)} not editable here`, isManagedCatalogKind(k), false);
eq('value trimmed and inner spaces collapsed', cleanCatalogValue('REGION', '  New   York '), { ok: true, value: 'New York' });
eq('empty refused', cleanCatalogValue('CARRIER', '   ').ok, false);
eq('too long refused', cleanCatalogValue('CARRIER', 'x'.repeat(CATALOG_VALUE_MAX + 1)).ok, false);
eq('max length accepted', cleanCatalogValue('CARRIER', 'x'.repeat(CATALOG_VALUE_MAX)).ok, true);
eq('duration 30 accepted', cleanCatalogValue('DURATION', '30'), { ok: true, value: '30' });
eq('duration "30 days" refused (plans parse it as a number)', cleanCatalogValue('DURATION', '30 days').ok, false);
eq('duration 0 refused', cleanCatalogValue('DURATION', '0').ok, false);
eq('duration 07 refused (would duplicate 7)', cleanCatalogValue('DURATION', '07').ok, false);
eq('duration 1000 refused', cleanCatalogValue('DURATION', '1000').ok, false);
eq('non-string coerced safely', cleanCatalogValue('POOL', undefined).ok, false);
eq('not in use → no refusal', inUseMessage('carrier', 0, 0), null);
eq('one plan', inUseMessage('location', 1, 0), '1 plan uses this location — edit that plan first');
eq('plans and proxies', inUseMessage('carrier', 2, 5), '2 plans use this carrier — edit those plans first. 5 proxies are registered with this carrier — it stays in the list while those proxies exist');
eq('one proxy', inUseMessage('proxy pool', 0, 1), '1 proxy is registered with this proxy pool — it stays in the list while that proxy exists');
eq('repeated ?tab= (array) reads the first value', resolveSettingsTab(['team', 'orders']), 'team');
eq('array with junk → first tab', resolveSettingsTab([5]), 'orders');
eq('number → first tab', resolveSettingsTab(7), 'orders');

console.log(`settings rules: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
