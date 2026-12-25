import Link from 'next/link';
import { planTitle, isPromoPlan } from '@/lib/plan-term';
import { notFound, redirect } from 'next/navigation';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { ClientTopbar } from '@/components/client/Topbar';
import { ClientOrderDetailActions } from '@/components/client/OrderDetailActions';
import { money } from '@/lib/money';
import { fmtAdminStamp } from '@/lib/date';
import { canRenewNow, expiryInfo, needsRenewal, renewalChip } from '@/lib/expiry';
import { payHold } from '@/lib/renewal-charge';
import { byRecency, LIFECYCLE } from '@/lib/timeline';
import { loadTierGraceHours, renewalClosed } from '@/lib/grace';



export default async function ClientOrderDetail(props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const session = await getServerSession(authOptions);
  const order = await prisma.order.findUnique({
    where: { id: params.id },
    include: {
      plan: true,
      payments: { orderBy: { createdAt: 'desc' } },
      assignments: { where: { releasedAt: null }, include: { proxy: true } },
    },
  });
  if (!order) notFound();
  if (order.clientId !== session!.user.id) redirect('/orders');

  const me = await prisma.user.findUnique({ where: { id: session!.user.id } });
  const nowMs = Date.now();
  // Money on its way or under verification: the server refuses a renewal, so
  // no Renew button, and the order reads "Confirming" rather than "Past due".
  const hold = payHold(order.payments);
  // Only past the end date, where the chip below says why (same rule as the list).
  const renewBlocked = hold !== '' && !!order.expiresAt && order.expiresAt.getTime() <= nowMs;
  // Promo plan (Trial): never renewed — no Renew, no "Expiring" chip, no auto-renew.
  const trial = isPromoPlan(order.plan);
  const expiringActive = canRenewNow(order.status, order.expiresAt, nowMs, renewBlocked, trial);
  // Same chip as the Orders list (one rule, lib/expiry.ts).
  const dueChip = needsRenewal(order.status, order.expiresAt, nowMs, trial) ? renewalChip(expiryInfo(order.expiresAt, nowMs), hold) : null;
  // Renewal closed (past grace AND proxies released) → the action header offers
  // "Buy again" (fresh checkout of the same terms, no renewOf) instead of
  // "Renew". renewalClosed = clock + live-assignment count; order.assignments is
  // already filtered to releasedAt=null, so its length is the live count. The
  // server enforces the same predicate (renewal-policy PR).
  const tierGrace = await loadTierGraceHours();
  const graceClient = { tier: me?.tier ?? 'STANDARD' as const, graceHoursOverride: me?.graceHoursOverride ?? null };
  const pastGrace = renewalClosed(order.expiresAt, order.assignments.length, graceClient, tierGrace, Date.now());
  const buyAgainHref = `/checkout?duration=${order.plan.durationDays}&qty=${order.qty}&location=${encodeURIComponent(order.region)}`;
  const isPaid = ['PAID', 'CONFIRMED', 'FREE'].includes(order.paymentStatus);
  const lastPay = order.payments[0] ?? null;

  // Under-provisioned: the order is paid & active but runs below the quantity
  // it bought (a proxy went faulty / was released mid-term). Tell the client
  // instead of letting proxies silently vanish from the list. A faulty/offline
  // proxy keeps its assignment but isn't serving, so it counts as a deficit.
  const liveProxies = order.assignments.filter(a => a.proxy.status !== 'FAULTY' && a.proxy.health !== 'OFFLINE').length;
  const underProvisioned = order.status === 'ACTIVE' && isPaid && liveProxies < order.qty;

  // Activity timeline (synthesized from order + payments)
  type Event = { at: Date; seq: number; tone: string; title: string; detail?: string };
  const events: Event[] = [];
  events.push({ at: order.createdAt, seq: LIFECYCLE.placed, tone: 'info', title: 'Order placed', detail: `${planTitle(order.plan)} · ${order.qty} ${order.qty === 1 ? 'proxy' : 'proxies'} · ${money(Number(order.amount))}` });
  if (underProvisioned) {
    events.push({ at: order.updatedAt, seq: LIFECYCLE.alert, tone: 'warning', title: 'Replacement in progress', detail: `${liveProxies} of ${order.qty} proxies attached — we're arranging the rest.` });
  }
  for (const p of [...order.payments].reverse()) {
    // Is this charge a renewal (vs the original purchase)? Two signals, OR'd:
    //   · renewalDiscountApplied stamp — set (true/false) on every renewal
    //     charge created since 2026-08-21, null on purchases; precise, and
    //     catches a renewal charged within minutes of purchase.
    //   · created well after the order — the purchase charge is always in the
    //     order's own tx (≈ same instant), so a charge minted >5 min later is
    //     a renewal. This backfills the label for renewals that had already
    //     SETTLED before the stamp column existed (its migration only
    //     backfilled unsettled charges), so an order renewed both before and
    //     after that date reads consistently. Same +5min rule the migration used.
    const isRenewalPay = p.renewalDiscountApplied !== null
      || p.createdAt.getTime() > order.createdAt.getTime() + 5 * 60_000;
    if (p.status === 'CONFIRMED' || p.status === 'PAID') events.push({ at: p.confirmedAt ?? p.createdAt, seq: LIFECYCLE.paid, tone: 'success', title: isRenewalPay ? 'Renewal payment confirmed' : 'Payment confirmed', detail: `${p.method} · ${p.provider}` });
    else if (p.status === 'AWAITING' || p.status === 'PENDING') events.push({ at: p.createdAt, seq: LIFECYCLE.awaiting, tone: 'warning', title: 'Awaiting payment', detail: 'Complete checkout to provision proxies.' });
    // A renewal charge that was superseded — the order was renewed another
    // way after it was opened (a balance renewal retires an unpaid crypto
    // charge, audit MON-02) — is not a failure and has nothing to retry.
    else if (p.status === 'FAILED' && p.renewalDiscountApplied !== null && order.payments.some(q =>
      q.id !== p.id && (q.status === 'CONFIRMED' || q.status === 'PAID') && q.renewalDiscountApplied !== null
      && q.confirmedAt !== null && q.confirmedAt.getTime() > p.createdAt.getTime()))
      events.push({ at: p.createdAt, seq: LIFECYCLE.failed, tone: 'muted', title: 'Crypto payment not needed', detail: 'The order was renewed another way. Anything sent to that address is added to your balance.' });
    else if (p.status === 'FAILED') events.push({ at: p.createdAt, seq: LIFECYCLE.failed, tone: 'danger', title: 'Payment failed', detail: 'Retry from this order or contact support.' });
    else if (p.status === 'REFUND_REQUESTED' || p.status === 'REFUND_IN_PROGRESS') events.push({ at: p.confirmedAt ?? p.createdAt, seq: LIFECYCLE.refunded, tone: 'warning', title: `Refund in progress · ${money(Number(p.refundedAmount ?? p.gross))}`, detail: p.status === 'REFUND_IN_PROGRESS' ? 'Being returned to you — you’ll be notified when it’s sent.' : 'Your refund request is under review.' });
    else if (p.status === 'REFUNDED') events.push({ at: p.refundedAt ?? p.createdAt, seq: LIFECYCLE.refunded, tone: 'muted', title: `Refunded ${money(Number(p.refundedAmount ?? p.gross))}` });
  }
  if (order.activatedAt) events.push({ at: order.activatedAt, seq: LIFECYCLE.provisioned, tone: 'violet', title: 'Provisioned', detail: `${order.assignments.length} mobile ${order.assignments.length === 1 ? 'proxy is' : 'proxies are'} live.` });
  else if (order.status === 'PROVISIONING') events.push({ at: order.updatedAt, seq: LIFECYCLE.fulfilling, tone: 'warning', title: 'Awaiting fulfillment', detail: 'Our team is preparing your proxies. Typical delivery within 24 hours.' });
  if (order.cancelledAt) events.push({ at: order.cancelledAt, seq: LIFECYCLE.cancelled, tone: 'danger', title: 'Cancelled', detail: order.cancelledReason ?? 'No charge was made.' });
  // Newest first — bucket by second, break ties by lifecycle stage so the
  // latest event is always on top. Same convention as the dashboard feed and
  // the admin Activity widget (EntityActivityWidget). See lib/timeline.ts.
  events.sort(byRecency);
  const tlDot = (tone: string) => (tone && tone !== 'muted' ? tone : '');

  return (
    <>
      <ClientTopbar breadcrumb={[{ label: 'Orders', href: '/orders' }, { label: `Order ${order.id}` }]} balance={Number(me?.balance ?? 0)} />
      <main style={{ padding: '24px 32px 32px', overflowY: 'auto' }}>
        <div style={{ maxWidth: 'var(--page-w)', margin: '0 auto', width: '100%' }}>
          <div className="detail-header">
            <div className="detail-header-left">
              <div className="detail-id">{order.id}</div>
              <div className="detail-chips">
                <span className={`chip ${order.status.toLowerCase().replace('_', '-')}`}>{order.status.charAt(0) + order.status.slice(1).toLowerCase().replace('_', ' ')}</span>
                {!isPaid && order.status !== 'CANCELLED' && <span className={`chip ${order.paymentStatus.toLowerCase()}`}>{order.paymentStatus.charAt(0) + order.paymentStatus.slice(1).toLowerCase()} payment</span>}
                {trial && <span className="chip accent">Trial</span>}
                {dueChip && <span className={`chip ${dueChip.tone}`}>{dueChip.text}</span>}
                {order.status === 'ACTIVE' && order.autoRenew && <span className="chip muted">Auto-renew on</span>}
              </div>
            </div>
            <div className="detail-actions">
              <ClientOrderDetailActions
                orderId={order.id}
                status={order.status}
                paymentStatus={order.paymentStatus}
                autoRenew={order.autoRenew}
                expiringActive={expiringActive}
                trial={trial}
                expiresAtMs={order.expiresAt ? order.expiresAt.getTime() : null}
                pastGrace={pastGrace}
                buyAgainHref={buyAgainHref}
              />
            </div>
          </div>

          {underProvisioned && (
            <div className="exc-banner" style={{ marginBottom: 16 }}>
              <span className="exc-banner-icon">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12 9v4M12 17h.01M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" /></svg>
              </span>
              <div className="exc-banner-body">
                <div className="exc-banner-title">Replacement in progress</div>
                <div className="exc-banner-desc">{liveProxies} of {order.qty} proxies are currently attached to this order. We&apos;re arranging a replacement for the {order.qty - liveProxies === 1 ? 'other one' : 'others'} — no action needed on your side.</div>
              </div>
            </div>
          )}

          <div className="grid-detail">
            <div className="grid-left">
              <div className="panel">
                <div className="panel-header"><span className="panel-title">Order snapshot</span></div>
                <div className="panel-body flush">
                  <div className="kv-row"><span className="kv-label">Plan</span><span className="kv-val">{planTitle(order.plan)}</span></div>
                  <div className="kv-row"><span className="kv-label">Carrier · Region</span><span className="kv-val">{order.plan.carrier} · {order.region}</span></div>
                  <div className="kv-row"><span className="kv-label">Quantity</span><span className="kv-val">{order.qty} {order.qty === 1 ? 'proxy' : 'proxies'}</span></div>
                  <div className="kv-row"><span className="kv-label">Amount</span><span className="kv-val mono">{money(Number(order.amount))}</span></div>
                  <div className="kv-row">
                    <span className="kv-label">Payment</span>
                    <span className="kv-val">
                      {lastPay ? <><span className="muted">{lastPay.method} · {fmtAdminStamp(lastPay.createdAt)}</span> <span style={{ marginLeft: 8 }}><span className={`chip ${isPaid ? 'paid' : order.paymentStatus.toLowerCase()}`}>{isPaid ? 'Paid' : order.paymentStatus.charAt(0) + order.paymentStatus.slice(1).toLowerCase()}</span></span></> : <span className="chip muted">—</span>}
                    </span>
                  </div>
                </div>
              </div>

              <div className="order-detail-split">
                <div className="panel">
                  <div className="panel-header"><span className="panel-title">Activity</span></div>
                  <div className="timeline activity-scroll">
                    {events.map((e, i) => (
                      <div className="tl-item" key={i}>
                        <span className={`tl-dot ${tlDot(e.tone)}`} />
                        <div className="tl-body">
                          <span className="tl-stamp">{fmtAdminStamp(e.at)}</span>
                          <span className="tl-title">{e.title}</span>
                          {e.detail && <span className="tl-detail">{e.detail}</span>}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
                {order.status === 'SUSPENDED' ? (
                  <div className="panel">
                    <div className="panel-header"><span className="panel-title">Assigned Proxies</span></div>
                    <div className="panel-body">
                      <span className="muted">This order is suspended — proxy access has been withdrawn. Contact support to resume.</span>
                    </div>
                  </div>
                ) : order.assignments.length > 0 && (
                  <div className="panel">
                    <div className="panel-header">
                      <span className="panel-title">Assigned Proxies</span>
                      <Link href={`/proxies?order=${order.id}`} className="panel-action">My Proxies →</Link>
                    </div>
                    <div className="widget-list activity-scroll">
                      {order.assignments.map(a => (
                        <Link key={a.id} className="widget-row" href={`/proxies/${a.proxy.id}`}>
                          <span className="widget-label"><span className="td-link">{a.proxy.id}</span></span>
                          <span className="widget-meta"><span className={`chip ${a.proxy.health.toLowerCase()}`}>{a.proxy.health.charAt(0) + a.proxy.health.slice(1).toLowerCase()}</span></span>
                        </Link>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>

            <div className="grid-right">
              <div className="panel">
                <div className="panel-header"><span className="panel-title">Lifecycle</span></div>
                <div className="panel-body flush">
                  <div className="kv-row"><span className="kv-label">Created</span><span className="kv-val">{fmtAdminStamp(order.createdAt)}</span></div>
                  <div className="kv-row"><span className="kv-label">Activated</span><span className="kv-val">{order.activatedAt ? fmtAdminStamp(order.activatedAt) : '—'}</span></div>
                  <div className="kv-row"><span className="kv-label">Expires</span><span className="kv-val">{order.expiresAt ? fmtAdminStamp(order.expiresAt) : '—'}</span></div>
                  {trial
                    ? <div className="kv-row"><span className="kv-label">Renewal</span><span className="kv-val">Not renewed — one trial per account</span></div>
                    : <div className="kv-row"><span className="kv-label">Auto-renew</span><span className="kv-val"><span className={`chip ${order.autoRenew ? 'active' : 'muted'}`}>{order.autoRenew ? 'On' : 'Off'}</span></span></div>}
                  {order.cancelledAt && <div className="kv-row"><span className="kv-label">Cancelled</span><span className="kv-val">{fmtAdminStamp(order.cancelledAt)}</span></div>}
                </div>
              </div>
            </div>
          </div>
        </div>
      </main>
    </>
  );
}
