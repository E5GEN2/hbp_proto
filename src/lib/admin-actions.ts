'use server';

import { guarded } from './action-guard';
import { checkProxyBulkInput, type ProxyBulkResult } from './proxy-bulk';

import { revalidatePath } from 'next/cache';
import { getServerSession } from 'next-auth';
import { authOptions, isAdminRole } from './auth';
import * as T from './transitions';
import { listAssignCandidates } from './provisioning';
import { prisma } from './prisma';
import { settleAwaitingPayment } from './settle-payment';
import { stampPaidBaseline } from './np-reconcile';
import { runUpstreamReset } from './upstream/reset';
import { checkProxy, runProxyProbes } from './proxy-health';
import { probeSummary, probeFailText } from './probe-rules';
import { hitRateLimit } from './rate-limit';
import { xgodoRef } from './upstream/reset-rules';
import * as X from './upstream/xgodo';

async function getAdminActor() {
  const session = await getServerSession(authOptions);
  if (!session) throw new Error('Unauthorized');
  if (!isAdminRole(session.user.role)) throw new Error('Forbidden');
  return { id: session.user.id, name: session.user.name ?? undefined };
}

function bust() {
  // Bust caches for every page that displays cross-cutting state
  revalidatePath('/admin', 'layout');
  revalidatePath('/dashboard');
  revalidatePath('/orders');
  revalidatePath('/proxies');
  revalidatePath('/billing');
  revalidatePath('/catalog');
}

export const markPaidAction = guarded(async function markPaidAction(paymentId: string, source: string, externalRef?: string, receivedAmount?: number) {
  const actor = await getAdminActor();
  // Approach A (owner decision 2026-08-28, resurrect double-extend fix): a
  // RESURRECTED renewal charge (a dead FAILED/CANCELLED/MANUAL_REVIEW charge on
  // a live non-NEW order) must NOT be extended by MarkPaid — the order may have
  // been renewed by another charge while this one was dead, so markPaymentPaid's
  // unconditional extend would double the term and the charge. Route it through
  // settleAwaitingPayment, which credits such a charge to the client's balance
  // instead of auto-extending. markPaymentPaid still handles AWAITING renewals
  // (a live charge the admin is confirming → extend), NEW-order charges
  // (activate), CANCELLED-order charges (its own guard) and deposits (credit).
  const pay = await prisma.payment.findUnique({ where: { id: paymentId }, select: { status: true, orderId: true } });
  // "Amount received" is a deposit-only input (MON-01). Refuse it here too, so
  // an order charge routed to the settle path below can never drop it silently.
  if (receivedAmount !== undefined && pay?.orderId) {
    throw new Error('Amount received applies to balance deposits only — an order payment is confirmed in full or refunded.');
  }
  // A trial order takes this route for a live AWAITING charge too: a trial is
  // never renewed, so any charge confirmed after its order left NEW is
  // credited to the balance (settle-payment.ts), never used to extend it.
  if (pay?.orderId) {
    const ord = await prisma.order.findUnique({ where: { id: pay.orderId }, select: { status: true, plan: { select: { promo: true } } } });
    const dead = pay.status === 'FAILED' || pay.status === 'CANCELLED' || pay.status === 'MANUAL_REVIEW';
    if (ord && ord.status !== 'NEW' && ord.status !== 'CANCELLED' && (dead || (ord.plan?.promo && pay.status === 'AWAITING'))) {
      // The admin's source and reference go into the audit line of this route
      // too (audit MON-05); the row's provider charge id is not touched.
      const clean = (v?: string) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
      const proof = `${clean(source) ? ` · source=${clean(source)}` : ''}${clean(externalRef) ? ` · ref=${clean(externalRef)}` : ''}`;
      const r = await settleAwaitingPayment(paymentId, `MarkPaid by ${actor.name ?? actor.id}${proof}`, { resurrectFailed: true });
      bust();
      return r;
    }
  }
  const r = await T.markPaymentPaid({ paymentId, actor, source, externalRef, receivedAmount });
  // Part payment accepted: remember what NOWPayments had received at this
  // moment, so the reconciler can tell when MORE arrives (np-reconcile.ts).
  if ('partial' in r && r.partial) await stampPaidBaseline(paymentId);
  bust();
  return r;
});

