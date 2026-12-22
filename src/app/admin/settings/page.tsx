import Link from 'next/link';
import { requireAdmin } from '@/lib/require-admin';
import { prisma } from '@/lib/prisma';
import { AdminTopbar } from '@/components/admin/Topbar';
import { OrdersRenewalsForm } from '@/components/admin/settings/OrdersRenewalsForm';
import { PaymentsForm } from '@/components/admin/settings/PaymentsForm';
import { CatalogManager } from '@/components/admin/settings/CatalogManager';
import { AnnouncementForm } from '@/components/admin/settings/AnnouncementForm';
import { coerceAnnouncement, ANNOUNCEMENT_KEY } from '@/lib/announcement';
import { loadTierGraceHours, loadReminderDefaultHours } from '@/lib/grace';
import { enabledProviders } from '@/lib/runtime-flags';
import { npEnabled } from '@/lib/nowpayments';
import { emailEnabled } from '@/lib/email';
import { telegramEnabled, adminTelegramEnabled } from '@/lib/telegram';
import { fmtAdminStamp } from '@/lib/date';
import {
  SETTINGS_TABS, resolveSettingsTab, readSystemSwitch, SYSTEM_SWITCHES,
  type SettingsTab, type SystemSwitchKey,
} from '@/lib/settings-rules';
import type { Prisma } from '@/generated/prisma/client';

// One line under the tab bar: what this tab is for.
const TAB_INTRO: Record<SettingsTab, string> = {
  orders:        'How long orders stay alive after expiry, when clients are reminded, and what the system does on its own.',
  payments:      'How clients pay.',
  catalog:       'The lists behind plan and proxy forms.',
  banner:        'The promo line on the public site.',
  notifications: 'What is sent to clients and to you, and through which channel.',
  team:          'Who can sign in to this admin panel.',
};

// Audit-log object ids written by each tab's actions (settings-actions.ts) —
// used to show who changed the tab last. Real log rows, nothing invented.
const TAB_LOG_FILTER: Partial<Record<SettingsTab, Prisma.LogWhereInput>> = {
  orders:   { objectId: { in: ['grace', ...Object.keys(SYSTEM_SWITCHES)] } },
  payments: { objectId: { startsWith: 'provider.' } },
  catalog:  { objectId: { startsWith: 'catalog.' } },
  banner:   { objectId: ANNOUNCEMENT_KEY },
};

const ROLE_CHIP: Record<string, { cls: string; label: string }> = {
  ADMIN_SUPER:   { cls: 'super', label: 'Super Admin' },
  ADMIN_OPS:     { cls: 'ops', label: 'Operations' },
  ADMIN_SUPPORT: { cls: 'support', label: 'Support' },
};

// What the portal sends today. Each line names a message that exists in
// src/lib/email.ts / src/lib/telegram.ts; keep the two in step.
const CLIENT_MESSAGES: { what: string; how: string }[] = [
  { what: 'E-mail address confirmation, password reset, password changed, welcome', how: 'E-mail · always' },
  { what: 'Order paid in crypto, proxies delivered, crypto top-up confirmed', how: 'E-mail · always' },
  { what: 'Order paid from the balance', how: 'Portal bell only' },
  { what: 'Renewal reminder before expiry', how: 'E-mail · the client can switch off renewal reminders' },
  { what: 'Auto-renew result (renewed or failed)', how: 'E-mail · always' },
  { what: 'Order suspended or resumed; proxy faulty, replaced, released or in maintenance', how: 'E-mail · the client can switch off incident e-mails' },
  { what: 'Every order, payment and proxy event above', how: 'Bell in the client portal · always' },
];
const OPERATOR_MESSAGES: { what: string }[] = [
  { what: 'New paid order (including orders you create and mark paid)' },
  { what: 'Crypto payment that needs attention (partial, late, or mismatched)' },
  { what: 'Admin sign-in' },
];

