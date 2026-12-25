import Link from 'next/link';
import { requireAdmin } from '@/lib/require-admin';
import { AdminTopbar } from '@/components/admin/Topbar';
import { fmtAdminStamp } from '@/lib/date';
import { personTimeline } from '@/lib/analytics';
import { isServerEvent } from '@/lib/track-events';

export const dynamic = 'force-dynamic';

// Chip colour per event (unlisted → muted).
const EVENT_CHIP: Record<string, string> = {
  page_view: 'muted', cta_click: 'info', plan_selected: 'violet', register_started: 'info',
  register_submitted: 'new', email_verified: 'success', login: 'info', checkout_opened: 'warning',
  checkout_step: 'muted', payment_method_chosen: 'violet', payment_placed: 'warning',
  payment_confirmed: 'paid', trial_started: 'paid', error_shown: 'danger',
};

function propsText(p: unknown): string {
  if (!p || typeof p !== 'object') return '';
  return Object.entries(p as Record<string, unknown>).map(([k, v]) => `${k}: ${String(v)}`).join(' · ');
}

export default async function VisitorTimelinePage(props: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await props.searchParams;
  await requireAdmin();
  const key = (sp.id ?? '').trim();
  const { userId, visitorIds, events } = key ? await personTimeline(key) : { userId: null, visitorIds: [], events: [] };
  const first = events[events.length - 1];
  const srcs = Array.from(new Set(events.map(e => e.src).filter(Boolean)));
  const sessions = new Set(events.map(e => e.sessionId)).size;

  return (
    <>
      <AdminTopbar crumbs={[{ label: 'Analytics', href: '/admin/analytics' }, { label: userId ?? (key ? `Visitor ${key.slice(0, 10)}…` : 'Visitor') }]} />
      <main style={{ padding: '24px 32px 32px', overflowY: 'auto' }}>
        <form className="filter-bar" method="get" action="/admin/analytics/visitor">
          <input className="form-input" name="id" defaultValue={key} placeholder="USR-… or visitor id" aria-label="User or visitor id" style={{ minWidth: 260 }} />
          <button className="btn primary" type="submit">Open timeline</button>
          <div className="spacer" />
          {userId && <Link className="btn" href={`/admin/clients/${userId}`}>Open client {userId}</Link>}
        </form>

        {!key ? (
          <div className="panel"><div className="empty"><div className="empty-desc">Enter a client id (USR-…) or open a visitor from Analytics.</div></div></div>
        ) : (
          <>
            <div className="kpi-row" style={{ marginBottom: 16 }}>
              <div className="kpi-card"><div className="kpi-label">Events</div><div className="kpi-value tone-violet">{events.length}{events.length >= 500 ? '+' : ''}</div><div className="kpi-accent-bar full violet" /></div>
              <div className="kpi-card"><div className="kpi-label">Sessions</div><div className="kpi-value tone-violet">{sessions}</div><div className="kpi-accent-bar full violet" /></div>
              <div className="kpi-card"><div className="kpi-label">Devices (cookies)</div><div className="kpi-value tone-violet">{visitorIds.length}</div><div className="kpi-accent-bar full violet" /></div>
              <div className="kpi-card"><div className="kpi-label">Source</div><div className="kpi-value tone-warning" style={{ fontSize: 16 }}>{srcs.join(', ') || '—'}</div><div className="kpi-accent-bar full orange" /></div>
              <div className="kpi-card"><div className="kpi-label">First seen</div><div className="kpi-value" style={{ fontSize: 16 }}>{fmtAdminStamp(first?.createdAt)}</div><div className="kpi-accent-bar full green" /></div>
            </div>

            <div className="panel">
              <div className="panel-header"><span className="panel-title">Timeline (newest first)</span></div>
              <div className="table-wrap">
                <table className="dt" style={{ minWidth: 900 }}>
                  <thead>
                    <tr>
                      <th className="col-date">Time</th>
                      <th className="col-status">Event</th>
                      <th className="col-text">Page</th>
                      <th className="col-text" style={{ width: '32%' }}>Details</th>
                      <th className="col-text">From</th>
                      <th className="col-text">Device</th>
                      <th className="col-id">Session</th>
                    </tr>
                  </thead>
                  <tbody>
                    {events.length === 0 ? (
                      <tr><td colSpan={7}><div className="empty"><div className="empty-desc">No tracked events for this id.</div></div></td></tr>
                    ) : events.map(e => (
                      <tr key={e.id}>
                        <td className="col-date">{fmtAdminStamp(e.createdAt)}</td>
                        <td className="col-status">
                          <span className={`chip ${EVENT_CHIP[e.name] ?? 'muted'}`} title={isServerEvent(e.name) ? 'Recorded by the server' : 'Recorded in the browser'}>{e.name}</span>
                        </td>
                        <td className="col-text mono">{e.path}</td>
                        <td className="col-text muted">{propsText(e.props)}</td>
                        <td className="col-text mono">{e.referrer ?? '—'}{e.src ? ` · ${e.src}` : ''}</td>
                        <td className="col-text">{e.device ?? '—'}{e.country ? ` · ${e.country}` : ''}</td>
                        <td className="col-id mono">{e.sessionId.slice(0, 6)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )}
      </main>
    </>
  );
}
