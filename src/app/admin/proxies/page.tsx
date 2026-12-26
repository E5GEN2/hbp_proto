import { xgodoConfigured } from '@/lib/upstream/xgodo';
import { RunHealthCheckButton } from '@/components/admin/HealthCheckButtons';
import { noAnswer, NO_ANSWER_LABEL, NO_ANSWER_WHERE } from '@/lib/probe-rules';
import { answerShown, resetReturnsToPool, RESET_DONE, RESET_ANSWER_LATE_MS } from '@/lib/upstream/reset-rules';
import Link from 'next/link';
import { requireAdmin } from '@/lib/require-admin';
import { notFound, redirect } from 'next/navigation';
import { prisma } from '@/lib/prisma';
import { AdminTopbar } from '@/components/admin/Topbar';
import { FilterBar } from '@/components/admin/FilterBar';
import { Pagination } from '@/components/admin/Pagination';
import { ProxiesBulkTable } from '@/components/admin/ProxiesBulkTable';
import { PROXY_PAGE_SIZES, proxyPageSize } from '@/lib/proxy-bulk';
import { proxyStats30 } from '@/lib/proxy-stats';
import { NO_STATS, dataCell, uptimeCell } from '@/lib/proxy-stats-rules';


export default async function AdminProxiesPage(props: { searchParams: Promise<Record<string, string | undefined>> }) {
  const searchParams = await props.searchParams;
  await requireAdmin();
  const q = searchParams.q?.trim() ?? '';
  const carrier = searchParams.carrier ?? '';
  const region = searchParams.region ?? '';
  const pool = searchParams.pool ?? '';
  const page = Math.max(1, parseInt(searchParams.page ?? '1', 10) || 1);
  // Rows per page: 12 (canon) / 50 / 100 — a bulk action works on the rows of
  // one page, so a larger page is what makes it useful on a big pool.
  const PER_PAGE = proxyPageSize(searchParams.per);

  // ?client=USR-… narrows the page to one client's proxies: the default view
  // is what currently serves them; the History tab is what used to.
  const clientId = searchParams.client?.trim() ?? '';
  const historyMode = !!clientId && searchParams.history === '1';
  const clientRow = clientId
    ? await prisma.user.findUnique({ where: { id: clientId }, select: { id: true, name: true, role: true } })
    : null;
  if (clientId && (!clientRow || clientRow.role !== 'CLIENT')) notFound();

  const baseWhere: any = {};
  if (carrier) baseWhere.carrier = carrier;
  if (region) baseWhere.region = region;
  if (pool) baseWhere.pool = pool;
  if (q) {
    baseWhere.OR = [
      { id: { contains: q, mode: 'insensitive' } },
      { modem: { contains: q, mode: 'insensitive' } },
      { ip: { contains: q, mode: 'insensitive' } },
      // History rows display the client's PAST order, so search matches that
      // assignment's order id there — currentOrderId points elsewhere by then.
      historyMode
        ? { assignments: { some: { releasedAt: { not: null }, order: { clientId }, orderId: { contains: q, mode: 'insensitive' } } } }
        : { currentOrderId: { contains: q, mode: 'insensitive' } },
    ];
  }

  const activeScope = clientId
    ? { assignments: { some: { releasedAt: null, order: { clientId } } } }
    : {};
  // A proxy the client is CURRENTLY using stays out of History even if it also
  // served them before (renewal re-assignment) — no row in both tabs.
  const historyScope = {
    assignments: {
      some: { releasedAt: { not: null }, order: { clientId } },
      none: { releasedAt: null, order: { clientId } },
    },
  };

  const nowMs = Date.now();
  const viewWhere = (() => {
    if (historyMode) return {};
    if (searchParams.status) return { status: searchParams.status.toUpperCase() as any };
    if (searchParams.health === 'faulty') return { status: 'FAULTY' as const };
    if (searchParams.health === 'maintenance') return { status: 'MAINTENANCE' as const };
    // Released proxies that wait for the credential reset at the provider.
    if (searchParams.health === 'reset') return { upstreamResetPending: true };
    // No answer to PROBE_ALERT_FAILS background health checks in a row.
    if (searchParams.health === 'noanswer') return NO_ANSWER_WHERE;
    return {};
  })();

  // AND-composition keeps the search OR and a tab's own OR from clobbering
  // each other in a spread.
  const where = historyMode
    ? { AND: [baseWhere, historyScope] }
    : { AND: [baseWhere, viewWhere, activeScope] };

  const [proxies, total, total_all, faulty, maint, noAnswerCount, resetQueue, resetStuck, available, assigned, historyCount, catalogItems] = await Promise.all([
    prisma.proxy.findMany({ where, orderBy: { id: 'asc' }, skip: (page - 1) * PER_PAGE, take: PER_PAGE }),
    prisma.proxy.count({ where }),
    prisma.proxy.count({ where: { AND: [baseWhere, activeScope] } }),
    prisma.proxy.count({ where: { AND: [baseWhere, { status: 'FAULTY' }, activeScope] } }),
    prisma.proxy.count({ where: { AND: [baseWhere, { status: 'MAINTENANCE' }, activeScope] } }),
    prisma.proxy.count({ where: { AND: [baseWhere, NO_ANSWER_WHERE, activeScope] } }),
    clientId ? Promise.resolve(0) : prisma.proxy.count({ where: { AND: [baseWhere, { upstreamResetPending: true }] } }),
    clientId ? Promise.resolve(0) : prisma.proxy.count({ where: { AND: [baseWhere, { upstreamResetPending: true, OR: [{ upstreamResetError: { not: null } }, { upstreamResetStep: { gte: RESET_DONE }, ipRotatedAt: { lte: new Date(Date.now() - RESET_ANSWER_LATE_MS) } }] }] } }),
    clientId ? Promise.resolve(0) : prisma.proxy.count({ where: { AND: [baseWhere, { status: 'AVAILABLE' }] } }),
    clientId ? Promise.resolve(0) : prisma.proxy.count({ where: { AND: [baseWhere, { status: 'ASSIGNED' }] } }),
    clientId ? prisma.proxy.count({ where: { AND: [baseWhere, historyScope] } }) : Promise.resolve(0),
    prisma.catalogItem.findMany({ where: { kind: { in: ['CARRIER', 'REGION', 'POOL'] } } }),
  ]);
  // Data 30D and Uptime 30D of the rows on this page (stored day rows).
  const statsNow = new Date(nowMs);
  const stats = await proxyStats30(proxies.map(p => p.id), statsNow);
  // A failed reset, or a queue that cannot move because the server has no API token.
  const resetWarn = resetStuck > 0 || (resetQueue > 0 && !xgodoConfigured());
  const carriers = catalogItems.filter(c => c.kind === 'CARRIER').map(c => c.value);
  const regions = catalogItems.filter(c => c.kind === 'REGION').map(c => c.value);
  const pools = catalogItems.filter(c => c.kind === 'POOL').map(c => c.value);

  // History rows carry the client's own past assignment (order, release date,
  // reason) instead of the proxy's live pointers.
  const histByProxy = new Map<string, { orderId: string; releasedAt: Date | null; reason: string | null }>();
  if (historyMode && proxies.length > 0) {
    const released = await prisma.assignment.findMany({
      where: { proxyId: { in: proxies.map(p => p.id) }, releasedAt: { not: null }, order: { clientId } },
      orderBy: { releasedAt: 'desc' },
      select: { proxyId: true, orderId: true, releasedAt: true, reason: true },
    });
    for (const a of released) if (!histByProxy.has(a.proxyId)) histByProxy.set(a.proxyId, { orderId: a.orderId, releasedAt: a.releasedAt, reason: a.reason });
  }

  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(searchParams)) if (v) sp.set(k, v);

  // A page past the end (a bulk action emptied the last page, or an old link)
  // goes to the last page that exists instead of an empty table with no way back.
  const lastPage = Math.max(1, Math.ceil(total / PER_PAGE));
  if (page > lastPage) {
    const r = new URLSearchParams(sp);
    if (lastPage > 1) r.set('page', String(lastPage)); else r.delete('page');
    redirect(`/admin/proxies${r.toString() ? `?${r.toString()}` : ''}`);
  }

  function tabLink(params: Record<string, string | null>, label: string, count: number, active: boolean, emphasis = false) {
    const tsp = new URLSearchParams(sp);
    tsp.delete('status'); tsp.delete('health'); tsp.delete('history'); tsp.delete('page');
    for (const [k, v] of Object.entries(params)) if (v) tsp.set(k, v);
    return (
      <Link href={`/admin/proxies?${tsp.toString()}`} className={`tab ${emphasis ? 'emphasis' : ''} ${active ? 'active' : ''}`}>
        {label}<span className="tab-count">{count}</span>
      </Link>
    );
  }

  return (
    <>
      <AdminTopbar crumbs={clientRow
        ? [
            { label: 'Clients', href: '/admin/clients' },
            { label: `${clientRow.id} · ${clientRow.name}`, href: `/admin/clients/${clientRow.id}` },
            { label: 'Proxies' },
          ]
        : [{ label: 'Proxies' }]} />
      <main style={{ padding: '24px 32px 32px', overflowY: 'auto' }}>
        {/* Canon (prototype.html proxies): «+ Register proxy» is the primary
            at the RIGHT END of the filter bar, not a topbar action. */}
        <FilterBar
          filters={[
            { kind: 'search', name: 'q' },
            { kind: 'select', name: 'carrier', label: 'Carrier: all', size: 'sm', options: carriers.map(c => ({ value: c, label: c })) },
            { kind: 'select', name: 'region', label: 'Region: all', size: 'md', options: regions.map(r => ({ value: r, label: r })) },
            { kind: 'select', name: 'pool', label: 'Pool: all', size: 'lg', options: pools.map(p => ({ value: p, label: p })) },
          ]}
          action={<div style={{ display: 'flex', gap: 8, flexShrink: 0, marginLeft: 'auto' }}>{!clientId && <RunHealthCheckButton />}<Link href="/admin/proxies/new" className="btn primary">+ Register proxy</Link></div>}
        />

        <div className="panel">
          <div className="tabs">
            {tabLink({ health: 'faulty' }, '⚠ Health Issues', faulty, searchParams.health === 'faulty', true)}
            {tabLink({}, clientId ? 'Active' : 'All', total_all, !searchParams.health && !searchParams.status && !historyMode)}
            {/* Assigned/Available are meaningless inside one client's view —
                everything here is assigned to them by definition. */}
            {!clientId && tabLink({ status: 'assigned' }, 'Assigned', assigned, searchParams.status === 'assigned')}
            {!clientId && tabLink({ status: 'available' }, 'Available', available, searchParams.status === 'available')}
            {tabLink({ health: 'maintenance' }, 'Maintenance', maint, searchParams.health === 'maintenance')}
            {/* Proxies that fail the background health check. Shown only when
                there is something in it. */}
            {(noAnswerCount > 0 || searchParams.health === 'noanswer') && tabLink({ health: 'noanswer' }, `⚠ ${NO_ANSWER_LABEL}`, noAnswerCount, searchParams.health === 'noanswer', true)}
            {/* Out of sale until the password and rotation link are changed at the
                provider. Shown only when there is something in it; emphasised
                when a reset failed. */}
            {!clientId && (resetQueue > 0 || searchParams.health === 'reset') && tabLink({ health: 'reset' }, resetWarn ? '⚠ Reset queue' : 'Reset queue', resetQueue, searchParams.health === 'reset', resetWarn)}
            {clientId ? tabLink({ history: '1' }, 'History', historyCount, historyMode) : null}
          </div>

          <ProxiesBulkTable historyMode={historyMode} proxies={proxies.map(p => {
            const hist = historyMode ? histByProxy.get(p.id) : undefined;
            return {
              id: p.id,
              currentOrderId: hist?.orderId ?? p.currentOrderId,
              carrier: p.carrier, region: p.region, pool: p.pool,
              ip: p.ip, port: p.port, username: p.username, password: p.password,
              modem: p.modem, data30: dataCell(stats.get(p.id) ?? NO_STATS, statsNow), uptime30: uptimeCell(stats.get(p.id) ?? NO_STATS, statsNow), status: p.status,
              registeredAt: p.registeredAt,
              resetPending: p.upstreamResetPending, resetFailed: p.upstreamResetPending && !!p.upstreamResetError,
              resetAnswer: resetReturnsToPool(p) ? answerShown(p, nowMs) : 'none', noAnswer: noAnswer(p),
              histReleasedAt: hist?.releasedAt ?? null,
              histReason: hist ? (hist.reason ?? 'RELEASED') : null,
            };
          })} />

          <Pagination total={total} page={page} perPage={PER_PAGE} basePath="/admin/proxies" search={sp} />
          {total > PROXY_PAGE_SIZES[0] && (
            <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 8, padding: '8px 20px 12px', fontSize: 12, color: 'var(--muted)' }}>
              <span>Rows per page</span>
              {PROXY_PAGE_SIZES.map(sz => {
                const psp = new URLSearchParams(sp);
                psp.delete('page');
                if (sz === PROXY_PAGE_SIZES[0]) psp.delete('per'); else psp.set('per', String(sz));
                return <Link key={sz} href={`/admin/proxies?${psp.toString()}`} className={`page-btn ${PER_PAGE === sz ? 'active' : ''}`}>{sz}</Link>;
              })}
            </div>
          )}
        </div>
      </main>
    </>
  );
}
