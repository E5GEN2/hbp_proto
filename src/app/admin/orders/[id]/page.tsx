import { cancelLeavesRefundQuestion } from '@/lib/refund-rules';
import type { ReactNode } from 'react';
import { requireAdmin } from '@/lib/require-admin';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { prisma } from '@/lib/prisma';
import { AdminTopbar } from '@/components/admin/Topbar';
import { money } from '@/lib/money';
import { fmtAdminStamp } from '@/lib/date';
import { loadTierGraceHours, orderGraceHours, renewalClosed } from '@/lib/grace';
import { isPromoPlan } from '@/lib/plan-term';
import { orderTimeSignal, timeSignalChip, msToShort } from '@/lib/order-signals';
import { endOrderNowGate, DUTY_EXCEPTIONS, dutyDiedWithTerm } from '@/lib/end-order';
import { SignalChip } from '@/components/admin/SignalChip';
import { CancelOrderButton, SuspendButton, ResumeButton, ExtendButton, EndOrderNowButton, ReplaceProxyButton, RefundButton, CompleteRefundButton, CloseWithoutRefundButton, DeclineRefundRequestButton } from '@/components/admin/ActionButtons';
import { OrderDetailActions } from '@/components/admin/toolbars/OrderDetailActions';
import { AddNoteToolbar } from '@/components/admin/toolbars/AddNoteToolbar';
import { EntityNotesPanel } from '@/components/admin/EntityNotesPanel';
import { EntityActivityWidget } from '@/components/admin/EntityActivityWidget';
import { RenewalDiscountPanel } from '@/components/admin/RenewalDiscountPanel';

// Exception → header chip (short label + exc-chip tone) and the
// top-of-page exception banner copy. Mirrors the canon excLabels /
// excBannerCopy maps, keyed by the OrderException enum.
const EXC_LABEL: Record<string, { short: string; tone: string }> = {
  PAID_NOT_PROVISIONED: { short: 'Paid, not provisioned', tone: 'danger' },
  RENEWAL_NOT_EXTENDED: { short: 'Renewal paid, not extended', tone: 'violet' },
  RENEWAL_FAULTY_PROXY: { short: 'Renewal · faulty proxy', tone: 'violet' },
  REPLACEMENT_PENDING: { short: 'Replacement pending', tone: 'accent' },
  REFUND_PENDING: { short: 'Refund review', tone: '' },
};
const EXC_BANNER: Record<string, { title: string; tone: string; desc: string }> = {
  PAID_NOT_PROVISIONED: { title: 'Paid but not provisioned', tone: 'danger', desc: 'Payment cleared but the order is stuck in provisioning. Inspect the step that failed and resolve below.' },
  RENEWAL_NOT_EXTENDED: { title: 'Renewal paid but not extended', tone: 'violet', desc: 'A renewal payment confirmed but the expiry date did not advance. Extend manually to match the paid period.' },
  RENEWAL_FAULTY_PROXY: { title: 'Renewed with faulty proxy', tone: 'violet', desc: 'Renewal completed (period extended) but at least one proxy on this order is currently faulty/offline. Run Replace to swap it for a healthy proxy from the pool.' },
  REPLACEMENT_PENDING: { title: 'Replacement requested, not done', tone: '', desc: 'The assigned proxy was marked faulty but no replacement has been issued. Pick a new proxy from the pool.' },
  REFUND_PENDING: { title: 'Refund review queued', tone: '', desc: 'The order was cancelled while paid, or the client asked for a refund. Finance closes the loop: refund, decline the request (order continues), or close without refund.' },
};

// Payment statuses that warrant a header chip. Clean PAID/CONFIRMED/FREE
// are dropped from the header (the lifecycle chip is the canonical state).
const ATTENTION_PAY = new Set(['AWAITING', 'PENDING', 'FAILED', 'REFUNDED', 'MANUAL_REVIEW', 'REFUND_REQUESTED', 'REFUND_IN_PROGRESS', 'REPLACEMENT']);
const PROVIDER_AUTO = new Set(['stripe', 'coinbase', 'paypal']);

type Step = { name: string; state: 'done' | 'current' | 'pending' | 'failed' | 'cancelled' | 'ended' | 'paused'; meta: string; mode: 'auto' | 'manual' };
const STATE_CHIP: Record<Step['state'], string> = { done: 'active', current: 'new', pending: 'expired', failed: 'failed', cancelled: 'expired', ended: 'expired', paused: 'pending' };
const STATE_LABEL: Record<Step['state'], string> = { done: 'Done', current: 'Current', pending: 'Pending', failed: 'Blocked', cancelled: 'Cancelled', ended: 'Ended', paused: 'Paused' };

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();