export default async function AdminSettingsPage(props: { searchParams: Promise<{ tab?: string | string[] }> }) {
  const searchParams = await props.searchParams;
  await requireAdmin();
  const tab = resolveSettingsTab(searchParams.tab);

  const logFilter = TAB_LOG_FILTER[tab];
  const lastChange = logFilter
    ? await prisma.log.findFirst({
        where: { objectType: 'SYSTEM', ...logFilter },
        orderBy: { at: 'desc' },
        select: { at: true, detail: true, actor: { select: { name: true } } },
      })
    : null;

  return (
    <>
      <AdminTopbar crumbs={[{ label: 'Settings' }]} />
      <main style={{ padding: '24px 32px 32px', overflowY: 'auto' }}>
        <div className="detail-page-shell">
        <div className="panel">
          <div className="tabs">
            {SETTINGS_TABS.map(t => (
              <Link key={t.v} href={`/admin/settings?tab=${t.v}`} className={`tab ${tab === t.v ? 'active' : ''}`}>
                {t.l}
              </Link>
            ))}
          </div>

          <div className="settings-meta">
            <span>{TAB_INTRO[tab]}</span>
            {lastChange && (
              <>
                <span className="dot" />
                <span>
                  Last change: <strong>{lastChange.actor?.name ?? 'System'}</strong> · {fmtAdminStamp(lastChange.at)}
                  {lastChange.detail ? ` · ${lastChange.detail.length > 90 ? `${lastChange.detail.slice(0, 90)}…` : lastChange.detail}` : ''}
                </span>
                <span className="dot" />
                <Link href="/admin/logs?type=system" className="td-link">All changes</Link>
              </>
            )}
          </div>

          {tab === 'orders' && <OrdersTab />}
          {tab === 'payments' && <PaymentsTab />}
          {tab === 'catalog' && <CatalogTab />}
          {tab === 'banner' && <BannerTab />}
          {tab === 'notifications' && <NotificationsTab />}
          {tab === 'team' && <TeamTab />}
        </div>
        </div>
      </main>
    </>
  );
}

// Each tab loads only its own data.

async function OrdersTab() {
  const keys = Object.keys(SYSTEM_SWITCHES) as SystemSwitchKey[];
  const [tierGrace, reminder, rows] = await Promise.all([
    loadTierGraceHours(),
    loadReminderDefaultHours(),
    prisma.systemSetting.findMany({ where: { key: { in: keys } } }),
  ]);
  const byKey = new Map(rows.map(r => [r.key, r.value]));
  // Same value the runtime readers use, including when a row is missing.
  const switches = Object.fromEntries(keys.map(k => [k, readSystemSwitch(k, byKey.get(k), byKey.has(k))])) as Record<SystemSwitchKey, boolean>;
  return (
    <OrdersRenewalsForm
      grace={{
        VIPGraceHours: tierGrace.VIP,
        ProGraceHours: tierGrace.PRO,
        StandardGraceHours: tierGrace.STANDARD,
        preRenewalReminderHours: reminder,
      }}
      switches={switches}
    />
  );
}

async function PaymentsTab() {
  const providers = await enabledProviders();
  return <PaymentsForm cryptoEnabled={providers.crypto} apiKeySet={npEnabled()} />;
}

async function CatalogTab() {
  const items = await prisma.catalogItem.findMany({
    where: { kind: { in: ['CARRIER', 'REGION', 'POOL', 'DURATION'] } },
    orderBy: [{ kind: 'asc' }, { sortOrder: 'asc' }],
  });
  const byKind: Record<string, { id: number; value: string }[]> = {};
  for (const c of items) (byKind[c.kind] = byKind[c.kind] ?? []).push({ id: c.id, value: c.value });
  return <CatalogManager items={byKind} />;
}

async function BannerTab() {
  const row = await prisma.systemSetting.findUnique({ where: { key: ANNOUNCEMENT_KEY } });
  return <AnnouncementForm initial={coerceAnnouncement(row?.value)} />;
}

function ChannelRow({ label, desc, ok, okWord = 'Configured', offWord = 'Not configured' }: { label: string; desc: string; ok: boolean; okWord?: string; offWord?: string }) {
  return (
    <div className="setting-row">
      <div className="setting-row-text">
        <span className="setting-row-label">{label}</span>
        <span className="setting-row-desc">{desc}</span>
      </div>
      <div className="setting-row-control"><span className={`chip ${ok ? 'active' : 'danger'}`}>{ok ? okWord : offWord}</span></div>
    </div>
  );
}