export const initiateRefundAction = guarded(async function initiateRefundAction(paymentId: string, amount: number, reason: string) {
  const actor = await getAdminActor();
  const r = await T.initiateRefund({ paymentId, actor, amount, reason });
  // The refund closes the payment but not its NOWPayments address — same
  // baseline, so later funds on it are noticed.
  await stampPaidBaseline(paymentId);
  bust();
  return r;
});

export const completeRefundAction = guarded(async function completeRefundAction(paymentId: string, proof: string) {
  const actor = await getAdminActor();
  const r = await T.completeRefund({ paymentId, actor, proof });
  bust();
  return r;
});

export const cancelOrderAction = guarded(async function cancelOrderAction(orderId: string, reason: string, refund: T.CancelRefundMode = 'review') {
  const actor = await getAdminActor();
  if (refund !== 'review' && refund !== 'none') throw new Error(`Invalid refund mode: ${String(refund)}`);
  const r = await T.cancelOrder({ orderId, actor, reason, refund });
  bust();
  return r;
});

export const closeWithoutRefundAction = guarded(async function closeWithoutRefundAction(orderId: string, reason: string) {
  const actor = await getAdminActor();
  const r = await T.closeWithoutRefund({ orderId, actor, reason });
  bust();
  return r;
});

export const declineRefundRequestAction = guarded(async function declineRefundRequestAction(orderId: string, reason: string) {
  const actor = await getAdminActor();
  const r = await T.declineRefundRequest({ orderId, actor, reason });
  bust();
  return r;
});

export const suspendOrderAction = guarded(async function suspendOrderAction(orderId: string, reason: string) {
  const actor = await getAdminActor();
  const r = await T.suspendOrder({ orderId, actor, reason });
  bust();
  return r;
});

export const resumeOrderAction = guarded(async function resumeOrderAction(orderId: string) {
  const actor = await getAdminActor();
  const r = await T.resumeOrder({ orderId, actor });
  bust();
  return r;
});

export const endOrderNowAction = guarded(async function endOrderNowAction(orderId: string, reason: string) {
  const actor = await getAdminActor();
  const r = await T.endOrderNow({ orderId, actor, reason });
  bust();
  return r;
});

export const extendOrderAction = guarded(async function extendOrderAction(orderId: string, additionalDays?: number, reason?: string) {
  const actor = await getAdminActor();
  const r = await T.extendOrder({ orderId, actor, additionalDays, paymentMethod: 'comp', reason: typeof reason === 'string' ? reason : undefined });
  bust();
  return r;
});

export const setOrderRenewalDiscountAction = guarded(async function setOrderRenewalDiscountAction(orderId: string, input: T.OrderRenewalDiscountInput) {
  const actor = await getAdminActor();
  const r = await T.setOrderRenewalDiscount({ orderId, input, actor });
  bust();
  return r;
});

// proxyIds === null ⇒ auto-assign from the pool (in-tx pool-first pick).
export const assignProxyAction = guarded(async function assignProxyAction(orderId: string, proxyIds: string[] | null) {
  const actor = await getAdminActor();
  const r = await T.assignProxyManually({ orderId, proxyIds, actor });
  bust();
  return r;
});

// Candidate lists for the Assign/Replace pickers — fetched on modal open so
// the admin never works from a stale prefetch.
export const listAssignCandidatesAction = guarded(async function listAssignCandidatesAction(orderId: string) {
  await getAdminActor();
  return listAssignCandidates(orderId);
});

export const markCredentialsDeliveredAction = guarded(async function markCredentialsDeliveredAction(orderId: string) {
  const actor = await getAdminActor();
  const r = await T.markCredentialsDelivered({ orderId, actor });
  bust();
  return r;
});

export const markProxyFaultyAction = guarded(async function markProxyFaultyAction(proxyId: string, reason: string, autoReplace: boolean) {
  const actor = await getAdminActor();
  const r = await T.markProxyFaulty({ proxyId, actor, reason, autoReplace });
  bust();
  return r;
});

export const releaseProxyAction = guarded(async function releaseProxyAction(proxyId: string) {
  const actor = await getAdminActor();
  const r = await T.releaseProxy({ proxyId, actor });
  bust();
  return r;
});

