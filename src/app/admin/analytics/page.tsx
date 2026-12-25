import Link from 'next/link';
import { requireAdmin } from '@/lib/require-admin';
import { AdminTopbar } from '@/components/admin/Topbar';
import { fmtAdminStamp } from '@/lib/date';
import {
  FUNNEL_STEPS, RANGE_PRESETS, bucketShares, clickStats, dailySeries, funnelBySrc, landingScroll, matchesSrcFilter,
  parseRange, pct, perHead, recentPeople, sectionStats, sumFunnel, topErrors, topPages,
} from '@/lib/analytics';
import { money } from '@/lib/money';
import { TRACK_RETENTION_DAYS } from '@/lib/track-events';

export const dynamic = 'force-dynamic';

const SRC_OPTIONS = [
  { v: '', l: 'All traffic' },
  { v: 'tg', l: 'Telegram bot (tg…)' },
  { v: 'other', l: 'Other tagged' },
  { v: 'direct', l: 'Direct / untagged' },
];

const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const fmtSec = (s: number | null) => (s == null ? '—' : s < 60 ? `${Math.round(s)}s` : `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`);

function Bar({ value, max, tone = 'var(--accent)' }: { value: number; max: number; tone?: string }) {
  const w = max > 0 ? Math.max(value > 0 ? 2 : 0, Math.round((value / max) * 100)) : 0;
  return (
    <div style={{ background: 'var(--bg-hover)', borderRadius: 4, height: 8, width: '100%', minWidth: 80 }}>
      <div style={{ width: `${w}%`, height: 8, borderRadius: 4, background: tone }} />
    </div>
  );
}

