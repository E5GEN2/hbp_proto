import Link from 'next/link';
import { planTitle } from '@/lib/plan-term';
import type { ReactNode } from 'react';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { ClientTopbar } from '@/components/client/Topbar';
import { PlanShowcase } from '@/components/client/PlanShowcase';
import { collapseLiveByDuration } from '@/lib/plan-tiers';
import { fullySoldOutDurations } from '@/lib/plan-availability';
import { purchaseUnitPrice } from '@/lib/renewal';
import { money } from '@/lib/money';
import { fmtAdminStamp } from '@/lib/date';
import { IN_FLIGHT_INCLUDE, payHold } from '@/lib/renewal-charge';
import { expiryInfo, expiryLabel, expiryTone, orderPaidAt, refundDetail, EXPIRING_WINDOW_MS } from '@/lib/expiry';
import { byRecency, LIFECYCLE } from '@/lib/timeline';

const PAID = ['PAID', 'CONFIRMED', 'FREE'];

function statusLabel(s: string) {
  return s === 'PENDING_RENEWAL' ? 'Pending renewal' : s.charAt(0) + s.slice(1).toLowerCase();
}
function statusClass(s: string) {
  return s.toLowerCase().replace(/_/g, '-');
}


export default async function ClientDashboard() {
  const session = await getServerSession(authOptions);
  const userId = session!.user.id;
  const me = await prisma.user.findUnique({ where: { id: userId } });

  const nowMs = Date.now();
  const [orders, activeOrders, expiringSoon, proxies, refundedPayments, faulty] = await Promise.all([
    prisma.order.findMany({
      where: { clientId: userId },
      orderBy: { createdAt: 'desc' },
      take: 10,
      // Confirmed payments: the feed stamps "paid" with the confirmation time.
      include: { plan: true, payments: { where: { confirmedAt: { not: null } }, select: { confirmedAt: true } } },
    }),
    prisma.order.count({ where: { clientId: userId, status: 'ACTIVE' } }),
    prisma.order.findMany({
      // Same set as the Orders page's Expiring tab (needsRenewal, lib/expiry.ts):
      // ACTIVE with at most 7 days left, or already past the end date (auto-renew
      // grace). The tab used to leave the past-due ones out; now both count them.
      // Not a promo plan (Trial): it is not renewed, so it is not "expiring".
      where: { clientId: userId, status: 'ACTIVE', expiresAt: { lte: new Date(nowMs + EXPIRING_WINDOW_MS) }, plan: { promo: false } },
      orderBy: { expiresAt: 'asc' },
      include: { plan: true, payments: IN_FLIGHT_INCLUDE },
    }),
    prisma.assignment.count({ where: { order: { clientId: userId, status: { not: 'SUSPENDED' } }, releasedAt: null } }),
    prisma.payment.findMany({ where: { clientId: userId, status: 'REFUNDED' }, orderBy: { createdAt: 'desc' }, take: 10 }),
    prisma.assignment.findMany({
      where: { order: { clientId: userId, status: { not: 'SUSPENDED' } }, releasedAt: null, proxy: { health: { not: 'HEALTHY' } } },
      include: { proxy: true },
      take: 10,
    }),
  ]);

  const hasOrders = orders.length > 0;
  const recentOrders = orders.slice(0, 5);

  // ── Activity feed (synthesized from orders / refunds / proxy health) ──
  // `stamp` replaces the time for an entry that is a current state, not an event.
  type Ev = { at: Date; seq: number; dot: string; title: ReactNode; detail: ReactNode; stamp?: string };
  const events: Ev[] = [];
  for (const o of orders) {
    const planLbl = `${planTitle(o.plan)} · ${o.region}`;
    // Terminal cancel note first — the placed/paid history stays below it.
    if (o.status === 'CANCELLED') {
      const reason = o.cancelledReason ? ` — ${o.cancelledReason.charAt(0).toLowerCase()}${o.cancelledReason.slice(1)}` : '';
      events.push({ at: o.cancelledAt ?? o.createdAt, seq: LIFECYCLE.cancelled, dot: 'muted',
        title: <>Order <Link href={`/orders/${o.id}`} className="td-link">{o.id}</Link> cancelled</>,
        detail: `${planLbl} · ${money(Number(o.amount))}${reason}.` });
    }
    if (PAID.includes(o.paymentStatus)) {
      if (o.activatedAt) {
        events.push({ at: o.activatedAt, seq: LIFECYCLE.provisioned, dot: 'violet',
          title: <>Order <Link href={`/orders/${o.id}`} className="td-link">{o.id}</Link> provisioned</>,
          detail: `${o.qty} mobile ${o.qty === 1 ? 'proxy' : 'proxies'} in ${o.region}.` });
      }
      events.push({ at: orderPaidAt(o.createdAt, o.payments), seq: LIFECYCLE.paid, dot: 'success',
        title: <>Order <Link href={`/orders/${o.id}`} className="td-link">{o.id}</Link> paid</>,
        detail: `${planLbl} · ${money(Number(o.amount))}.` });
    } else if (o.paymentStatus === 'AWAITING' || o.paymentStatus === 'PENDING') {
      events.push({ at: o.createdAt, seq: LIFECYCLE.awaiting, dot: 'warning',
        title: <>Order <Link href={`/orders/${o.id}`} className="td-link">{o.id}</Link> placed</>,
        detail: `${planLbl} · ${money(Number(o.amount))} — awaiting payment.` });
    } else if (o.paymentStatus === 'FAILED') {
      events.push({ at: o.createdAt, seq: LIFECYCLE.failed, dot: 'danger',
        title: <>Payment failed on <Link href={`/orders/${o.id}`} className="td-link">{o.id}</Link></>,
        detail: `${planLbl} · ${money(Number(o.amount))} — retry from Billing.` });
    } else if (o.paymentStatus === 'CANCELLED') {
      // Placement entry for an order cancelled before payment — no
      // "awaiting payment" tail, the cancel note above closes the story.
      events.push({ at: o.createdAt, seq: LIFECYCLE.placed, dot: 'muted',
        title: <>Order <Link href={`/orders/${o.id}`} className="td-link">{o.id}</Link> placed</>,
        detail: `${planLbl} · ${money(Number(o.amount))}.` });
    }
  }
  for (const p of refundedPayments) {
    events.push({ at: p.refundedAt ?? p.createdAt, seq: LIFECYCLE.refunded, dot: 'muted',
      title: <>Payment <Link href="/billing" className="td-link">{p.id}</Link> refunded</>,
      detail: refundDetail(money(Number(p.refundedAmount ?? p.gross))) });
  }
  for (const a of faulty) {
    const px = a.proxy;
    // A current state, not a dated event: the portal does not record when a
    // proxy's health changed (this entry used to carry the day the proxy was
    // attached and the words "Status flipped to"). Shown on top, stamped "Now";
    // the bell carries the dated alert.
    events.push({ at: new Date(nowMs), stamp: 'Now', seq: LIFECYCLE.alert, dot: px.health === 'OFFLINE' ? 'danger' : 'warning',
      title: <>Health alert on <Link href={`/proxies/${px.id}`} className="td-link">{px.id}</Link></>,
      detail: <>Currently <span className={`chip ${px.health.toLowerCase()}`}>{px.health.toLowerCase()}</span> — you can request a replacement on the proxy page.</> });
  }
  // Newest first — bucket by second, break ties by lifecycle stage. See lib/timeline.ts.
  events.sort(byRecency);

  return (
    <>
      <ClientTopbar title="Dashboard" balance={Number(me?.balance ?? 0)} />
      <main style={{ padding: '24px 32px 32px', overflowY: 'auto' }}>
        <div className="dash-body" style={{ maxWidth: 'var(--page-w)', margin: '0 auto', width: '100%' }}>
          {/* KPI strip */}
          <div className="kpi-strip">
            <Link className="kpi-card" href="/orders">
              <div className="kpi-label">Active orders</div>
              <div className="kpi-value">{activeOrders}</div>
              <div className="kpi-accent-bar green" />
            </Link>
            <Link className="kpi-card" href="/proxies">
              <div className="kpi-label">Total proxies</div>
              <div className="kpi-value">{proxies}</div>
              <div className="kpi-accent-bar blue" />
            </Link>
            <Link className="kpi-card" href="/orders?tab=expiring">
              <div className="kpi-label">Expiring soon</div>
              <div className="kpi-value">{expiringSoon.length}</div>
              {/* Owner decision (item 1): fixed card-identity red, like the canon
                  strip's green/blue/red — not conditional on the count. */}
              <div className="kpi-accent-bar red" />
            </Link>
          </div>

          {!hasOrders ? (
            <div className="panel">
              <div className="panel-header"><span className="panel-title">Choose your plan</span></div>
              <div className="panel-body">
                <EmptyPlans clientDiscountPct={me?.clientDiscountPct ?? null} />
              </div>
            </div>
          ) : (
            <>
              {/* Recent orders + Expiring soon */}
              <div className="card-2col">
                <div className="panel">
                  <div className="panel-header">
                    <span className="panel-title">Recent orders</span>
                    <Link className="panel-action" href="/orders">View all</Link>
                  </div>
                  <div className="widget-list">
                    {recentOrders.length === 0 ? (
                      <div className="empty" style={{ padding: '32px 20px' }}><div className="empty-desc">No orders yet.</div></div>
                    ) : recentOrders.map(o => (
                      <Link key={o.id} className="widget-row" href={`/orders/${o.id}`}>
                        <span className="widget-label"><span className="td-link">{o.id}</span> · {planTitle(o.plan)} · {o.region}</span>
                        <span className="widget-meta"><span className={`chip ${statusClass(o.status)}`}>{statusLabel(o.status)}</span></span>
                      </Link>
                    ))}
                  </div>
                </div>
                <div className="panel">
                  <div className="panel-header"><span className="panel-title">Expiring soon</span></div>
                  <div className="widget-list scroll">
                    {expiringSoon.length === 0 ? (
                      <div className="empty" style={{ padding: '32px 20px' }}><div className="empty-desc">No orders expiring in the next 7 days.</div></div>
                    ) : expiringSoon.map(o => {
                      const x = expiryInfo(o.expiresAt, nowMs);
                      const hold = payHold(o.payments);
                      const tone = expiryTone(x, hold) || 'success';
                      return (
                        <Link key={o.id} className="widget-row" href={`/orders/${o.id}`}>
                          <span className={`widget-dot ${tone}`} />
                          <span className="widget-label">{planTitle(o.plan)} · {o.region}</span>
                          <span className="widget-meta">{expiryLabel(o.status, x, hold)}</span>
                        </Link>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* Recent activity + Buy CTA */}
              <div className="dash-2col-2-1">
                <div className="panel">
                  <div className="panel-header"><span className="panel-title">Recent activity</span></div>
                  <div className="timeline activity-scroll">
                    {events.length === 0 ? (
                      <div className="empty" style={{ padding: '48px 20px' }}><div className="empty-desc">No recent activity yet.</div></div>
                    ) : events.slice(0, 25).map((e, i) => (
                      <div className="tl-item" key={i}>
                        <span className={`tl-dot ${e.dot}`} />
                        <div className="tl-body">
                          <span className="tl-stamp">{e.stamp ?? fmtAdminStamp(e.at)}</span>
                          <span className="tl-title">{e.title}</span>
                          <span className="tl-detail">{e.detail}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
                <div className="buy-cta-panel">
                  {/* The plus badge is an active control (owner ask) — same
                      destination as the Browse-plans CTA below. */}
                  <Link href="/catalog" className="buy-cta-icon" aria-label="Browse plans">
                    <svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" /></svg>
                  </Link>
                  <div className="buy-cta-title">Need more proxies?</div>
                  <div className="buy-cta-text">Browse plans and pick the right tier for your next project.</div>
                  <Link href="/catalog" className="btn primary">Browse plans</Link>
                </div>
              </div>
            </>
          )}
        </div>
      </main>
    </>
  );
}

async function EmptyPlans({ clientDiscountPct }: { clientDiscountPct: number | null }) {
  const [plans, soldOutDurations] = await Promise.all([
    prisma.plan.findMany({
      where: { active: true, visibility: 'PUBLIC', deletedAt: null, promo: false }, // plan cards never show the promo plan
      orderBy: { durationDays: 'asc' },
    }),
    fullySoldOutDurations(),
  ]);
  // Same cards as the marketing site + catalog — one card per duration
  // (location variants collapse; Location is chosen inside checkout). Fully
  // sold-out durations keep their card; the CTA opens the Telegram dialog.
  // Price carries the client-level discount, matching catalog and checkout.
  const lite = collapseLiveByDuration(plans
    .filter(p => p.capacityState !== 'SOLD_OUT')
    .map(p => ({ durationDays: p.durationDays, price: purchaseUnitPrice(Number(p.price), clientDiscountPct) })))
    .map(p => (soldOutDurations.has(p.durationDays) ? { ...p, soldOut: true } : p));
  return <PlanShowcase plans={lite} hrefFor={d => `/checkout?duration=${d}`} />;
}