export const confirmManualUpstreamResetAction = guarded(async function confirmManualUpstreamResetAction(proxyId: string, kind?: string) {
  const actor = await getAdminActor();
  const r = await T.confirmManualUpstreamReset({ proxyId: String(proxyId), actor, kind: kind === 'override' ? 'override' : 'confirm' });
  bust();
  return r;
});

// Runs the provider reset of one proxy now instead of at the next sweep.
export const retryUpstreamResetAction = guarded(async function retryUpstreamResetAction(proxyId: string) {
  const actor = await getAdminActor();
  const id = String(proxyId);
  const r = await runUpstreamReset(id, { force: true });
  // Who started it, and how it ended (no secret values in the text).
  if (r.state !== 'none') {
    await prisma.log.create({ data: { actorId: actor.id, action: 'PROXY.UPSTREAM_RESET_RETRY', objectType: 'PROXY', objectId: id,
      detail: `Credential reset started by ${actor.name ?? actor.id} · ${r.state === 'done' ? 'finished' : r.state === 'waiting' ? (r.settling ? 'provider steps done; the first test request goes out 45 seconds after the IP change' : 'provider steps done; the proxy does not answer a test request yet') : r.state === 'failed' ? `failed: ${(r.message ?? '').slice(0, 200)}` : r.state === 'skipped' ? `not started: ${(r.message ?? 'not due yet').slice(0, 200)}` : 'another run was already working'}` } }).catch(() => undefined);
  }
  bust();
  if (r.state === 'failed') throw new Error(r.message || 'Reset failed');
  return { ok: true, state: r.state, settling: !!r.settling, message: r.message ?? null };
});

// ── Health check: one real request through the proxy ───────────────────────
// Shows and stores the result; never changes status or health.
export const checkProxyHealthAction = guarded(async function checkProxyHealthAction(proxyId: string) {
  const actor = await getAdminActor();
  const id = String(proxyId);
  // A proxy in a credential reset is tested by the reset itself (its
  // password is changing; the banner on its page has "Test now").
  const open = await prisma.proxy.findUnique({ where: { id }, select: { upstreamResetPending: true, _count: { select: { whitelist: true } } } });
  if (!open) throw new Error('Proxy not found');
  if (open._count.whitelist > 0) throw new Error('The client turned the IP whitelist on for this proxy. Xgodo refuses every address that is not on the list, so the portal cannot send a test request through it.');
  if (open.upstreamResetPending) throw new Error('A credential reset is open for this proxy. The reset runs its own test before the proxy returns to the pool.');
  if (hitRateLimit(`probe:admin:${id}`, 1, 5_000)) throw new Error('This proxy was checked a moment ago. Try again in a few seconds.');
  const c = await checkProxy(id);
  if (!c) throw new Error('Proxy not found');
  // What Xgodo last heard from the phone — extra information only; it does
  // not prove the proxy works and its failure must not fail the check.
  let phone: string | null = null;
  const row = await prisma.proxy.findUnique({ where: { id }, select: { username: true, rotationUrl: true, upstreamDeviceId: true } });
  if (row && xgodoRef(row) && X.xgodoConfigured()) {
    try {
      const dev = row.upstreamDeviceId ?? (await X.listConnections()).find(x => x.connectionId === row.username)?.deviceId ?? null;
      const d = dev ? await X.deviceStatus(dev) : null;
      phone = !dev ? 'Xgodo: the connection is not on a phone' : !d ? 'Xgodo: phone not found' : `Xgodo: phone ${d.name ? `"${d.name}" ` : ''}${d.online && d.agentConnected ? 'online' : 'offline'}`;
    } catch { phone = 'Xgodo: phone status not available'; }
  }
  const r = c.result;
  await prisma.log.create({ data: { actorId: actor.id, action: 'PROXY.HEALTH_CHECK', objectType: 'PROXY', objectId: id,
    detail: `Health check by ${actor.name ?? actor.id}: ${probeSummary(r)}${phone ? ` · ${phone}` : ''}` } }).catch(() => undefined);
  revalidatePath('/admin', 'layout');
  return { ok: r.ok, ms: r.ms, ip: r.ok ? r.ip : null, reason: r.ok ? null : probeFailText(r.fail), phone, stored: c.stored };
});

