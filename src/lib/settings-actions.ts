'use server';

import { NOTIFY_KEY, OPS_ALERTS, CLIENT_EMAILS, isOpsAlertKind, isEmailKind, notifyLocked, writeNotifyState, isSecurityAlert } from './notify-rules';
import { adminTelegramEnabled, sendTelegram } from './telegram';
import { clearNotifyCache } from './notify-switches';
import { guarded } from './action-guard';

import { revalidatePath } from 'next/cache';
import { getServerSession } from 'next-auth';
import { authOptions, isAdminRole } from './auth';
import { prisma } from './prisma';
import { ANNOUNCEMENT_KEY, type Announcement, type AnnouncementVariant } from './announcement';
import { coerceMotionSec } from './promo-motion';
import { DEFAULT_TIER_GRACE_HOURS, REMINDER_DEFAULT_HOURS } from './grace';
import {
  SYSTEM_SWITCHES, isSystemSwitchKey,
  validateGraceInput, graceChanges, GRACE_FIELD_LABEL, type GraceLiveValues,
  CATALOG_KINDS, isManagedCatalogKind, cleanCatalogValue, inUseMessage,
} from './settings-rules';

async function getAdminActor() {
  const session = await getServerSession(authOptions);
  if (!session) throw new Error('Unauthorized');
  if (!isAdminRole(session.user.role)) throw new Error('Forbidden');
  return { id: session.user.id, name: session.user.name ?? undefined };
}

function bust() {
  revalidatePath('/admin/settings', 'layout');
  revalidatePath('/catalog');
  revalidatePath('/checkout');
  // The marketing landing now renders at the root; revalidate both so the promo
  // banner updates whether the visitor hits "/" or the legacy "/marketing".
  revalidatePath('/');
  revalidatePath('/marketing');
}

// An operator's free-text reason, bounded so the audit line stays readable.
function cleanReason(reason: unknown): string {
  return String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
}

/* ─── SYSTEM SWITCHES ──────────────────────────────────────────────── */

// Writes one of the three live switches (settings-rules.ts SYSTEM_SWITCHES).
// Any other key, or a non-boolean value, is refused: this action used to
// upsert whatever key and value it was handed.
export const setSystemFlagAction = guarded(async function setSystemFlagAction(key: string, value: boolean, reason?: string) {
  const actor = await getAdminActor();
  if (!isSystemSwitchKey(key)) throw new Error('Unknown setting');
  if (typeof value !== 'boolean') throw new Error('This setting is on or off');
  const why = cleanReason(reason);
  await prisma.$transaction([
    prisma.systemSetting.upsert({ where: { key }, update: { value }, create: { key, value } }),
    prisma.log.create({
      data: {
        actorId: actor.id, action: 'FLAG.UPDATE', objectType: 'SYSTEM', objectId: key,
        detail: `${SYSTEM_SWITCHES[key].label}: ${value ? 'ON' : 'OFF'}${why ? ` · ${why}` : ''}`,
      },
    }),
  ]);
  bust();
  return { ok: true };
});

/* ─── NOTIFICATIONS ────────────────────────────────────────────────── */

// One operator alert or one kind of client e-mail, on or off. The row is
// locked for the read-change-write, so two admins who flip two switches at
// the same moment both keep their change.
export const setNotificationSwitchAction = guarded(async function setNotificationSwitchAction(group: string, kind: string, value: boolean) {
  const actor = await getAdminActor();
  if (group !== 'ops' && group !== 'email') throw new Error('Unknown setting');
  const def = group === 'ops' ? (isOpsAlertKind(kind) ? OPS_ALERTS[kind] : null) : (isEmailKind(kind) ? CLIENT_EMAILS[kind] : null);
  if (!def) throw new Error('Unknown setting');
  if (typeof value !== 'boolean') throw new Error('This setting is on or off');
  const locked = notifyLocked(group, kind);
  if (locked) throw new Error(locked);
  await prisma.$transaction(async tx => {
    await tx.systemSetting.upsert({ where: { key: NOTIFY_KEY }, update: {}, create: { key: NOTIFY_KEY, value: { ops: {}, email: {} } } });
    await tx.$queryRaw`SELECT "key" FROM "system_settings" WHERE "key" = ${NOTIFY_KEY} FOR UPDATE`;
    const row = await tx.systemSetting.findUnique({ where: { key: NOTIFY_KEY } });
    await tx.systemSetting.update({ where: { key: NOTIFY_KEY }, data: { value: writeNotifyState(row?.value, group, kind, value) } });
    await tx.log.create({
      data: {
        actorId: actor.id, action: 'FLAG.UPDATE', objectType: 'SYSTEM', objectId: `${NOTIFY_KEY}.${group}.${kind}`,
        detail: `${group === 'ops' ? 'Operator alert' : 'Client e-mail'} "${def.label}": ${value ? 'ON' : 'OFF'}`,
      },
    });
  });
  clearNotifyCache();
  // An alert that watches the admin accounts was switched off: the admin chat
  // is told once, straight to the chat (this message has no switch).
  if (group === 'ops' && !value && isSecurityAlert(kind) && adminTelegramEnabled()) {
    await sendTelegram(process.env.TELEGRAM_ADMIN_CHAT_ID, `⚠️ The alert "${def.label}" was switched off in Settings → Notifications by ${actor.name ?? actor.id}.`).catch(() => false);
  }
  bust();
  return { ok: true };
});

