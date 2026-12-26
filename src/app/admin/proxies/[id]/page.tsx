import Link from 'next/link';
import { requireAdmin } from '@/lib/require-admin';
import { notFound } from 'next/navigation';
import { prisma } from '@/lib/prisma';
import { AdminTopbar } from '@/components/admin/Topbar';
import { fmtAdminStamp } from '@/lib/date';
import { MarkFaultyButton, ReleaseProxyButton, ReturnToPoolButton, MarkHealthyButton, MaintenanceButton, ReplaceProxyButton, EditProxyButton, DeleteProxyButton, UpstreamResetButtons } from '@/components/admin/ActionButtons';
import { resetState, xgodoRef, xgodoLinkId, nextResetStep, RESET_STEPS, manualOptions, RESET_COPY, answerShown, answerWaitStart, resetStepsDone, resetReturnsToPool, RESET_SETTLE_MS } from '@/lib/upstream/reset-rules';
import { noAnswer, NO_ANSWER_LABEL, probeFailText, asProbeFail, PROBE_ALERT_FAILS } from '@/lib/probe-rules';
import { HealthCheckButton } from '@/components/admin/HealthCheckButtons';
import { xgodoConfigured } from '@/lib/upstream/xgodo';
import { proxyStats30 } from '@/lib/proxy-stats';
import { NO_STATS, dataCell, uptimeCell, DATA_HELP, UPTIME_HELP } from '@/lib/proxy-stats-rules';
import { AddNoteToolbar } from '@/components/admin/toolbars/AddNoteToolbar';
import { EntityNotesPanel } from '@/components/admin/EntityNotesPanel';
import { EntityActivityWidget } from '@/components/admin/EntityActivityWidget';

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();