export const runHealthCheckAllAction = guarded(async function runHealthCheckAllAction() {
  const actor = await getAdminActor();
  const wait = hitRateLimit('probe:admin:all', 1, 60_000);
  if (wait) throw new Error(`A health check of all proxies ran a moment ago. Try again in ${wait} s.`);
  const r = await runProxyProbes('manual', { limit: 300, budgetMs: 40_000, concurrency: 8 });
  await prisma.log.create({ data: { actorId: actor.id, action: 'CRON.HEALTH_CHECK', objectType: 'SYSTEM', objectId: null,
    detail: `Health check of ${r.checked} ${r.checked === 1 ? 'proxy' : 'proxies'} by ${actor.name ?? actor.id}: ${r.ok} answer · ${r.failed.length} no answer${r.failed.length ? ` (${r.failed.slice(0, 20).join(', ')}${r.failed.length > 20 ? '…' : ''})` : ''}${r.left ? ` · ${r.left} not checked (out of time, over the limit of one run, or changed during the check)` : ''}` } }).catch(() => undefined);
  revalidatePath('/admin', 'layout');
  return r;
});

export const returnProxyToPoolAction = guarded(async function returnProxyToPoolAction(proxyId: string) {
  const actor = await getAdminActor();
  const r = await T.returnProxyToPool({ proxyId, actor });
  bust();
  return r;
});

export const replaceProxyAction = guarded(async function replaceProxyAction(
  orderId: string, proxyId: string, opts?: { newProxyId?: string; reason?: string },
) {
  const actor = await getAdminActor();
  const r = await T.replaceProxy({ orderId, proxyId, actor, newProxyId: opts?.newProxyId, reason: opts?.reason });
  bust();
  return r;
});

export const markProxyHealthyAction = guarded(async function markProxyHealthyAction(proxyId: string) {
  const actor = await getAdminActor();
  const r = await T.markProxyHealthy({ proxyId, actor });
  bust();
  return r;
});

export const setProxyMaintenanceAction = guarded(async function setProxyMaintenanceAction(proxyId: string, on: boolean) {
  const actor = await getAdminActor();
  const r = await T.setProxyMaintenance({ proxyId, on, actor });
  bust();
  return r;
});

export const togglePlanActiveAction = guarded(async function togglePlanActiveAction(planId: string, active: boolean, reason?: string) {
  const actor = await getAdminActor();
  const r = await T.togglePlanActive({ planId, actor, active, reason });
  bust();
  return r;
});

export const createPlanAction = guarded(async function createPlanAction(input: T.PlanInput) {
  const actor = await getAdminActor();
  const r = await T.createPlan({ input, actor });
  bust();
  return r;
});

export const updatePlanAction = guarded(async function updatePlanAction(planId: string, input: Partial<T.PlanInput>) {
  const actor = await getAdminActor();
  const r = await T.updatePlan({ planId, input, actor });
  bust();
  return r;
});

export const deletePlanAction = guarded(async function deletePlanAction(planId: string) {
  const actor = await getAdminActor();
  const r = await T.deletePlan({ planId, actor });
  bust();
  return r;
});

export const createOrderAction = guarded(async function createOrderAction(input: T.NewOrderInput) {
  const actor = await getAdminActor();
  const r = await T.createOrderByAdmin({ input, actor });
  bust();
  return r;
});

export const createClientAction = guarded(async function createClientAction(input: T.NewClientInput) {
  const actor = await getAdminActor();
  const r = await T.createClient({ input, actor });
  bust();
  return r;
});

export const updateClientAction = guarded(async function updateClientAction(userId: string, input: T.UpdateClientInput) {
  const actor = await getAdminActor();
  const r = await T.updateClient({ userId, input, actor });
  bust();
  return r;
});

export const setClientDiscountAction = guarded(async function setClientDiscountAction(userId: string, pct: number | null) {
  const actor = await getAdminActor();
  const r = await T.setClientDiscount({ userId, pct, actor });
  bust();
  return r;
});