/* ─── SITE BANNER ──────────────────────────────────────────────────── */

const ANN_VARIANTS: AnnouncementVariant[] = ['promo', 'info', 'warning'];

export const saveAnnouncementAction = guarded(async function saveAnnouncementAction(data: Announcement) {
  const actor = await getAdminActor();
  const value: Announcement = {
    enabled: !!data.enabled,
    text: String(data.text ?? '').slice(0, 200),
    href: String(data.href ?? '').slice(0, 300),
    variant: ANN_VARIANTS.includes(data.variant) ? data.variant : 'promo',
    motionSec: coerceMotionSec(data.motionSec),
  };
  await prisma.$transaction([
    prisma.systemSetting.upsert({
      where: { key: ANNOUNCEMENT_KEY },
      update: { value: value as any },
      create: { key: ANNOUNCEMENT_KEY, value: value as any },
    }),
    prisma.log.create({
      data: {
        actorId: actor.id, action: 'FLAG.UPDATE', objectType: 'SYSTEM', objectId: ANNOUNCEMENT_KEY,
        detail: `Site banner ${value.enabled && value.text.trim() ? 'shown' : 'hidden'} · ${JSON.stringify(value.text)} · text motion ${value.motionSec > 0 ? `every ${value.motionSec} s` : 'off'}`,
      },
    }),
  ]);
  bust();
  return { ok: true };
});

/* ─── GRACE AND REMINDER ───────────────────────────────────────────── */

function storedGrace(v: Record<string, unknown>): GraceLiveValues {
  // Same fallbacks as the readers in grace.ts, so "before" in the audit line
  // is the value that was really in force.
  const pick = (k: string, d: number) => {
    const n = Number(v[k]);
    return Number.isFinite(n) && n >= 0 ? n : d;
  };
  const rem = Number(v.preRenewalReminderHours);
  return {
    VIPGraceHours: pick('VIPGraceHours', DEFAULT_TIER_GRACE_HOURS.VIP),
    ProGraceHours: pick('ProGraceHours', DEFAULT_TIER_GRACE_HOURS.PRO),
    StandardGraceHours: pick('StandardGraceHours', DEFAULT_TIER_GRACE_HOURS.STANDARD),
    preRenewalReminderHours: Number.isFinite(rem) ? rem : REMINDER_DEFAULT_HOURS,
  };
}

// Saves the four values the lifecycle reads: grace per client tier and the
// default renewal reminder. Other keys already stored in the `grace` row (the
// retired, never-read fields of the old form) are kept as they are.
export const saveGraceRulesAction = guarded(async function saveGraceRulesAction(data: Record<string, unknown>) {
  const actor = await getAdminActor();
  const checked = validateGraceInput(data ?? {});
  if (!checked.ok) throw new Error(checked.error);
  const next = checked.values;

  const changes = await prisma.$transaction(async tx => {
    const row = await tx.systemSetting.findUnique({ where: { key: 'grace' } });
    const current = (row && typeof row.value === 'object' && row.value !== null && !Array.isArray(row.value)
      ? row.value : {}) as Record<string, unknown>;
    const diff = graceChanges(storedGrace(current), next);
    if (diff.length === 0 && row) return diff;
    const value = { ...current, ...next };
    await tx.systemSetting.upsert({ where: { key: 'grace' }, update: { value: value as any }, create: { key: 'grace', value: value as any } });
    if (diff.length > 0) {
      await tx.log.create({
        data: {
          actorId: actor.id, action: 'FLAG.UPDATE', objectType: 'SYSTEM', objectId: 'grace',
          detail: diff.map(d => `${GRACE_FIELD_LABEL[d.field]} ${d.from} h → ${d.to} h`).join(' · '),
        },
      });
    }
    return diff;
  });
  bust();
  return { ok: true, changed: changes.length };
});

/* ─── CATALOG ──────────────────────────────────────────────────────── */