function NotificationsTab() {
  const email = emailEnabled();
  const tgClient = telegramEnabled();
  const tgAdmin = adminTelegramEnabled();
  return (
    <>
      <section className="settings-block">
        <div className="settings-block-head"><span className="settings-section-title">Channels</span></div>
        <div className="settings-section-desc">Channels are connected in the server environment, not here. Without e-mail, order and incident e-mails are skipped silently, password reset and address confirmation tell the client they are unavailable, and new accounts are not asked to confirm their address. Without Telegram nothing is sent and nothing is shown.</div>
        <ChannelRow label="E-mail to clients" desc="All client e-mails, including password reset." ok={email} />
        <div className="setting-row">
          <div className="setting-row-text">
            <span className="setting-row-label">Telegram to clients</span>
            <span className="setting-row-desc">Not in use yet: clients cannot link a Telegram chat in the portal, so nothing is sent to them by Telegram{tgClient ? '' : ' (and the bot is not configured)'}.</span>
          </div>
          <div className="setting-row-control"><span className="chip muted">Not in use yet</span></div>
        </div>
        <ChannelRow label="Telegram alerts to you" desc="Operator alerts to the admin chat." ok={tgAdmin} />
      </section>

      <section className="settings-block">
        <div className="settings-block-head"><span className="settings-section-title">Sent to clients</span></div>
        <div className="settings-section-desc">These messages are sent automatically. Clients choose their own e-mail preferences in the portal; there is nothing to switch here.</div>
        {CLIENT_MESSAGES.map(m => (
          <div className="setting-row" key={m.what}>
            <div className="setting-row-text"><span className="setting-row-label">{m.what}</span></div>
            <div className="setting-row-control"><span className="setting-row-desc">{m.how}</span></div>
          </div>
        ))}
      </section>

      <section className="settings-block">
        <div className="settings-block-head"><span className="settings-section-title">Sent to you</span></div>
        <div className="settings-section-desc">Telegram alerts to the admin chat. The bell in this panel shows orders and payments that need action.</div>
        {OPERATOR_MESSAGES.map(m => (
          <div className="setting-row" key={m.what}>
            <div className="setting-row-text"><span className="setting-row-label">{m.what}</span></div>
            <div className="setting-row-control"><span className="setting-row-desc">Telegram</span></div>
          </div>
        ))}
      </section>
    </>
  );
}

async function TeamTab() {
  const admins = await prisma.user.findMany({
    where: { role: { in: ['ADMIN_SUPER', 'ADMIN_OPS', 'ADMIN_SUPPORT'] } },
    orderBy: { name: 'asc' },
    select: { id: true, name: true, initials: true, email: true, role: true, status: true, createdAt: true },
  });
  const active = admins.filter(a => a.status !== 'BLOCKED').length;
  return (
    <section className="settings-block">
      <div className="settings-block-head"><span className="settings-section-title">Admin users · {active} active{admins.length > active ? ` · ${admins.length - active} blocked` : ''}</span></div>
      <div className="settings-section-desc">
        Every active admin in this list can use the whole admin panel; a blocked admin cannot sign in. Roles are shown for reference and do not limit access yet. Admin accounts are created and removed outside this panel.
      </div>
      <div className="table-wrap">
        <table className="dt" style={{ minWidth: 892 }}>
          {/* ATS colgroup, budget B=908 (settings-nested table @1280 admin
              min-width). Anchors: Admin 200, Role 130, Status 100, Joined
              137; Email auto absorbs. Plain % only (Chrome drops calc(px+%)
              on <col>); floor 892 = B−16. */}
          <colgroup>
            <col style={{ width: '22.0264%' }} />
            <col />
            <col style={{ width: '14.3172%' }} />
            <col style={{ width: '11.0132%' }} />
            <col style={{ width: '15.0881%' }} />
          </colgroup>
          <thead><tr>
            <th className="col-id">Admin</th>
            <th className="col-text">Email</th>
            <th className="col-text">Role</th>
            <th className="col-text">Status</th>
            <th className="col-date">Joined</th>
          </tr></thead>
          <tbody>
            {admins.map(a => {
              const rc = ROLE_CHIP[a.role] ?? { cls: '', label: a.role };
              const blocked = a.status === 'BLOCKED';
              return (
                <tr key={a.id}>
                  <td className="col-id">
                    <span className="hstack">
                      <span className={`avatar sm role-${rc.cls}`}>{a.initials ?? a.name.charAt(0)}</span>
                      <span className="td-primary">{a.name}</span>
                    </span>
                  </td>
                  <td className="col-text td-mono">{a.email}</td>
                  <td className="col-text"><span className={`role-chip ${rc.cls}`}>{rc.label}</span></td>
                  <td className="col-text"><span className={`chip ${blocked ? 'danger' : 'active'}`}>{blocked ? 'Blocked' : 'Active'}</span></td>
                  <td className="col-date">{fmtAdminStamp(a.createdAt)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