export default async function AdminAnalyticsPage(props: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await props.searchParams;
  await requireAdmin();
  const range = parseRange(sp);
  const src = (sp.src ?? '').trim().toLowerCase().slice(0, 48);

  const [bySrc, pages, days, errors, people, sections, clicks, scroll] = await Promise.all([
    funnelBySrc(range),
    topPages(range, src),
    dailySeries(range, src),
    topErrors(range, src),
    recentPeople(range, src),
    sectionStats(range, src),
    clickStats(range, src),
    landingScroll(range, src),
  ]);
  const funnel = sumFunnel(bySrc, src);
  const shares = bucketShares(bySrc);
  const all = sumFunnel(bySrc);
  const srcRows = bySrc.filter(r => matchesSrcFilter(src, r.src)).slice(0, 30);
  const knownTags = bySrc.map(r => r.src).filter((s): s is string => !!s).slice(0, 100);

  // Links keep the current filters.
  const qs = (over: Record<string, string | null>) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(sp)) if (v) q.set(k, v);
    for (const [k, v] of Object.entries(over)) { if (v) q.set(k, v); else q.delete(k); }
    const s = q.toString();
    return `/admin/analytics${s ? `?${s}` : ''}`;
  };
  const maxDay = Math.max(1, ...days.map(d => d.visitors));
  const first = funnel.visitors;

  return (
    <>
      <AdminTopbar crumbs={[{ label: 'Analytics' }]} />
      <main style={{ padding: '24px 32px 32px', overflowY: 'auto' }}>
        <form className="filter-bar" method="get" action="/admin/analytics">
          <select className="form-select" name="range" defaultValue={range.preset ?? ''} aria-label="Range">
            {RANGE_PRESETS.map(p => <option key={p.v} value={p.v}>Last {p.l}</option>)}
            <option value="">Custom dates →</option>
          </select>
          <input className="form-input" type="date" name="from" defaultValue={range.preset ? '' : isoDay(range.from)} aria-label="From" />
          <input className="form-input" type="date" name="to" defaultValue={range.preset ? '' : isoDay(new Date(range.to.getTime() - 86_400_000))} aria-label="To" />
          <select className="form-select" name="src" defaultValue={src} aria-label="Acquisition">
            {SRC_OPTIONS.map(o => <option key={o.v} value={o.v}>{o.l}</option>)}
            {knownTags.map(t => <option key={t} value={t}>{t}</option>)}
            {src && !SRC_OPTIONS.some(o => o.v === src) && !knownTags.includes(src) && <option value={src}>{src}</option>}
          </select>
          <button className="btn primary" type="submit">Apply</button>
          <div className="spacer" />
          <span className="muted" style={{ fontSize: 12 }}>
            {fmtAdminStamp(range.from)} → {fmtAdminStamp(range.to)} · first-party events, kept {TRACK_RETENTION_DAYS} days
          </span>
        </form>

        <div className="kpi-row" style={{ marginBottom: 16 }}>
          <div className="kpi-card">
            <div className="kpi-label">Visitors</div>
            <div className="kpi-value tone-violet">{funnel.visitors}</div>
            <div className="kpi-accent-bar full violet" />
          </div>
          <Link className="kpi-card" href={qs({ src: 'tg' })} title="Show Telegram-bot traffic only">
            <div className="kpi-label">From Telegram bot</div>
            <div className="kpi-value tone-violet">{pct(shares.telegram.visitors, all.visitors)}%</div>
            <div className="kpi-accent-bar full violet" />
          </Link>
          <div className="kpi-card">
            <div className="kpi-label">Accounts created</div>
            <div className="kpi-value tone-warning">{funnel.signup}</div>
            <div className="kpi-accent-bar full orange" />
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Paid</div>
            <div className="kpi-value tone-success">{funnel.paid}</div>
            <div className="kpi-accent-bar full green" />
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Revenue</div>
            <div className="kpi-value tone-success">{money(funnel.revenue)}</div>
            <div className="kpi-accent-bar full green" />
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Visit → paid</div>
            <div className="kpi-value tone-success">{pct(funnel.paid, funnel.visitors)}%</div>
            <div className="kpi-accent-bar full green" />
          </div>
        </div>

        <div className="panel" style={{ marginBottom: 16 }}>
          <div className="panel-header"><span className="panel-title">Funnel{src ? ` · ${SRC_OPTIONS.find(o => o.v === src)?.l ?? src}` : ''}</span></div>
          <div className="table-wrap">
            <table className="dt" style={{ minWidth: 720 }}>
              <thead>
                <tr>
                  <th className="col-text">Step</th>
                  <th className="col-money">People</th>
                  <th className="col-money">Of visitors</th>
                  <th className="col-money">From previous</th>
                  <th className="col-text" style={{ width: '35%' }} />
                </tr>
              </thead>
              <tbody>
                {FUNNEL_STEPS.map((s, i) => {
                  const n = funnel[s.key];
                  const prev = i === 0 ? n : funnel[FUNNEL_STEPS[i - 1].key];
                  return (
                    <tr key={s.key}>
                      <td className="col-text">{s.label}</td>
                      <td className="col-money mono">{n}</td>
                      <td className="col-money mono">{pct(n, first)}%</td>
                      <td className="col-money mono">{i === 0 || prev === 0 ? '—' : `${pct(n, prev)}%`}</td>
                      <td className="col-text"><Bar value={n} max={first} /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="panel-body tight muted" style={{ fontSize: 12 }}>
            People = visitor cookies, merged per signed-in user. Steps count who reached them in the range, so a Telegram visitor sent straight to sign-up skips the landing step.
          </div>
        </div>

        <div className="panel" style={{ marginBottom: 16 }}>
          <div className="panel-header"><span className="panel-title">Traffic sources</span></div>
          <div className="table-wrap">
            <table className="dt" style={{ minWidth: 720 }}>
              <thead>
                <tr>
                  <th className="col-text">Source</th>
                  <th className="col-money">Visitors</th>
                  <th className="col-money">Share</th>
                  <th className="col-money">Accounts</th>
                  <th className="col-money">Paid</th>
                  <th className="col-money">Visit → paid</th>
                </tr>
              </thead>
              <tbody>
                {([['telegram', 'Telegram bot (src tg…)', 'tg'], ['other', 'Other tagged links', 'other'], ['direct', 'Direct / untagged', 'direct']] as const).map(([k, l, f]) => (
                  <tr key={k}>
                    <td className="col-text"><Link className="td-link" href={qs({ src: f })}>{l}</Link></td>
                    <td className="col-money mono">{shares[k].visitors}</td>
                    <td className="col-money mono">{pct(shares[k].visitors, all.visitors)}%</td>
                    <td className="col-money mono">{shares[k].signup}</td>
                    <td className="col-money mono">{shares[k].paid}</td>
                    <td className="col-money mono">{pct(shares[k].paid, shares[k].visitors)}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="panel" style={{ marginBottom: 16 }}>
          <div className="panel-header"><span className="panel-title">Media buying · by src tag</span></div>
          <div className="table-wrap">
            <table className="dt" style={{ minWidth: 1100 }}>
              <thead>
                <tr>
                  <th className="col-text">Tag (src)</th>
                  <th className="col-money">Visitors</th>
                  <th className="col-money">Sign-ups</th>
                  <th className="col-money">Visit → sign-up</th>
                  <th className="col-money">Verified</th>
                  <th className="col-money">Checkout</th>
                  <th className="col-money">Trials</th>
                  <th className="col-money">Paying</th>
                  <th className="col-money">Sign-up → paying</th>
                  <th className="col-money">Purchases</th>
                  <th className="col-money">Revenue</th>
                  <th className="col-money">Per visitor</th>
                </tr>
              </thead>
              <tbody>
                {srcRows.length === 0 ? (
                  <tr><td colSpan={12}><div className="empty"><div className="empty-desc">No tracked visits in this range.</div></div></td></tr>
                ) : srcRows.map(r => (
                  <tr key={r.src ?? '(none)'}>
                    <td className="col-text">
                      {r.src ? <Link className="td-link mono" href={qs({ src: r.src })}>{r.src}</Link> : <span className="muted">(no tag)</span>}
                    </td>
                    <td className="col-money mono">{r.visitors}</td>
                    <td className="col-money mono">{r.signup}</td>
                    <td className="col-money mono">{pct(r.signup, r.visitors)}%</td>
                    <td className="col-money mono">{r.verified}</td>
                    <td className="col-money mono">{r.checkout}</td>
                    <td className="col-money mono">{r.trials}</td>
                    <td className="col-money mono">{r.paid}</td>
                    <td className="col-money mono">{r.signup ? `${pct(r.paid, r.signup)}%` : '—'}</td>
                    <td className="col-money mono">{r.purchases}</td>
                    <td className="col-money mono">{money(Number(r.revenue))}</td>
                    <td className="col-money mono">{money(perHead(Number(r.revenue), r.visitors))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="panel-body tight muted" style={{ fontSize: 12 }}>
            Paying = people with a confirmed order or renewal payment; revenue = those payments in USD (balance top-ups are not counted twice). The same numbers are served to the ads optimizer at <span className="mono">GET /api/track/summary</span>.
          </div>
        </div>

        <div className="panel" style={{ marginBottom: 16 }}>
          <div className="panel-header"><span className="panel-title">Sections</span></div>
          <div className="table-wrap">
            <table className="dt" style={{ minWidth: 900 }}>
              <thead>
                <tr>
                  <th className="col-text">Section</th>
                  <th className="col-money">Views</th>
                  <th className="col-money">People</th>
                  <th className="col-money">Avg time</th>
                  <th className="col-money">Clicks</th>
                  <th className="col-money">Signed up after</th>
                  <th className="col-money">Paid after</th>
                  <th className="col-text" style={{ width: '22%' }} />
                </tr>
              </thead>
              <tbody>
                {sections.length === 0 ? (
                  <tr><td colSpan={8}><div className="empty"><div className="empty-desc">No section views in this range.</div></div></td></tr>
                ) : sections.map(x => (
                  <tr key={x.section}>
                    <td className="col-text mono">{x.section}</td>
                    <td className="col-money mono">{x.views}</td>
                    <td className="col-money mono">{x.people}</td>
                    <td className="col-money mono">{fmtSec(x.avgSec)}</td>
                    <td className="col-money mono">{x.clicks}</td>
                    <td className="col-money mono">{x.signedAfter} · {pct(x.signedAfter, x.people)}%</td>
                    <td className="col-money mono">{x.paidAfter} · {pct(x.paidAfter, x.people)}%</td>
                    <td className="col-text"><Bar value={x.people} max={sections[0]?.people ?? 0} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="panel-body tight muted" style={{ fontSize: 12 }}>
            A view = half of the section (or half the screen) in sight. Avg time = seconds in sight per view. &ldquo;After&rdquo; = signed up / paid at or after first seeing the section.
            {scroll.length > 0 && <> Landing scroll depth: {scroll.map(d => `${d.depth}% · ${d.people}`).join('  /  ')} people.</>}
          </div>
        </div>

        <div className="panel" style={{ marginBottom: 16 }}>
          <div className="panel-header"><span className="panel-title">Clicks</span></div>
          <div className="table-wrap">
            <table className="dt" style={{ minWidth: 900 }}>
              <thead>
                <tr>
                  <th className="col-text">Element</th>
                  <th className="col-text">Goes to</th>
                  <th className="col-text">Section</th>
                  <th className="col-money">Clicks</th>
                  <th className="col-money">People</th>
                  <th className="col-money">→ Signed up</th>
                  <th className="col-money">→ Paid</th>
                </tr>
              </thead>
              <tbody>
                {clicks.length === 0 ? (
                  <tr><td colSpan={7}><div className="empty"><div className="empty-desc">No clicks in this range.</div></div></td></tr>
                ) : clicks.map((c, i) => (
                  <tr key={i}>
                    <td className="col-text">{c.label || <span className="muted">(no label)</span>}</td>
                    <td className="col-text mono">{c.href || '—'}</td>
                    <td className="col-text mono">{c.section || '—'}</td>
                    <td className="col-money mono">{c.clicks}</td>
                    <td className="col-money mono">{c.people}</td>
                    <td className="col-money mono">{c.signedAfter} · {pct(c.signedAfter, c.people)}%</td>
                    <td className="col-money mono">{c.paidAfter} · {pct(c.paidAfter, c.people)}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="panel" style={{ marginBottom: 16 }}>
          <div className="panel-header"><span className="panel-title">Top pages and drop-off</span></div>
          <div className="table-wrap">
            <table className="dt" style={{ minWidth: 860 }}>
              <thead>
                <tr>
                  <th className="col-text">Page</th>
                  <th className="col-money">Views</th>
                  <th className="col-money">People</th>
                  <th className="col-money">Entries</th>
                  <th className="col-money">Exits</th>
                  <th className="col-money">Exit rate</th>
                  <th className="col-money">Bounce</th>
                  <th className="col-money">Median time</th>
                </tr>
              </thead>
              <tbody>
                {pages.length === 0 ? (
                  <tr><td colSpan={8}><div className="empty"><div className="empty-desc">No page views in this range.</div></div></td></tr>
                ) : pages.map(p => {
                  const exitRate = pct(p.exits, p.views);
                  return (
                    <tr key={p.path}>
                      <td className="col-text mono">{p.path}</td>
                      <td className="col-money mono">{p.views}</td>
                      <td className="col-money mono">{p.visitors}</td>
                      <td className="col-money mono">{p.entries}</td>
                      <td className="col-money mono">{p.exits}</td>
                      <td className="col-money"><span className={`chip ${exitRate >= 60 ? 'danger' : exitRate >= 35 ? 'warning' : 'success'}`}>{exitRate}%</span></td>
                      <td className="col-money mono">{pct(p.bounces, p.entries)}%</td>
                      <td className="col-money mono">{fmtSec(p.medianSec)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="panel-body tight muted" style={{ fontSize: 12 }}>
            Exit = the last page a session viewed. Bounce = sessions that saw only this page, of those that started on it. Median time = until the next page view (under 30 minutes).
          </div>
        </div>

        <div className="grid-2col" style={{ marginBottom: 16 }}>
          <div className="grid-left">
            <div className="panel">
              <div className="panel-header"><span className="panel-title">By day (UTC)</span></div>
              <div className="table-wrap">
                <table className="dt" style={{ minWidth: 420 }}>
                  <thead><tr><th className="col-date">Day</th><th className="col-money">Visitors</th><th className="col-money">Accounts</th><th className="col-money">Paid</th><th className="col-text" style={{ width: '40%' }} /></tr></thead>
                  <tbody>
                    {days.length === 0 ? (
                      <tr><td colSpan={5}><div className="empty"><div className="empty-desc">No data.</div></div></td></tr>
                    ) : days.map(d => (
                      <tr key={String(d.day)}>
                        <td className="col-date mono">{isoDay(new Date(d.day))}</td>
                        <td className="col-money mono">{d.visitors}</td>
                        <td className="col-money mono">{d.signup}</td>
                        <td className="col-money mono">{d.paid}</td>
                        <td className="col-text"><Bar value={d.visitors} max={maxDay} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
          <div className="grid-right">
            <div className="panel">
              <div className="panel-header"><span className="panel-title">Errors visitors saw</span></div>
              <div className="table-wrap">
                <table className="dt" style={{ minWidth: 420 }}>
                  <thead><tr><th className="col-text">Message</th><th className="col-text">Page</th><th className="col-money">Times</th><th className="col-money">People</th></tr></thead>
                  <tbody>
                    {errors.length === 0 ? (
                      <tr><td colSpan={4}><div className="empty"><div className="empty-desc">No errors recorded.</div></div></td></tr>
                    ) : errors.map((e, i) => (
                      <tr key={i}>
                        <td className="col-text">{e.message ?? '—'}</td>
                        <td className="col-text mono">{e.path}</td>
                        <td className="col-money mono">{e.count}</td>
                        <td className="col-money mono">{e.people}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>

        <div className="panel">
          <div className="panel-header">
            <span className="panel-title">Recent visitors</span>
            <form method="get" action="/admin/analytics/visitor" style={{ display: 'flex', gap: 8 }}>
              <input className="form-input" name="id" placeholder="USR-… or visitor id" aria-label="Open timeline" style={{ minWidth: 200 }} />
              <button className="btn sm" type="submit">Open timeline</button>
            </form>
          </div>
          <div className="table-wrap">
            <table className="dt" style={{ minWidth: 900 }}>
              <thead>
                <tr>
                  <th className="col-id">Visitor</th>
                  <th className="col-text">Source</th>
                  <th className="col-text">Device</th>
                  <th className="col-money">Views</th>
                  <th className="col-text">Last page</th>
                  <th className="col-status">Reached</th>
                  <th className="col-date">First seen</th>
                  <th className="col-date">Last seen</th>
                </tr>
              </thead>
              <tbody>
                {people.length === 0 ? (
                  <tr><td colSpan={8}><div className="empty"><div className="empty-desc">No visitors in this range.</div></div></td></tr>
                ) : people.map(p => (
                  <tr key={p.person}>
                    <td className="col-id">
                      <Link className="td-link mono" href={`/admin/analytics/visitor?id=${encodeURIComponent(p.userId ?? p.person)}`}>
                        {p.userId ?? `${p.person.slice(0, 10)}…`}
                      </Link>
                    </td>
                    <td className="col-text mono">{p.src ?? <span className="muted">—</span>}</td>
                    <td className="col-text">{p.device ?? '—'}{p.country ? ` · ${p.country}` : ''}</td>
                    <td className="col-money mono">{p.views}</td>
                    <td className="col-text mono">{p.lastPath ?? '—'}</td>
                    <td className="col-status">
                      {p.paid ? <span className="chip paid">Paid</span> : p.signedUp ? <span className="chip new">Account</span> : <span className="chip muted">Visit</span>}
                    </td>
                    <td className="col-date">{fmtAdminStamp(p.firstAt)}</td>
                    <td className="col-date">{fmtAdminStamp(p.lastAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </main>
    </>
  );
}
