// Pure rules for Admin → Settings: the tab list, the switches the server
// accepts, and input validation. No database access here, so the page, the
// server actions and the test suite (scripts/test-settings.ts) share one
// definition and cannot drift apart.

export const SETTINGS_TABS = [
  { v: 'orders',        l: 'Orders & renewals' },
  { v: 'payments',      l: 'Payments' },
  { v: 'catalog',       l: 'Catalog' },
  { v: 'banner',        l: 'Site banner' },
  { v: 'notifications', l: 'Notifications' },
  { v: 'team',          l: 'Team' },
] as const;

export type SettingsTab = (typeof SETTINGS_TABS)[number]['v'];

// Old ?tab= values (the 11-tab layout) land on the tab that now holds their
// content, so a bookmark never opens an empty panel.
const TAB_ALIASES: Record<string, SettingsTab> = {
  grace: 'orders', flags: 'orders', provisioning: 'orders',
  providers: 'payments',
  announcements: 'banner',
  admins: 'team',
  api: 'orders', display: 'orders', help: 'orders',
};

// `raw` is whatever Next hands over for ?tab= — a repeated parameter arrives
// as an array, so anything that is not a string is read safely.
export function resolveSettingsTab(raw: unknown): SettingsTab {
  const first = Array.isArray(raw) ? raw[0] : raw;
  const v = (typeof first === 'string' ? first : '').trim().toLowerCase();
  const hit = SETTINGS_TABS.find(t => t.v === v);
  if (hit) return hit.v;
  // Own keys only — `__proto__` / `constructor` must not resolve to anything.
  return Object.prototype.hasOwnProperty.call(TAB_ALIASES, v) ? TAB_ALIASES[v] : 'orders';
}

// ── System switches ─────────────────────────────────────────────────────────
// The ONLY SystemSetting keys the generic switch action may write. Each one is
// read at runtime (src/lib/runtime-flags.ts); `whenRowMissing` is the value
// the reader assumes when the row does not exist, so the form shows the same.
export const SYSTEM_SWITCHES = {
  systemAutoProvisionOnPayment: { label: 'Auto-fill orders from the pool', whenRowMissing: false },
  autoReleaseAfterGrace:        { label: 'Release proxies when grace ends', whenRowMissing: true },
  upstreamResetOnRelease:       { label: 'Change password and rotation link when a rental ends', whenRowMissing: false },
  freezeNewOrders:              { label: 'Freeze new orders', whenRowMissing: false },
} as const;

export type SystemSwitchKey = keyof typeof SYSTEM_SWITCHES;

export function isSystemSwitchKey(key: unknown): key is SystemSwitchKey {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(SYSTEM_SWITCHES, key);
}

export function readSystemSwitch(key: SystemSwitchKey, stored: unknown, rowExists: boolean): boolean {
  if (!rowExists) return SYSTEM_SWITCHES[key].whenRowMissing;
  return stored === true;
}

// ── Grace and reminder ──────────────────────────────────────────────────────
export const GRACE_LIVE_FIELDS = ['VIPGraceHours', 'ProGraceHours', 'StandardGraceHours', 'preRenewalReminderHours'] as const;
export type GraceLiveField = (typeof GRACE_LIVE_FIELDS)[number];
export type GraceLiveValues = Record<GraceLiveField, number>;

export const GRACE_FIELD_LABEL: Record<GraceLiveField, string> = {
  VIPGraceHours: 'VIP grace',
  ProGraceHours: 'Pro grace',
  StandardGraceHours: 'Standard grace',
  preRenewalReminderHours: 'Renewal reminder',
};

export const GRACE_HOURS_MAX = 720; // 30 days

// Accepts numbers or numeric strings (the form keeps what the operator typed).
// Whole hours only, 0…720. Returns the clean values or the first problem.
export function validateGraceInput(input: Record<string, unknown>): { ok: true; values: GraceLiveValues } | { ok: false; error: string } {
  const values = {} as GraceLiveValues;
  for (const k of GRACE_LIVE_FIELDS) {
    const raw = input[k];
    const text = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
    if (!/^\d{1,4}$/.test(text)) return { ok: false, error: `${GRACE_FIELD_LABEL[k]}: enter whole hours from 0 to ${GRACE_HOURS_MAX}` };
    const n = parseInt(text, 10);
    if (n > GRACE_HOURS_MAX) return { ok: false, error: `${GRACE_FIELD_LABEL[k]}: enter whole hours from 0 to ${GRACE_HOURS_MAX}` };
    values[k] = n;
  }
  return { ok: true, values };
}

// Which fields differ, as "label old → new" for the audit line and the confirm.
export function graceChanges(before: GraceLiveValues, after: GraceLiveValues): { field: GraceLiveField; from: number; to: number }[] {
  return GRACE_LIVE_FIELDS.filter(k => before[k] !== after[k]).map(k => ({ field: k, from: before[k], to: after[k] }));
}

// A shorter grace window ends grace sooner for orders that are already
// expired — their proxies are released on the next sweep. The form asks for a
// confirmation in exactly this case.
export function graceShortened(before: GraceLiveValues, after: GraceLiveValues): GraceLiveField[] {
  return (['VIPGraceHours', 'ProGraceHours', 'StandardGraceHours'] as const).filter(k => after[k] < before[k]);
}

export function fmtHours(h: number): string {
  if (h === 0) return '0 h';
  if (h % 24 === 0) return `${h} h (${h / 24} ${h === 24 ? 'day' : 'days'})`;
  return `${h} h`;
}

// ── Catalog ─────────────────────────────────────────────────────────────────
export const CATALOG_KINDS = [
  { kind: 'CARRIER',  label: 'Carriers',    one: 'carrier' },
  { kind: 'REGION',   label: 'Locations',   one: 'location' },
  { kind: 'POOL',     label: 'Proxy pools', one: 'proxy pool' },
  { kind: 'DURATION', label: 'Durations',   one: 'duration' },
] as const;

export type ManagedCatalogKind = (typeof CATALOG_KINDS)[number]['kind'];

export function isManagedCatalogKind(kind: unknown): kind is ManagedCatalogKind {
  return CATALOG_KINDS.some(k => k.kind === kind);
}

export const CATALOG_VALUE_MAX = 60;

export function cleanCatalogValue(kind: ManagedCatalogKind, raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  const value = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!value) return { ok: false, error: 'Enter a value' };
  if (value.length > CATALOG_VALUE_MAX) return { ok: false, error: `Keep it under ${CATALOG_VALUE_MAX} characters` };
  if (kind === 'DURATION' && !/^[1-9]\d{0,2}$/.test(value)) return { ok: false, error: 'A duration is a whole number of days, for example 30' };
  return { ok: true, value };
}

// The refusal text when a value is still in use. It names only what the
// operator can really do: a plan can be edited to another value; a proxy's
// carrier, location and pool cannot be changed after registration, so the
// value stays until those proxies are deleted.
export function inUseMessage(one: string, plans: number, proxies: number): string | null {
  if (plans <= 0 && proxies <= 0) return null;
  const parts: string[] = [];
  if (plans > 0) parts.push(`${plans} ${plans === 1 ? 'plan uses' : 'plans use'} this ${one} — edit ${plans === 1 ? 'that plan' : 'those plans'} first`);
  if (proxies > 0) parts.push(`${proxies} ${proxies === 1 ? 'proxy is' : 'proxies are'} registered with this ${one} — it stays in the list while ${proxies === 1 ? 'that proxy exists' : 'those proxies exist'}`);
  return parts.join('. ');
}