export const addCatalogItemAction = guarded(async function addCatalogItemAction(kind: string, value: string) {
  const actor = await getAdminActor();
  if (!isManagedCatalogKind(kind)) throw new Error('This list is not editable here');
  const cleaned = cleanCatalogValue(kind, value);
  if (!cleaned.ok) throw new Error(cleaned.error);
  // Case-insensitive: proxy registration matches catalog values without case,
  // so "Verizon" and "verizon" must not both exist.
  const exists = await prisma.catalogItem.findFirst({ where: { kind, value: { equals: cleaned.value, mode: 'insensitive' } } });
  if (exists) throw new Error(`"${exists.value}" is already in the list`);
  const last = await prisma.catalogItem.findFirst({ where: { kind }, orderBy: { sortOrder: 'desc' } });
  try {
    await prisma.catalogItem.create({ data: { kind, value: cleaned.value, sortOrder: (last?.sortOrder ?? 0) + 1 } });
  } catch (e: any) {
    if (e?.code === 'P2002') throw new Error(`"${cleaned.value}" is already in the list`); // concurrent add
    throw e;
  }
  await prisma.log.create({
    data: { actorId: actor.id, action: 'CATALOG.UPDATE', objectType: 'SYSTEM', objectId: `catalog.${kind}`, detail: `Added "${cleaned.value}"` },
  });
  bust();
  return { ok: true, value: cleaned.value };
});

export const removeCatalogItemAction = guarded(async function removeCatalogItemAction(id: number) {
  const actor = await getAdminActor();
  const item = await prisma.catalogItem.findUnique({ where: { id } });
  if (!item) throw new Error('Already removed — reload the page');
  if (!isManagedCatalogKind(item.kind)) throw new Error('This list is not editable here');
  // "Default Pool" is the built-in hardlocked default on plan-create (seeded
  // by migration) — deleting it would strand every new plan's default value.
  if (item.kind === 'POOL' && item.value === 'Default Pool') {
    throw new Error('Default Pool is built-in — it cannot be removed');
  }
  // Plans and proxies store these values as plain strings (no foreign key).
  // Removing a value that is still in use would leave plans on a dead value
  // (a location drops out of checkout) and block proxy registration for it.
  // Plans in the trash (deletedAt) do not count; inactive plans do — they can
  // be switched back on.
  const one = CATALOG_KINDS.find(k => k.kind === item.kind)!.one;
  const eq = { equals: item.value, mode: 'insensitive' as const };
  let plans = 0, proxies = 0;
  if (item.kind === 'CARRIER') {
    [plans, proxies] = await Promise.all([
      prisma.plan.count({ where: { carrier: eq, deletedAt: null } }),
      prisma.proxy.count({ where: { carrier: eq } }),
    ]);
  } else if (item.kind === 'REGION') {
    [plans, proxies] = await Promise.all([
      prisma.plan.count({ where: { region: eq, deletedAt: null } }),
      prisma.proxy.count({ where: { region: eq } }),
    ]);
  } else if (item.kind === 'POOL') {
    [plans, proxies] = await Promise.all([
      prisma.plan.count({ where: { pool: eq, deletedAt: null } }),
      prisma.proxy.count({ where: { pool: eq } }),
    ]);
  } else {
    const days = parseInt(item.value, 10);
    plans = Number.isFinite(days) ? await prisma.plan.count({ where: { durationDays: days, deletedAt: null } }) : 0;
  }
  const refusal = inUseMessage(one, plans, proxies);
  if (refusal) throw new Error(refusal);

  await prisma.$transaction([
    prisma.catalogItem.delete({ where: { id } }),
    prisma.log.create({
      data: { actorId: actor.id, action: 'CATALOG.UPDATE', objectType: 'SYSTEM', objectId: `catalog.${item.kind}`, detail: `Removed "${item.value}"` },
    }),
  ]);
  bust();
  return { ok: true };
});

/* ─── PAYMENTS ─────────────────────────────────────────────────────── */

// Crypto (NOWPayments) is the only payment method with a real processor, so
// it is the only one that can be switched here. The stored `providers` row
// keeps whatever else it holds.
export const setProviderEnabledAction = guarded(async function setProviderEnabledAction(provider: 'crypto', enabled: boolean, reason?: string) {
  const actor = await getAdminActor();
  if (provider !== 'crypto') throw new Error('Only crypto payments can be switched here');
  if (typeof enabled !== 'boolean') throw new Error('This setting is on or off');
  const why = cleanReason(reason);
  if (!enabled && !why) throw new Error('A reason is required to stop crypto payments');
  await prisma.$transaction(async tx => {
    const existing = await tx.systemSetting.findUnique({ where: { key: 'providers' } });
    const current = (existing && typeof existing.value === 'object' && existing.value !== null && !Array.isArray(existing.value)
      ? { ...(existing.value as Record<string, any>) } : {}) as Record<string, any>;
    current.crypto = { ...(current.crypto ?? {}), enabled };
    await tx.systemSetting.upsert({ where: { key: 'providers' }, update: { value: current }, create: { key: 'providers', value: current } });
    await tx.log.create({
      data: {
        actorId: actor.id, action: 'PROVIDER.UPDATE', objectType: 'SYSTEM', objectId: 'provider.crypto',
        detail: `Crypto payments ${enabled ? 'ON' : 'OFF'}${why ? ` · ${why}` : ''}`,
      },
    });
  });
  bust();
  return { ok: true };
});