export const setClientRiskAction = guarded(async function setClientRiskAction(userId: string, risk: 'NONE' | 'REVIEW' | 'FLAG', note?: string) {
  const actor = await getAdminActor();
  const r = await T.setClientRisk({ userId, risk, note, actor });
  bust();
  return r;
});

export const registerProxiesAction = guarded(async function registerProxiesAction(inputs: T.RegisterProxyInput[]) {
  const actor = await getAdminActor();
  const r = await T.registerProxies({ inputs, actor });
  bust();
  return r;
});

export const updateProxyCredentialsAction = guarded(async function updateProxyCredentialsAction(
  proxyId: string, input: { password: string; rotationUrl: string | null; loaded?: { password: string; rotationUrl: string | null } },
) {
  const actor = await getAdminActor();
  const loaded = input.loaded && typeof input.loaded.password === 'string'
    ? { password: input.loaded.password, rotationUrl: typeof input.loaded.rotationUrl === 'string' ? input.loaded.rotationUrl : null } : undefined;
  const r = await T.updateProxyCredentials({ proxyId, password: input.password, rotationUrl: input.rotationUrl, loaded, actor });
  bust();
  return r;
});

// One bulk action on the Proxies list. Each proxy goes through the same
// single-proxy transition as its page button, in its own transaction: a row
// that is refused is reported with its message and does not stop the others.
export const bulkProxyAction = guarded(async function bulkProxyAction(kindIn: string, idsIn: string[], reasonIn?: string): Promise<ProxyBulkResult> {
  const actor = await getAdminActor();
  const { kind, ids, reason } = checkProxyBulkInput(kindIn, idsIn, reasonIn);
  const run = (proxyId: string): Promise<unknown> => {
    switch (kind) {
      case 'returnToPool': return T.returnProxyToPool({ proxyId, actor });
      case 'markHealthy': return T.markProxyHealthy({ proxyId, actor });
      case 'maintenanceOn': return T.setProxyMaintenance({ proxyId, on: true, actor });
      case 'maintenanceOff': return T.setProxyMaintenance({ proxyId, on: false, actor });
      case 'release': return T.releaseProxy({ proxyId, actor });
      case 'markFaulty': return T.markProxyFaulty({ proxyId, actor, reason, autoReplace: false });
      case 'delete': return T.deleteProxy({ proxyId, reason, actor });
    }
  };
  const result: ProxyBulkResult = { ok: [], failed: [] };
  for (const id of ids) {
    try {
      const r = await run(id) as { resetQueued?: boolean } | undefined;
      result.ok.push(id);
      if (r?.resetQueued) (result.queued ??= []).push(id);
    }
    catch (e) {
      console.error(`[bulkProxy:${kind}] ${id}`, e);
      const code = (e as { code?: string })?.code;
      result.failed.push({ id, error: code === 'P2034' ? 'Another change landed at the same time — try again' : ((e as Error)?.message || 'Failed').slice(0, 300) });
    }
  }
  if (result.ok.length) bust();
  return result;
});

export const deleteProxyAction = guarded(async function deleteProxyAction(proxyId: string, reason: string) {
  const actor = await getAdminActor();
  const r = await T.deleteProxy({ proxyId, reason, actor });
  bust();
  return r;
});

export const addNoteAction = guarded(async function addNoteAction(
  objectType: 'ORDER' | 'PAYMENT' | 'PROXY' | 'CLIENT' | 'PLAN',
  objectId: string,
  body: string,
) {
  const actor = await getAdminActor();
  const r = await T.addEntityNote({ objectType, objectId, body, actor });
  bust();
  return r;
});

export const adjustBalanceAction = guarded(async function adjustBalanceAction(userId: string, delta: number, reason: string, note?: string) {
  const actor = await getAdminActor();
  const r = await T.adjustBalance({ userId, actor, delta, reason, note });
  bust();
  return r;
});

export const blockClientAction = guarded(async function blockClientAction(userId: string, reason: string, suspendActiveOrders: boolean) {
  const actor = await getAdminActor();
  const r = await T.blockClient({ userId, actor, reason, suspendActiveOrders });
  bust();
  return r;
});

export const unblockClientAction = guarded(async function unblockClientAction(userId: string) {
  const actor = await getAdminActor();
  const r = await T.unblockClient({ userId, actor });
  bust();
  return r;
});