export default async function AdminOrderDetail(props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  await requireAdmin();
  const order = await prisma.order.findUnique({
    where: { id: params.id },
    include: {
      client: true,
      plan: true,
      payments: { orderBy: { createdAt: 'desc' } },
      assignments: { include: { proxy: true }, orderBy: { assignedAt: 'asc' } },
      replacedBy: { select: { id: true, status: true } },
    },
  });
  if (!order) notFound();

  // Proxies still needed. The gate mirrors the server's paid set
  // (PAID/CONFIRMED/FREE — the old `=== 'PAID'` hid the button on
  // crypto-CONFIRMED orders); candidates load on modal open, in two groups
  // (plan-matching + explicit any-pool override), via listAssignCandidatesAction.
  const activeAssignments = order.assignments.filter(a => a.releasedAt === null).length;
  const qtyNeeded = Math.max(0, order.qty - activeAssignments);
  const isPaidSet = ['PAID', 'CONFIRMED', 'FREE'].includes(order.paymentStatus);
  // Gate purely on the RAW open-slot deficit (assignProxyManually's own metric).
  // The old `|| exception === PAID_NOT_PROVISIONED` disjunct opened a dead-end
  // Assign at qtyNeeded=0 (all slots filled but one FAULTY → PNP preserved by
  // the reconciler) — that case wants Replace, not Assign.
  const showAssign = qtyNeeded > 0 && isPaidSet;
  // The same rule the server uses on cancel (refund-rules.ts): no refund
  // question when the newest received payment is already refunded.
  // A refund case that is already open keeps the choice too — the server
  // honours "No refund" for it.
  const wasPaid = order.exception === 'REFUND_PENDING'
    || cancelLeavesRefundQuestion(order.paymentStatus === 'PAID' || order.paymentStatus === 'CONFIRMED', order.payments);

  // Live clock + per-tier grace, shared by the provisioning strip, the
  // time-horizon chip and the End-order gate below.
  const tierGrace = await loadTierGraceHours();
  const nowMs = Date.now();
  const promoOrder = isPromoPlan(order.plan); // Trial: no grace, no renewal, no Extend
  const graceEndMs = order.expiresAt ? order.expiresAt.getTime() + orderGraceHours(order.plan, order.client, tierGrace) * 3_600_000 : null;
  const inGrace = graceEndMs !== null && nowMs <= graceEndMs;
  // "End order now" (owner ask 2026-09-05, ORD-21399): the SAME pure gate the
  // server transition enforces — past due, ACTIVE / EXPIRED-in-grace /
  // SUSPENDED; an expired order whose proxies are already released has nothing
  // left to end and hides it. The grace stamp comes from the live clock (the
  // time-signal helper is silent on SUSPENDED by design, so compute it here).
  const endGate = endOrderNowGate(
    { status: order.status, expiresAt: order.expiresAt, liveAssignments: activeAssignments, renewalNotExtended: order.exception === 'RENEWAL_NOT_EXTENDED' },
    nowMs,
  );

  // Resolve assignment actor names (actorId has no FK relation).
  const actorIds = [...new Set(order.assignments.map(a => a.actorId).filter(Boolean))] as string[];
  const actors = actorIds.length ? await prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true } }) : [];
  const actorName = new Map(actors.map(u => [u.id, u.name] as const));

  // ─── Provisioning step derivation (Payment · Proxy · Activation) ────
  const payment = order.payments[0] ?? null;
  const paid = ['PAID', 'CONFIRMED', 'FREE'].includes(order.paymentStatus);
  const payAwait = ['AWAITING', 'PENDING'].includes(order.paymentStatus);
  const payFailed = order.paymentStatus === 'FAILED';
  const hasProxy = activeAssignments > 0;
  const credsSent = !!order.credentialsSentAt;
  const autoOn = order.autoProvision !== false;
  const manualMode = order.manualProvisioning === true;
  const hasOverride = order.manualFulfillmentOverride === true;
  const paymentMode: Step['mode'] = payment && PROVIDER_AUTO.has((payment.provider ?? '').toLowerCase()) ? 'auto' : 'manual';
  const fulfilMode: Step['mode'] = (autoOn && !manualMode) ? 'auto' : 'manual';
  const amountStr = money(Number(order.amount));

  const steps: Step[] = [];

  // Payment
  if (paid) {
    const meta = [payment ? fmtAdminStamp(payment.createdAt) : null, amountStr, payment?.provider, payment?.method].filter(Boolean).join(' · ') || 'Paid';
    steps.push({ name: 'Payment', state: 'done', meta, mode: paymentMode });
  } else if (hasOverride) {
    steps.push({ name: 'Payment', state: 'done', meta: `Payment state: ${cap(order.paymentStatus)} · ${amountStr} · manual fulfillment override`, mode: paymentMode });
  } else if (manualMode) {
    const payLabel = payFailed ? 'Payment failed' : payAwait ? 'Payment awaiting' : 'Payment unconfirmed';
    steps.push({ name: 'Payment', state: 'pending', meta: `${payLabel} · ${amountStr} · admin override`, mode: paymentMode });
  } else if (payFailed) {
    steps.push({ name: 'Payment', state: 'failed', meta: `Payment failed · ${amountStr}`, mode: paymentMode });
  } else if (payAwait) {
    const meta = payment?.provider ? ['Awaiting', amountStr, payment.provider].filter(Boolean).join(' · ') : `Awaiting client · ${amountStr}`;
    steps.push({ name: 'Payment', state: 'current', meta, mode: paymentMode });
  } else {
    steps.push({ name: 'Payment', state: 'pending', meta: `Awaiting · ${amountStr}`, mode: paymentMode });
  }

  // Proxy
  if (hasProxy) {
    const first = order.assignments.find(a => a.releasedAt === null);
    const label = activeAssignments > 1 ? `${activeAssignments} proxies assigned` : `Assigned ${first?.proxyId ?? ''}`;
    steps.push({ name: 'Proxy', state: 'done', meta: label, mode: fulfilMode });
  } else if (order.exception === 'PAID_NOT_PROVISIONED') {
    steps.push({ name: 'Proxy', state: 'failed', meta: 'Stuck — no proxy from pool', mode: fulfilMode });
  } else if (order.exception === 'REPLACEMENT_PENDING') {
    steps.push({ name: 'Proxy', state: 'failed', meta: 'Replacement pending', mode: fulfilMode });
  } else if (paid || manualMode) {
    steps.push({ name: 'Proxy', state: 'current', meta: (autoOn && !manualMode) ? 'Picking from pool…' : 'Manual assignment required', mode: fulfilMode });
  } else {
    steps.push({ name: 'Proxy', state: 'pending', meta: 'Awaiting payment', mode: fulfilMode });
  }

  // Activation
  const channelLabel = order.credentialsChannel === 'TELEGRAM' ? 'Telegram' : order.credentialsChannel === 'BOTH' ? 'email + Telegram' : order.credentialsChannel === 'EMAIL' ? 'email' : null;
  const credsMeta =
    order.credentialsChannel === 'MANUAL' ? 'marked delivered by admin'
    : channelLabel ? `credentials sent · ${channelLabel}` // legacy rows only — nothing writes EMAIL/TELEGRAM/BOTH today
    : 'credentials available in portal';
  if (credsSent) {
    steps.push({ name: 'Activation', state: 'done', meta: `${fmtAdminStamp(order.credentialsSentAt)} · ${credsMeta}`, mode: fulfilMode });
  } else if (hasProxy) {
    steps.push({ name: 'Activation', state: 'current', meta: (autoOn && !manualMode) ? 'Publishing credentials to portal…' : 'Manual required — hand the credentials to the client out-of-band', mode: fulfilMode });
  } else {
    steps.push({ name: 'Activation', state: 'pending', meta: 'Awaiting proxy', mode: fulfilMode });
  }

  // Cancelled orders: the pipeline is history, not a to-do. Freeze every
  // unfinished step (done steps stay as the paper trail) so nothing reads as
  // work awaiting an admin.
  const orderCancelled = order.status === 'CANCELLED';
  if (orderCancelled) {
    for (const s of steps) {
      if (s.state !== 'done') { s.state = 'cancelled'; s.meta = 'Order cancelled'; }
    }
  }
  // Expired orders: the same rule. Once the proxies went back to the pool
  // (sweep 1b at grace end, or End order now) the Proxy step read as
  // "Current · Picking from pool…" with "Next action: Auto-assign proxy" — a
  // to-do nothing will ever pick up: backfill and auto-renew walk ACTIVE
  // orders only. Freeze what is unfinished and say what actually happened.
  const orderExpired = order.status === 'EXPIRED';
  const orderSuspended = order.status === 'SUSPENDED';
  if (orderExpired) {
    // Releases that actually returned a proxy to the pool (reason ORDER_EXPIRED
    // — sweep 1b and End order now; an admin per-proxy Release or a Replace
    // quarantines instead) and of THIS term only (at or after its expiry, not
    // an earlier term the order was re-provisioned through — the page loads
    // every assignment).
    const releases = order.assignments.filter((a): a is typeof a & { releasedAt: Date } =>
      a.releasedAt !== null && order.expiresAt !== null && a.releasedAt >= order.expiresAt && a.reason === 'ORDER_EXPIRED');
    const lastRelease = releases.reduce<Date | null>((m, a) => (!m || a.releasedAt > m ? a.releasedAt : m), null);
    for (const s of steps) {
      // A Blocked row is a still-open exception (the header chip, the banner
      // and the Exceptions board all report it) — it stays visible.
      if (s.state === 'done' || s.state === 'failed') continue;
      s.state = 'ended';
      s.meta = s.name === 'Proxy' && releases.length && lastRelease
        ? `Term ended · ${releases.length} ${releases.length === 1 ? 'proxy' : 'proxies'} returned to pool · ${fmtAdminStamp(lastRelease)}`
        : 'Term ended';
    }
  }
  // Suspended: nothing services an unfinished row while the order is paused
  // (backfill and Assign walk ACTIVE/PROVISIONING only) — say so instead of
  // "Picking from pool…"; a Blocked row keeps naming its exception.
  if (orderSuspended) {
    for (const s of steps) {
      if (s.state === 'current' || s.state === 'pending') { s.state = 'paused'; s.meta = 'Paused with the order — resumes on Resume'; }
    }
  }

  // Panel-level provisioning status chip
  let provClass: string, provLabel: string;
  if (orderCancelled) { provClass = 'expired'; provLabel = 'Cancelled'; }
  // Suspended: the pipeline is paused with the order — a blocked step cannot
  // be acted on until Resume (replace / assign gate on ACTIVE), so it is not a
  // to-do either; the exception chip in the header still says what is wrong.
  else if (orderSuspended) { provClass = 'pending'; provLabel = 'Paused'; }
  else if (steps.some(s => s.state === 'failed')) { provClass = 'failed'; provLabel = 'Needs attention'; }
  else if (orderExpired) { provClass = 'expired'; provLabel = 'Expired'; }
  else if (steps.every(s => s.state === 'done')) { provClass = 'active'; provLabel = 'Completed'; }
  else if (manualMode) { provClass = 'pending'; provLabel = 'Manual required'; }
  else if (!paid) { provClass = 'expired'; provLabel = 'Pending'; }
  else if (!autoOn && steps.some(s => s.state === 'current')) { provClass = 'pending'; provLabel = 'Manual required'; }
  else { provClass = 'new'; provLabel = 'In progress'; }

  // Next-action hint
  let nextTone = '', nextLabel = '—';
  const failedNonPayment = steps.some(s => s.state === 'failed' && !(manualMode && s.name === 'Payment'));
  if (orderCancelled) {
    nextLabel = 'None — order cancelled';
  } else if (orderExpired && order.exception && DUTY_EXCEPTIONS.includes(order.exception)) {
    // A provisioning duty that outlived the term. While proxies are still
    // bound only End order now clears it (the sweep leaves held orders alone —
    // a renewal can revive them); once none are held the sweep clears it at
    // grace end (step 1b′, dutyDiedWithTerm) — say when, and never suggest an
    // action that does not exist on this page.
    const dutyLabel = EXC_LABEL[order.exception]?.short ?? order.exception;
    const dutyDies = dutyDiedWithTerm({ status: order.status, exception: order.exception, liveAssignments: activeAssignments, expiresAt: order.expiresAt, graceHours: orderGraceHours(order.plan, order.client, tierGrace) }, nowMs);
    nextTone = 'failed';
    nextLabel = endGate.ok
      ? `Stale “${dutyLabel}” — term ended; End order now clears it`
      : dutyDies ? `Stale “${dutyLabel}” — term ended; the sweep clears it on its next tick`
      : inGrace ? `Stale “${dutyLabel}” — term ended; the sweep clears it at grace end (${fmtAdminStamp(new Date(graceEndMs))}) — a client Renew before then re-provisions and recomputes it`
      : `Stale “${dutyLabel}” — term ended, no provisioning duty survives; no Resolve exists here — only Extend rewrites it (by starting a new term)`;
  } else if ((orderExpired || orderSuspended) && order.exception === 'RENEWAL_NOT_EXTENDED') {
    // A confirmed renewal was never applied: Extend to the paid period is the
    // only move — the End-order gate refuses until then (same reason string),
    // and Renew / Buy again would charge the client a second time.
    nextTone = 'failed';
    nextLabel = `Extend to the paid period — ${endGate.ok ? 'a confirmed renewal was never applied' : endGate.reason}`;
  } else if (orderExpired) {
    // Mirrors the client's own choice through the codebase's one predicate
    // (grace.ts renewalClosed = clock AND live count): Renew while the grace
    // clock runs, still Renew while proxies are held past grace (the release
    // tick has not run, or auto-release is off), Buy again only once both are
    // gone; a plan that stopped offering renewals wins over all of it.
    nextTone = 'completed';
    const closed = renewalClosed(order.expiresAt, activeAssignments, order.client, tierGrace, nowMs);
    nextLabel = promoOrder
      ? (activeAssignments > 0 ? 'None — trial ended · the sweep releases its proxy on the next tick' : 'None — trial ended · a trial is not renewed; the client can buy a regular plan')
      : !order.plan.renewalAllowed
      ? (closed ? 'None — expired · renewal not offered on this plan · client can Buy again' : 'None — expired · renewal not offered on this plan')
      : inGrace ? `None — expired · client can Renew until ${fmtAdminStamp(new Date(graceEndMs))}`
      : !closed ? `None — expired · proxies held past grace · client can still Renew${endGate.ok ? ' — or End order now' : ''}`
      : 'None — expired · client can Buy again';
    // An open refund case outlives the term — the header chip, the banner and
    // the Refund / Close-without-refund buttons already say so; keep the strip
    // in step.
    if (order.exception === 'REFUND_PENDING') nextLabel += ' · refund review open (finance)';
  } else if (orderSuspended) {
    nextTone = 'attention';
    nextLabel = endGate.ok ? 'Resume — or End order now (past due)' : 'Resume once the dispute is settled';
  } else if (failedNonPayment) {
    nextTone = 'failed';
    if (order.exception === 'PAID_NOT_PROVISIONED') nextLabel = 'Assign proxy manually — pool empty';
    else if (order.exception === 'REPLACEMENT_PENDING') nextLabel = 'Replace proxy';
    else if (payFailed && !manualMode) nextLabel = 'Retry or resolve payment';
    else nextLabel = 'Resolve exception';
  } else if (steps.every(s => s.state === 'done')) {
    nextTone = 'completed'; nextLabel = 'None — completed';
  } else {
    const cur = steps.find(s => s.state !== 'done' && !(manualMode && s.name === 'Payment'));
    if (!cur) { nextTone = 'completed'; nextLabel = 'None — completed'; }
    else if (cur.name === 'Payment') { nextTone = autoOn ? '' : 'attention'; nextLabel = paymentMode === 'auto' ? 'Wait for payment' : 'Confirm payment manually (Mark paid)'; }
    else if (cur.name === 'Proxy') { nextTone = (autoOn && !manualMode) ? '' : 'attention'; nextLabel = (autoOn && !manualMode) ? 'Auto-assign proxy' : 'Assign proxy manually'; }
    else if (cur.name === 'Activation') { nextTone = (autoOn && !manualMode) ? '' : 'attention'; nextLabel = (autoOn && !manualMode) ? 'Credentials publish to portal automatically' : 'Hand credentials to the client out-of-band'; }
  }

  // ─── Header chips ───────────────────────────────────────────────────
  const statusClass = order.status.toLowerCase().replace(/_/g, '-');
  const payChipClass = order.paymentStatus.toLowerCase().replace(/_/g, '-');
  const exc = order.exception ? EXC_LABEL[order.exception] : null;
  // Time-horizon layer (status revision phase 1): live clock signal —
  // expiring window / in grace / past grace — next to the lifecycle chip, the
  // same taxonomy the Renewals board queues on. Clicking opens that view.
  const timeSignal = orderTimeSignal(order, activeAssignments, order.client, tierGrace, nowMs);
  const timeChip = timeSignalChip(timeSignal);
  const timeToneVar = timeSignal
    ? { danger: 'var(--danger)', warning: 'var(--warning)', violet: 'var(--violet)', success: 'var(--success)', muted: 'var(--muted)' }[timeSignal.tone]
    : undefined;

  // Two different fates for a charge in flight (review find): a STAMPED
  // renewal charge (renewalDiscountApplied non-null — the same test auto-renew
  // / clientRenewOrder use) still AWAITING settles later into a fresh term;
  // funds parked in MANUAL_REVIEW resurrect as a balance credit (approach A)
  // and never extend the order.
  const renewalInFlight = order.payments.some(p => p.status === 'AWAITING' && p.renewalDiscountApplied !== null) ? 'awaiting' as const
    : order.payments.some(p => p.status === 'MANUAL_REVIEW') ? 'review' as const
    : null;
  const endNow = endGate.ok
    ? [<EndOrderNowButton key="endnow" orderId={order.id} status={order.status as 'ACTIVE' | 'EXPIRED' | 'SUSPENDED'} liveProxies={activeAssignments} autoRenewOn={order.status === 'SUSPENDED' ? (order.autoRenewBeforeSuspend ?? false) : order.autoRenew} graceUntil={inGrace ? fmtAdminStamp(new Date(graceEndMs)) : null} renewalInFlight={renewalInFlight} exception={order.exception} />]
    : [];

  // ─── Header actions (canon grouping, gated to backend-supported moves) ─
  const status = order.status;
  const isCancelled = status === 'CANCELLED';
  const isExpired = status === 'EXPIRED';
  const isSuspended = status === 'SUSPENDED';
  const isActive = status === 'ACTIVE';
  const isProv = status === 'PROVISIONING';
  // hasProxy (>=1 open assignment) mirrors the server gate — partial manual
  // delivery is legitimate (bulk path always allowed it); fullyAssigned would
  // point the step text at a button that never renders (review find).

  const noteBtn = <AddNoteToolbar key="note" objectType="ORDER" objectId={order.id} label="Add note" />;
  const assignBtn = (
    <OrderDetailActions key="assign" orderId={order.id} qtyNeeded={qtyNeeded} />
  );
  const extendBtn = <ExtendButton key="ext" orderId={order.id} currentQty={order.qty} currentDuration={order.plan.durationDays} currentExpiry={order.expiresAt} status={order.status} liveProxies={activeAssignments} autoProvision={order.autoProvision !== false} />;
  // pastDue steers a past-due order to End order now inside the Suspend dialog
  // (Suspend = live disputes only; a suspended order is sweep-blind).
  const suspendBtn = <SuspendButton key="susp" orderId={order.id} pastDue={endGate.ok} />;
  const resumeBtn = <ResumeButton key="res" orderId={order.id} />;
  // pastDue (same test as Suspend): the dialog names End order now as the end
  // for a term that simply ran out; Cancel stays for the refund-question close.
  const cancelBtn = <CancelOrderButton key="cancel" orderId={order.id} wasPaid={wasPaid} assignmentCount={activeAssignments} pastDue={endGate.ok} />;

  // A cancelled paid order carries the refund-pending signal — resolve it HERE,
  // where the Exceptions/bell links land, instead of a dead-end (finding B-4).
  // Manual-refund flow: an initiated (in-progress) refund surfaces its
  // Complete button; otherwise a refundable payment gets Initiate.
  const inProgressPay = order.payments.find(p => p.status === 'REFUND_IN_PROGRESS');
  const refundablePay = order.exception === 'REFUND_PENDING'
    ? order.payments.find(p => ['CONFIRMED', 'PAID', 'REFUND_REQUESTED', 'MANUAL_REVIEW'].includes(p.status))
    : null;
  // gross, not net — matches the Payments page and initiateRefund's own
  // default: the client gets the full charge back, fees are ours to eat.
  const refundBtn = inProgressPay
    ? <CompleteRefundButton key="refund" paymentId={inProgressPay.id} amount={Number(inProgressPay.refundedAmount ?? inProgressPay.gross)} />
    : refundablePay
    ? <RefundButton key="refund" paymentId={refundablePay.id} amount={Number(refundablePay.gross)} neverCredited={refundablePay.status === 'MANUAL_REVIEW'} />
    : null;

  // The cross-cutting "no refund" exit (owner ask 2026-09-04): resolvable from
  // the same place as Refund, never while a refund is already in progress.
  const hasClientRequest = order.payments.some(p => p.status === 'REFUND_REQUESTED');
  // Parked (MANUAL_REVIEW) funds must be settled or refunded first — the server
  // refuses the waiver, so don't offer it.
  const hasParkedFunds = order.payments.some(p => p.status === 'MANUAL_REVIEW');
  const canWaive = order.exception === 'REFUND_PENDING' && !inProgressPay && !hasParkedFunds;
  const closeNoRefundBtn = canWaive
    ? <CloseWithoutRefundButton key="norefund" orderId={order.id} isTerminal={isCancelled || isExpired} hasClientRequest={hasClientRequest} />
    : null;
  // "Decline the request, keep serving" — live orders with an ACTUAL client
  // request only (a terminal order has nothing left to serve; a bare
  // refund-pending signal with no request is closed, not declined).
  const declineBtn = canWaive && hasClientRequest && !(isCancelled || isExpired)
    ? <DeclineRefundRequestButton key="decline" orderId={order.id} />
    : null;

  // The refund affordances ride the exception, not the status branch: a
  // REFUND_PENDING signal must be resolvable wherever its link lands.
  const withRefund = (base: ReactNode[]) => [...(refundBtn ? [refundBtn] : []), ...(declineBtn ? [declineBtn] : []), ...(closeNoRefundBtn ? [closeNoRefundBtn] : []), ...base];

  let actions: ReactNode[];
  if (isCancelled) actions = withRefund([noteBtn]);                            // terminal — extend/resume invalid
  else if (isExpired) actions = withRefund([...(promoOrder ? [] : [extendBtn]), ...endNow, noteBtn]);   // renew · end now (proxies still bound in grace)
  else if (isSuspended) actions = withRefund([resumeBtn, ...endNow, noteBtn, cancelBtn]); // end now = the past-due rescue (never Suspend → Cancel)
  // Assign rides the deficit, not the status branch: a partially-assigned
  // PROVISIONING order (owner report, ORD-86071) and an ACTIVE order that
  // lost a proxy both need a top-up path — showAssign gates on qtyNeeded>0.
  else if (isActive) actions = withRefund([...(showAssign ? [assignBtn] : []), ...(promoOrder ? [] : [extendBtn]), ...endNow, noteBtn, suspendBtn, cancelBtn]);  // cancel at any moment (owner ask 2026-09-04); suspend stays the reversible option; end now only once past due
  else if (isProv && hasProxy) actions = withRefund([...(showAssign ? [assignBtn] : []), noteBtn, suspendBtn, cancelBtn]);
  else if (isProv && !hasProxy) actions = withRefund([...(showAssign ? [assignBtn] : []), noteBtn, cancelBtn]);
  else actions = withRefund([...(showAssign ? [assignBtn] : []), noteBtn, cancelBtn]); // NEW / AWAITING / PENDING_RENEWAL

  const bannerCopy = order.exception ? EXC_BANNER[order.exception] : null;
  const bannerTone = bannerCopy?.tone === 'danger' ? 'danger' : bannerCopy?.tone === 'violet' ? 'violet' : '';

  return (
    <>
      <AdminTopbar crumbs={[
        { label: 'Orders', href: '/admin/orders' },
        { label: `Order ${order.id}` },
      ]} />
      <main style={{ padding: '24px 32px 32px', overflowY: 'auto' }}>
        <div className="detail-page-shell">
        {bannerCopy && (
          <div className={`exc-banner ${bannerTone}`} style={{ marginBottom: 16 }}>
            <svg className="exc-banner-icon" width="18" height="18" viewBox="0 0 16 16" fill="none">
              <path d="M8 1 1 14h14L8 1zM8 6v4M8 12v.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
            <div className="exc-banner-body">
              <div className="exc-banner-title">Operational exception · {bannerCopy.title}</div>
              <div className="exc-banner-desc">{order.excInfo ? `${order.excInfo} — ` : ''}{bannerCopy.desc}</div>
            </div>
            <div className="exc-banner-actions">
              <Link href={`/admin/orders?exc=${order.exception}`} className="btn sm">Back to exceptions</Link>
            </div>
          </div>
        )}

        {/* Standing obligation while suspended: creds are hidden from the
            client, but the proxy is still bound and the client may have copied
            the credentials. Auto-rotation isn't wired (no upstream integration)
            — the admin must rotate password + IP-rotation link by hand. */}
        {isSuspended && (
          <div className="exc-banner danger" style={{ marginBottom: 16 }}>
            <svg className="exc-banner-icon" width="18" height="18" viewBox="0 0 16 16" fill="none">
              <path d="M8 1 1 14h14L8 1zM8 6v4M8 12v.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
            <div className="exc-banner-body">
              <div className="exc-banner-title">Manual action required · rotate proxy credentials</div>
              <div className="exc-banner-desc">Credentials are hidden from the client, but the proxy is still assigned and the client may have already copied them. Rotate the password and regenerate the IP-rotation link on the upstream now — this is not automated.</div>
              {/* A suspended order is invisible to the sweep (ACTIVE/EXPIRED
                  only): once past due it would keep its proxy bound forever.
                  Point at the honest exit instead of the Suspend → Cancel
                  workaround (owner report, ORD-21399). */}
              {endGate.ok && (
                <div className="exc-banner-desc" style={{ marginTop: 6 }}>This order is also past due. To finish it, use <strong>End order now</strong> — it ends as Expired (not Cancelled) and returns the proxy to the pool with the rotation stamps. Suspend is for live disputes, not for ending an expired order.</div>
              )}
            </div>
          </div>
        )}

        {/* Header — order identity + status chips + actions */}
        <div className="detail-header">
          <div className="detail-header-left">
            <div className="detail-id">{order.id}</div>
            <div className="detail-chips">
              <span className={`chip ${statusClass}`}>{cap(order.status.replace(/_/g, ' '))}</span>
              {promoOrder && <span className="chip accent" title="Promo plan: one per account, no grace period, no renewal">Trial</span>}
              {/* One renderer for the horizon chip everywhere (phase 2) — the
                  tip wording, passed-boundary rule included, lives in
                  timeSignalChip. */}
              {timeChip && <SignalChip chip={timeChip} />}
              {ATTENTION_PAY.has(order.paymentStatus) && <span className={`chip ${payChipClass}`}>{cap(order.paymentStatus.replace(/_/g, ' '))}</span>}
              {exc && <span className={`exc-chip ${exc.tone}`}>{exc.short}</span>}
              {order.manualFulfillmentOverride && <span className="exc-chip">Manual fulfillment · payment {order.paymentStatus.toLowerCase()}</span>}
            </div>
            {(order.replacesOrderId || order.replacedBy) && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
                {order.replacesOrderId && (
                  <Link href={`/admin/orders/${order.replacesOrderId}`} className="td-link" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>↩ Replaces {order.replacesOrderId}</Link>
                )}
                {order.replacedBy && (
                  <Link href={`/admin/orders/${order.replacedBy.id}`} className="td-link" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>↪ Replaced by {order.replacedBy.id}</Link>
                )}
              </div>
            )}
          </div>
          <div className="detail-header-actions">{actions}</div>
        </div>

        <div className="grid-detail">
          <div className="grid-left">
            {/* Provisioning — 3 steps (Payment · Proxy · Activation) */}
            <div className="panel">
              <div className="panel-header">
                <span className="panel-title">Provisioning</span>
                <span className={`chip ${provClass}`}>{provLabel}</span>
              </div>
              <div className="prov-stepper">
                {steps.map((s, i) => (
                  <div key={s.name} className={`prov-step-row ${s.state}`}>
                    <span className="prov-step-num">{i + 1}</span>
                    <span className="prov-step-name">{s.name}</span>
                    <span className={`chip ${STATE_CHIP[s.state]}`}>{STATE_LABEL[s.state]}</span>
                    <span className={`prov-mode ${s.mode}`}>{cap(s.mode)}</span>
                    <span className="prov-step-meta">{s.meta || '—'}</span>
                  </div>
                ))}
              </div>
              {provClass !== 'active' && (
                <div className={`prov-next-action ${nextTone}`}>
                  <span className="prov-next-key">Next action</span>
                  <span className="prov-next-val">{nextLabel}</span>
                </div>
              )}
            </div>

            {/* Assignment history */}
            <div className="panel">
              <div className="panel-header"><span className="panel-title">Assignment history</span></div>
              <div className="table-wrap">
                <table className="dt" style={{ minWidth: 642 }}>
                  {/* ATS colgroup, detail-grid budget B=658: Proxy ID 107,
                      Carrier·Region 114 (wraps), Assigned 133, By 104,
                      actions 108 ("Replace" fits); Status auto — the chip
                      stacks over its release-meta line so long reasons stay
                      fully readable (cr-stack). Plain %; floor 642 = B−16. */}
                  <colgroup>
                    <col style={{ width: '16.2614%' }} />
                    <col style={{ width: '17.3252%' }} />
                    <col style={{ width: '20.2128%' }} />
                    <col />
                    <col style={{ width: '15.8055%' }} />
                    <col style={{ width: '16.4134%' }} />
                  </colgroup>
                  <thead><tr>
                    <th className="col-id">Proxy ID</th>
                    <th className="col-text">Carrier · Region</th>
                    <th className="col-date">Assigned</th>
                    <th className="col-status">Status</th>
                    <th className="col-actor">By</th>
                    <th className="col-action" />
                  </tr></thead>
                  <tbody>
                    {order.assignments.length === 0 ? (
                      <tr><td colSpan={6} style={{ padding: '18px 20px', textAlign: 'center', color: 'var(--muted)' }}>No proxy assigned yet.</td></tr>
                    ) : (
                      order.assignments.map(a => {
                        let stateClass = 'active', stateLabel = 'Active';
                        if (a.releasedAt) {
                          if (a.reason && /replac/i.test(a.reason)) { stateClass = 'replacement'; stateLabel = 'Replaced'; }
                          else { stateClass = 'expired'; stateLabel = 'Released'; }
                        }
                        const meta = a.releasedAt ? `${fmtAdminStamp(a.releasedAt)}${a.reasonDetail ? ` · ${a.reasonDetail}` : ''}` : '';
                        return (
                          <tr key={a.id}>
                            <td className="col-id"><span className="cell-tip" data-tip={a.proxyId}><Link href={`/admin/proxies/${a.proxyId}`} className="td-link">{a.proxyId}</Link></span></td>
                            <td className="col-text muted">{a.proxy.carrier} · {a.proxy.region}</td>
                            <td className="col-date">{fmtAdminStamp(a.assignedAt)}</td>
                            <td className="col-status cr-stack">
                              <span className={`chip ${stateClass}`}>{stateLabel}</span>
                              {meta && <div className="muted" style={{ fontSize: 11, marginTop: 2, whiteSpace: 'normal', overflowWrap: 'break-word' }}>{meta}</div>}
                            </td>
                            <td className="col-actor"><span className="badge-soft">{actorName.get(a.actorId) ?? a.actorId}</span></td>
                            <td className="col-action">
                              {!a.releasedAt && !isCancelled && !isSuspended && (order.status === 'ACTIVE' || order.status === 'PROVISIONING') && (
                                <ReplaceProxyButton proxyId={a.proxyId} orderId={order.id} />
                              )}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <EntityNotesPanel objectType="ORDER" objectId={order.id} />
          </div>

          <div className="grid-right">
            {/* Order Snapshot — frozen at purchase */}
            <div className="panel">
              <div className="panel-header"><span className="panel-title">Order Snapshot</span></div>
              <div className="kv">
                <div className="kv-row"><span className="kv-key">Client</span><span className="kv-val"><Link href={`/admin/clients/${order.client.id}`} className="client-link mono">{order.client.id}</Link> <span className="muted">· {order.client.name}</span></span></div>
                <div className="kv-row"><span className="kv-key">Plan</span><span className="kv-val"><Link href={`/admin/plans/${order.plan.id}`} className="td-link">{order.plan.name}</Link></span></div>
                <div className="kv-row"><span className="kv-key">Source</span><span className="kv-val">{order.source ?? 'Client Portal · web'}</span></div>
                <div className="kv-row"><span className="kv-key">Quantity</span><span className="kv-val">{order.qty} {order.qty > 1 ? 'proxies' : 'proxy'}</span></div>
                <div className="kv-row"><span className="kv-key">Carrier · Region</span><span className="kv-val">{order.plan.carrier} · {order.region}</span></div>
                <div className="kv-row"><span className="kv-key">Amount</span><span className="kv-val">{amountStr}</span></div>
                {order.discountPct > 0 && (
                  <div className="kv-row"><span className="kv-key">Discount</span><span className="kv-val" style={{ color: 'var(--success)' }}>−{order.discountPct}%</span></div>
                )}
                {order.discountAmount != null && Number(order.discountAmount) > 0 && (
                  <div className="kv-row"><span className="kv-key">Discount</span><span className="kv-val" style={{ color: 'var(--success)' }}>−{money(Number(order.discountAmount))}</span></div>
                )}
              </div>
            </div>

            {/* Lifecycle */}
            <div className="panel">
              <div className="panel-header"><span className="panel-title">Lifecycle</span></div>
              <div className="kv">
                <div className="kv-row"><span className="kv-key">Created</span><span className="kv-val">{fmtAdminStamp(order.createdAt)}</span></div>
                <div className="kv-row"><span className="kv-key">Activated</span><span className="kv-val">{order.activatedAt ? fmtAdminStamp(order.activatedAt) : '—'}</span></div>
                <div className="kv-row"><span className="kv-key">Expires</span><span className="kv-val">{order.expiresAt ? fmtAdminStamp(order.expiresAt) : '—'}</span></div>
                {/* Clock row (phase 1): the deadline the time-horizon chip is
                    counting to — time left before expiry, or the grace window
                    boundary once expired. Same live math as the header chip. */}
                {timeSignal && timeSignal.until && (timeSignal.kind === 'expiring24' || timeSignal.kind === 'expiring3d' || timeSignal.kind === 'expiring7d') && (
                  <div className="kv-row"><span className="kv-key">Time left</span><span className="kv-val" style={{ color: timeToneVar }}>{msToShort(timeSignal.until.getTime() - nowMs)}</span></div>
                )}
                {timeSignal && timeSignal.until && timeSignal.kind === 'grace' && (
                  <div className="kv-row"><span className="kv-key">Grace until</span><span className="kv-val" style={{ color: timeToneVar }}>{fmtAdminStamp(timeSignal.until)} · {msToShort(timeSignal.until.getTime() - nowMs)} left</span></div>
                )}
                {timeSignal && timeSignal.until && (timeSignal.kind === 'renewalClosed' || timeSignal.kind === 'pastGraceHeld') && (
                  <div className="kv-row"><span className="kv-key">Grace ended</span><span className="kv-val">{fmtAdminStamp(timeSignal.until)}</span></div>
                )}
                {!order.expiresAt && order.customExpiresAt && order.status !== 'CANCELLED' && (
                  <div className="kv-row"><span className="kv-key">Custom expiry</span><span className="kv-val">{fmtAdminStamp(order.customExpiresAt)} <span className="muted">· applies at activation</span></span></div>
                )}
                {promoOrder
                  ? <div className="kv-row"><span className="kv-key">Renewal</span><span className="kv-val muted">Not renewed · released at term end</span></div>
                  : <div className="kv-row"><span className="kv-key">Auto-renew</span><span className="kv-val"><span className={`chip ${order.autoRenew ? 'active' : 'expired'}`}>{order.autoRenew ? 'ON' : 'OFF'}</span></span></div>}
              </div>
            </div>

            {/* A trial is never renewed, so a renewal discount has nothing to apply to. */}
            {!promoOrder && <RenewalDiscountPanel
              orderId={order.id}
              active={order.status !== 'CANCELLED'}
              planRenewalPct={order.plan.renewalDiscountPct}
              clientDiscountPct={order.client.clientDiscountPct}
              current={order.renewalDiscountValue != null
                ? { value: Number(order.renewalDiscountValue), isPercent: order.renewalDiscountIsPercent ?? true, cyclesLeft: order.renewalDiscountCyclesLeft }
                : null}
            />}

            <EntityActivityWidget
              objectType="ORDER"
              objectId={order.id}
              bridges={[
                ...order.payments.map(p => ({ type: 'PAYMENT' as const, id: p.id })),
                ...order.assignments.map(a => ({ type: 'PROXY' as const, id: a.proxyId })),
              ]}
            />
          </div>
        </div>
        </div>
      </main>
    </>
  );
}
