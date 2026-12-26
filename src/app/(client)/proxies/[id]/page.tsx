import Link from 'next/link';
import { planTitle, isPromoPlan } from '@/lib/plan-term';
import { notFound } from 'next/navigation';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { ClientTopbar } from '@/components/client/Topbar';
import { ClientProxyHeaderActions } from '@/components/client/ProxyDetailActions';
import { CredentialsBlock } from '@/components/client/CredentialsBlock';
import { WhitelistPanel } from '@/components/client/WhitelistPanel';
import { headers } from 'next/headers';
import { suggestedIp, WHITELIST_COPY } from '@/lib/whitelist-rules';
import { xgodoRef } from '@/lib/upstream/reset-rules';
import { xgodoConfigured } from '@/lib/upstream/xgodo';
import { RotationUrlPanel } from '@/components/client/RotationUrlPanel';
import { ProxyLabelEdit } from '@/components/client/ProxyLabelEdit';
import { ConnectionCheck } from '@/components/client/ConnectionCheck';
import { asProbeFail, probeClientText } from '@/lib/probe-rules';
import { fmtAdminStamp } from '@/lib/date';
import { expiryInfo, trialExpiryLabel } from '@/lib/expiry';

const cap = (s: string) => (s ? s.charAt(0) + s.slice(1).toLowerCase() : '');

export default async function ClientProxyDetail(props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const session = await getServerSession(authOptions);
  const proxy = await prisma.proxy.findUnique({
    where: { id: params.id },
    include: {
      // Exclude SUSPENDED orders — a suspended proxy is hidden from the client
      // (creds withdrawn); direct URL access then 404s via the guard below.
      assignments: { where: { releasedAt: null, order: { status: { not: 'SUSPENDED' } } }, include: { order: { include: { plan: true, client: true } } }, take: 1 },
      whitelist: { orderBy: { addedAt: 'asc' } },
    },
  });
  if (!proxy) notFound();
  const myAssignment = proxy.assignments[0];
  if (!myAssignment || myAssignment.order.clientId !== session!.user.id) notFound();
  const me = await prisma.user.findUnique({ where: { id: session!.user.id } });
  const exp = expiryInfo(myAssignment.order.expiresAt, Date.now());
  // The address this page was opened from (first x-forwarded-for hop, the
  // same contract as clientIp() in rate-limit.ts): offered in the whitelist form.
  const myIp = suggestedIp((await headers()).get('x-forwarded-for'));
  const whitelistAvailable = !!xgodoRef(proxy) && xgodoConfigured() && !proxy.upstreamResetPending;
  const whitelistOn = proxy.whitelist.length > 0;

  return (
    <>
      <ClientTopbar breadcrumb={[{ label: 'Proxies', href: '/proxies' }, { label: `Proxy ${proxy.id}` }]} balance={Number(me?.balance ?? 0)} />
      <main style={{ padding: '24px 32px 32px', overflowY: 'auto' }}>
        <div style={{ maxWidth: 'var(--page-w)', margin: '0 auto', width: '100%' }}>
          <div className="detail-header">
            <div className="detail-header-left">
              <div className="detail-id">{proxy.id}</div>
              <div className="detail-chips">
                {proxy.status === 'MAINTENANCE'
                  ? <span className="chip maintenance">Maintenance</span>
                  : <span className={`chip ${proxy.health.toLowerCase()}`}>{cap(proxy.health)}</span>}
                {proxy.label && <span className="chip accent">{proxy.label}</span>}
              </div>
            </div>
            <div className="detail-actions">
              <ClientProxyHeaderActions
                proxyId={proxy.id}
                health={proxy.health}
                creds={{ ip: proxy.ip, port: proxy.port, username: proxy.username, password: proxy.password }}
                rotationUrl={proxy.rotationUrl}
              />
            </div>
          </div>

          <div className="grid-detail">
            <div className="grid-left">
              <CredentialsBlock proxies={[{
                id: proxy.id,
                ip: proxy.ip, port: proxy.port,
                username: proxy.username, password: proxy.password,
                carrier: proxy.carrier, region: proxy.region,
              }]} />
              <RotationUrlPanel rotationUrl={proxy.rotationUrl} />
              <WhitelistPanel proxyId={proxy.id} entries={proxy.whitelist.map(w => ({ id: w.id, ip: w.ip }))} myIp={myIp} available={whitelistAvailable} />
            </div>

            <div className="grid-right">
              <div className="panel">
                <div className="panel-header"><span className="panel-title">Info</span></div>
                {/* panel-body flush (canon): the kv-rows provide the 20px inset
                    themselves — plain panel-body doubled it to 40px (owner B8).
                    Auto rotation / Last rotated / Uptime·Latency removed — no
                    live telemetry yet (Phase-2 backlog). */}
                <div className="panel-body flush">
                  <div className="kv-row"><span className="kv-label">Order</span><span className="kv-val"><Link href={`/orders/${myAssignment.order.id}`} className="mono td-link">{myAssignment.order.id}</Link></span></div>
                  <div className="kv-row"><span className="kv-label">Plan</span><span className="kv-val">{planTitle(myAssignment.order.plan)}</span></div>
                  <div className="kv-row"><span className="kv-label">Carrier · Region</span><span className="kv-val">{proxy.carrier} · {proxy.region}</span></div>
                  <div className="kv-row"><span className="kv-label">Expires</span><span className="kv-val mono" style={{ whiteSpace: 'nowrap' }}>{fmtAdminStamp(myAssignment.order.expiresAt)}{exp && !exp.past ? ` · ${isPromoPlan(myAssignment.order.plan) ? trialExpiryLabel(myAssignment.order.status, exp) : exp.label}` : ''}</span></div>
                  <div className="kv-row kv-row-stack">
                    <span className="kv-label">Label</span>
                    <ProxyLabelEdit proxyId={proxy.id} current={proxy.label} />
                  </div>
                </div>
              </div>
              {/* The last test request through this proxy, whoever started it
                  (the client here, or the system's background run). No
                  response time for clients (owner decision 2026-12-26). */}
              <ConnectionCheck proxyId={proxy.id} blocked={whitelistOn ? WHITELIST_COPY.checkOff : null} last={whitelistOn ? null : proxy.probeAt && proxy.probeOk !== null ? {
                ok: proxy.probeOk, ip: proxy.probeOk ? proxy.probeIp : null, checkedAt: fmtAdminStamp(proxy.probeAt),
                note: proxy.probeOk ? null : probeClientText(asProbeFail(proxy.probeError) ?? 'timeout'),
              } : null} />
            </div>
          </div>
        </div>
      </main>
    </>
  );
}