export default async function AdminProxyDetail(props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  await requireAdmin();
  const proxy = await prisma.proxy.findUnique({
    where: { id: params.id },
    include: {
      assignments: {
        where: { releasedAt: null },
        take: 1,
        include: { order: { include: { client: { select: { id: true, name: true } }, plan: { select: { name: true } } } } },
      },
      whitelist: { orderBy: { addedAt: 'asc' }, include: { user: { select: { name: true } } } },
    },
  });
  if (!proxy) notFound();

  const active = proxy.assignments[0];
  const statsNow = new Date();
  const stats = (await proxyStats30([proxy.id], statsNow)).get(proxy.id) ?? NO_STATS;
  const up30 = uptimeCell(stats, statsNow);
  const data30 = dataCell(stats, statsNow);
  const statTone = { ok: 'var(--success)', warn: 'var(--warning)', bad: 'var(--danger)', none: undefined } as const;
  const curlExample = `curl -x http://${proxy.ip}:${proxy.port} https://api.ipify.org`;
  const healthChip = proxy.health === 'HEALTHY' ? 'healthy' : 'faulty';
  // Credential reset at the provider after the last rental (lib/upstream).
  const reset = resetState(proxy);
  const resetLinked = !!xgodoRef(proxy);
  const resetStepLabel: Record<(typeof RESET_STEPS)[number], string> = {
    password: 'change the password', link: 'change the rotation link', cut: 'change the IP of the phone (this cuts open sessions)',
  };
  const resetNext = nextResetStep(proxy.upstreamResetStep);
  const resetCanRun = resetLinked && xgodoConfigured();
  const resetOptions = manualOptions({ xgodo: resetLinked, canRun: resetCanRun, step: proxy.upstreamResetStep, hasLink: !!xgodoLinkId(proxy.rotationUrl) });
  // The provider steps are done; the proxy must answer a test request before it is sold.
  // A proxy that was moved meanwhile (faulty, maintenance) has nothing to
  // wait for: the system closes its reset on the next run, with no test.
  const closing = resetStepsDone(proxy) && !resetReturnsToPool(proxy);
  const answer = closing ? 'none' : answerShown(proxy, Date.now());
  // Only a test of THIS wait counts as its "last test".
  const testedInWait = !!proxy.probeAt && proxy.probeAt.getTime() >= answerWaitStart(proxy) + RESET_SETTLE_MS;
  // Nothing will happen by itself: the API cannot reach this proxy, or the token is missing.
  const resetBad = answer === 'late' || (answer === 'none' && (reset === 'failed' || (reset === 'pending' && !resetCanRun)));
  // The last test request through the proxy, whoever started it.
  const lastCheck = proxy.probeAt && proxy.probeOk !== null
    ? (proxy.probeOk ? `Answered in ${proxy.probeMs} ms · exit IP ${proxy.probeIp ?? '—'}` : `No answer — ${probeFailText(asProbeFail(proxy.probeError) ?? 'timeout')}`)
    : null;

  return (
    <>
      <AdminTopbar crumbs={[
        { label: 'Proxies', href: '/admin/proxies' },
        { label: proxy.id },
      ]} />
      <main style={{ padding: '24px 32px 32px', overflowY: 'auto' }}>
        <div className="detail-page-shell">
        <div className="detail-header">
          <div className="detail-header-left">
            <div className="detail-id">{proxy.id}</div>
            <div className="detail-chips">
              <span className={`chip ${proxy.status.toLowerCase()}`}>{cap(proxy.status)}</span>
              <span className={`chip ${healthChip}`}>{cap(proxy.health)}</span>
              {reset !== 'none' && <span className={`chip ${resetBad ? 'faulty' : 'muted'}`}>{answer === 'late' ? RESET_COPY.lateChip : answer !== 'none' ? RESET_COPY.answerChip : reset === 'failed' ? RESET_COPY.failedChip : RESET_COPY.pendingChip}</span>}
              {reset === 'none' && noAnswer(proxy) && <span className="chip faulty cell-tip" data-tip={`No answer to ${PROBE_ALERT_FAILS} or more background health checks in a row. Status and health are not changed by a check.`}>{NO_ANSWER_LABEL}</span>}
            </div>
          </div>
          <div className="detail-header-actions">
            <AddNoteToolbar objectType="PROXY" objectId={proxy.id} label="Add note" />
            {reset === 'none' && proxy.whitelist.length === 0 && <HealthCheckButton proxyId={proxy.id} />}
            <EditProxyButton proxyId={proxy.id} initial={{ password: proxy.password, rotationUrl: proxy.rotationUrl }} />
            {(proxy.status === 'AVAILABLE' || proxy.status === 'ASSIGNED' || proxy.status === 'MAINTENANCE') && (
              <MaintenanceButton proxyId={proxy.id} inMaintenance={proxy.status === 'MAINTENANCE'} />
            )}
            {proxy.status === 'RELEASED' && !proxy.upstreamResetPending && <ReturnToPoolButton proxyId={proxy.id} />}
            {proxy.status === 'FAULTY' && <MarkHealthyButton proxyId={proxy.id} />}
            {active && (proxy.status === 'ASSIGNED' || proxy.status === 'FAULTY') && <ReplaceProxyButton proxyId={proxy.id} orderId={active.orderId} />}
            {(proxy.status === 'ASSIGNED' || proxy.status === 'FAULTY') && <ReleaseProxyButton proxyId={proxy.id} />}
            {proxy.status !== 'FAULTY' && <MarkFaultyButton proxyId={proxy.id} />}
            {/* Hard delete — only when not serving an order (server re-checks). */}
            {!active && proxy.status !== 'ASSIGNED' && proxy.status !== 'PROVISIONING' && !proxy.upstreamResetPending && <DeleteProxyButton proxyId={proxy.id} />}
          </div>
        </div>

        {reset !== 'none' && (
          <div className={`exc-banner${resetBad ? ' danger' : ''}`} style={{ marginTop: 16 }}>
            <div className="exc-banner-body">
              <div className="exc-banner-title">
                {answer === 'late' ? 'New credentials are set, but the proxy does not answer — this proxy is not for sale'
                  : answer !== 'none' ? 'New credentials are set — waiting for the proxy to answer'
                  : closing ? 'Credential reset is done — it closes on the next run'
                  : reset === 'failed' ? 'Credential reset failed — this proxy is not for sale'
                  : resetBad ? 'Credential reset cannot run — this proxy is not for sale'
                  : 'Credential reset is waiting — this proxy is not for sale yet'}
              </div>
              <div className="exc-banner-desc">
                {/* What is true NOW comes first; a stored error is the result of the last run. */}
                {answer !== 'none' ? <>
                  {answer === 'late' ? RESET_COPY.noAnswer : 'The password, the rotation link and the IP of the phone are changed. After an IP change the phone is off the network for a while. The system sends a test request through the proxy about every 30 seconds and returns the proxy to the pool by itself when it answers.'}
                  {' '}{answer === 'settling' ? 'The first test goes out 45 seconds after the IP change. ' : testedInWait && lastCheck && proxy.probeAt ? <>Last test: {lastCheck} ({fmtAdminStamp(proxy.probeAt)}). </> : 'No test request was sent yet. '}
                  {proxy.ipRotatedAt && <>IP changed {fmtAdminStamp(proxy.ipRotatedAt)}. </>}
                  If you close the reset without the system, the proxy stays released.
                </> : closing ? <>
                  The password, the rotation link and the IP of the phone are changed. This proxy does not return to the pool, so the system closes the reset on its next run without a test request. It keeps its status ({cap(proxy.status)}).
                </> : <>
                {!resetLinked ? (proxy.upstreamResetStep > 0 ? 'The login or rotation link of this proxy no longer has the Xgodo shape, so the system cannot finish the reset it started. Restore them with Edit and press Retry, or close the reset without the system.' : RESET_COPY.notLinked)
                  : !resetCanRun ? RESET_COPY.noToken
                  : proxy.upstreamResetError
                  ? (/[.!?]$/.test(proxy.upstreamResetError.trim()) ? proxy.upstreamResetError.trim() : `${proxy.upstreamResetError.trim()}.`)
                  : 'The password and the rotation link of the last client are changed at Xgodo, then the IP of the phone is changed, which cuts open sessions. The system does this on one of its next runs (every 5 minutes; many proxies at once take longer).'}
                {' '}
                {resetLinked && resetNext && <>Next step: {resetStepLabel[resetNext]} ({proxy.upstreamResetStep} of {RESET_STEPS.length} done). </>}
                {proxy.upstreamResetAttempts > 0 && <>Attempts: {proxy.upstreamResetAttempts}. </>}
                {!resetCanRun ? '' : proxy.upstreamResetManual ? 'The system does not retry this by itself. ' : reset === 'failed' ? 'The system retries it by itself. ' : ''}
                {proxy.upstreamResetSince && <>Waiting since {fmtAdminStamp(proxy.upstreamResetSince)}. </>}
                {!(proxy.status === 'RELEASED' && proxy.health === 'HEALTHY') ? `After the reset it keeps its status (${cap(proxy.status)}).`
                  : !proxy.upstreamResetReturn ? 'After the reset it stays released until you return it to the pool.'
                  : resetOptions.close ? 'After you confirm the manual reset it returns to the pool.'
                  : 'When the system finishes the reset, the proxy returns to the pool by itself; closed without the system, it stays released.'}
                </>}
              </div>
              <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
                <UpstreamResetButtons proxyId={proxy.id} canRetry={resetCanRun || answer !== 'none'} answering={answer !== 'none'} options={resetOptions} step={proxy.upstreamResetStep}
                  toPool={proxy.upstreamResetReturn && proxy.status === 'RELEASED' && proxy.health === 'HEALTHY'} />
              </div>
            </div>
          </div>
        )}

        {/* KPI strip — Uptime 30D · Data 30D (measured: lib/proxy-stats) · Last check (measured: the last test request through the proxy) */}
        <div className="kpi-row" style={{ gridTemplateColumns: 'repeat(3, 1fr)', marginTop: 16 }}>
          <div className="mini-stat"><div className="mini-stat-label">Uptime 30D <span className="help-tip" data-tip={UPTIME_HELP}>i</span></div><div className="mini-stat-value" style={{ color: statTone[up30.tone] }}>{up30.text}</div><div className="mini-stat-note">{up30.tip}</div></div>
          <div className="mini-stat"><div className="mini-stat-label">Data 30D <span className="help-tip" data-tip={DATA_HELP}>i</span></div><div className="mini-stat-value" style={{ color: data30.tone === 'warn' ? 'var(--warning)' : undefined }}>{data30.text}</div><div className="mini-stat-note">{data30.tip}</div></div>
          <div className="mini-stat"><div className="mini-stat-label">Last check</div><div className="mini-stat-value" style={{ color: proxy.probeOk === true ? 'var(--success)' : proxy.probeOk === false ? 'var(--danger)' : undefined }}>{proxy.probeOk === true ? `${proxy.probeMs} ms` : proxy.probeOk === false ? 'No answer' : '—'}</div>{proxy.whitelist.length > 0 && <div className="mini-stat-note">Not checked: the client's IP whitelist is on</div>}</div>
        </div>

        <div className="grid-detail" style={{ marginTop: 16 }}>
          <div className="grid-left">
            <div className="panel">
              <div className="panel-header"><span className="panel-title">Technical details</span></div>
              <div className="kv">
                <div className="kv-row"><span className="kv-key">Proxy ID</span><span className="kv-val">{proxy.id}</span></div>
                <div className="kv-row"><span className="kv-key">Carrier · Region</span><span className="kv-val">{proxy.carrier} · {proxy.region}</span></div>
                <div className="kv-row"><span className="kv-key">Pool</span><span className="kv-val">{proxy.pool}</span></div>
                <div className="kv-row"><span className="kv-key">Hardware ID</span><span className="kv-val">{proxy.modem}</span></div>
                <div className="kv-row"><span className="kv-key">Host</span><span className="kv-val mono">{proxy.ip}</span></div>
                <div className="kv-row"><span className="kv-key">Port</span><span className="kv-val mono">{proxy.port}</span></div>
                <div className="kv-row"><span className="kv-key">Username</span><span className="kv-val mono">{proxy.username}</span></div>
                <div className="kv-row"><span className="kv-key">Password</span><span className="kv-val mono">{proxy.password}</span></div>
                <div className="kv-row"><span className="kv-key">Rotation URL</span><span className="kv-val mono">{proxy.rotationUrl ?? <span className="muted">—</span>}</span></div>
                <div className="kv-row"><span className="kv-key">Protocols</span><span className="kv-val">HTTPS, SOCKS5</span></div>
                <div className="kv-row"><span className="kv-key">Last check</span><span className="kv-val wrap">{lastCheck && proxy.probeAt ? <>{lastCheck} · {fmtAdminStamp(proxy.probeAt)}{!proxy.probeOk && proxy.probeFails > 0 ? ` · ${proxy.probeFails} background ${proxy.probeFails === 1 ? 'check' : 'checks'} failed in a row` : ''}{!proxy.probeOk && proxy.probeOkAt ? ` · last answer ${fmtAdminStamp(proxy.probeOkAt)}` : ''}</> : <span className="muted">Not checked yet</span>}</span></div>
                <div className="kv-row"><span className="kv-key">Curl</span><span className="kv-val wrap">{curlExample}</span></div>
              </div>
            </div>

            {/* Client IP whitelist — read-only here. Every row is applied at the
                provider (lib/proxy-whitelist); the sweep keeps both sides equal. */}
            <div className="panel">
              <div className="panel-header"><span className="panel-title">IP whitelist<span className={`chip ${proxy.whitelist.length ? 'success' : 'muted'}`} style={{ marginLeft: 8, verticalAlign: 'middle' }}>{proxy.whitelist.length ? `On · ${proxy.whitelist.length}` : 'Off'}</span></span></div>
              {proxy.whitelist.length === 0 ? (
                <div className="kv">
                  <div className="kv-row"><span className="kv-val muted" style={{ textAlign: 'left' }}>No IP listed by the client: the proxy accepts any address with its login and password.</span></div>
                </div>
              ) : (
                <div className="kv">
                  <div className="kv-row"><span className="kv-val muted" style={{ textAlign: 'left' }}>Enforced at Xgodo: only these addresses can use the proxy, without the password. The portal cannot send a health check through it.</span></div>
                  {proxy.whitelist.map(w => (
                    <div key={w.id} className="kv-row">
                      <span className="kv-key mono">{w.ip}</span>
                      <span className="kv-val">{w.user?.name ?? w.addedBy} · {fmtAdminStamp(w.addedAt)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <EntityNotesPanel objectType="PROXY" objectId={proxy.id} />
          </div>

          <div className="grid-right">
            <div className="panel">
              <div className="panel-header"><span className="panel-title">Current assignment</span></div>
              <div className="kv">
                {active ? (
                  <>
                    <div className="kv-row"><span className="kv-key">Order</span><span className="kv-val"><Link href={`/admin/orders/${active.order.id}`} className="td-link">{active.order.id}</Link></span></div>
                    <div className="kv-row"><span className="kv-key">Client</span><span className="kv-val"><Link href={`/admin/clients/${active.order.client.id}`} className="client-link mono">{active.order.client.id}</Link> <span className="muted">· {active.order.client.name}</span></span></div>
                    <div className="kv-row"><span className="kv-key">Plan</span><span className="kv-val">{active.order.plan.name}</span></div>
                    <div className="kv-row"><span className="kv-key">Expires with order</span><span className="kv-val">{active.order.expiresAt ? fmtAdminStamp(active.order.expiresAt) : '—'}</span></div>
                  </>
                ) : (
                  <div className="kv-row"><span className="kv-key">Assignment</span><span className="kv-val muted">Not currently assigned</span></div>
                )}
              </div>
            </div>

            <EntityActivityWidget objectType="PROXY" objectId={proxy.id} />
          </div>
        </div>
        </div>
      </main>
    </>
  );
}
