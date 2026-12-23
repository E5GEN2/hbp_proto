import type { ReactNode } from 'react';
import { requireAdmin } from '@/lib/require-admin';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { prisma } from '@/lib/prisma';
import { AdminTopbar } from '@/components/admin/Topbar';
import { money } from '@/lib/money';
import { fmtAdminStamp } from '@/lib/date';
import { MarkPaidButton, RefundButton, CompleteRefundButton } from '@/components/admin/ActionButtons';
import { AddNoteToolbar } from '@/components/admin/toolbars/AddNoteToolbar';
import { EntityNotesPanel } from '@/components/admin/EntityNotesPanel';
import { EntityActivityWidget } from '@/components/admin/EntityActivityWidget';
import { PAY_CHIP, PAY_LABEL } from '@/lib/payment-display';

const CONFIRMABLE = ['AWAITING', 'PENDING', 'FAILED', 'MANUAL_REVIEW'];
// REFUND_REQUESTED = client's request awaiting execution. MANUAL_REVIEW =
// funds landed on a dead charge; the manual-refund flow is that queue's exit.
// Refunds are two-step (owner 2026-08-12): initiate → admin returns the money
// externally → complete with proof. A CREDITED deposit is not refundable (its
// money is on the balance — use Adjust balance); a deposit PARKED in
// MANUAL_REVIEW was never credited, so Refund is one of its two exits
// (audit MON-01). initiateRefund enforces the same rule.
const REFUNDABLE = ['CONFIRMED', 'PAID', 'REFUND_REQUESTED', 'MANUAL_REVIEW'];
const REFUND_COMPLETABLE = ['REFUND_IN_PROGRESS'];

export default async function PaymentDetail(props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  await requireAdmin();
  const p = await prisma.payment.findUnique({
    where: { id: params.id },
    include: { client: true, order: { include: { plan: true } }, invoice: true },
  });
  if (!p) notFound();

  // What the processor reported about funds on this charge (part payment, or
  // funds on a dead charge). Until now this figure lived only in the ops
  // Telegram alert and in the activity log — the admin deciding between Mark
  // paid and Refund needs it next to the buttons (audit MON-01).
  // The newest line that carries FIGURES is shown: when the sweep parks a
  // part-paid charge at 72 h it adds its own PAYMENT.PARTIAL line without
  // amounts, which would otherwise hide the "received X of Y" line.
  const fundsWhere = { objectType: 'PAYMENT' as const, objectId: p.id, action: 'PAYMENT.PARTIAL' };
  const fundsNote =
    await prisma.log.findFirst({ where: { ...fundsWhere, detail: { contains: 'received' } }, orderBy: { at: 'desc' }, select: { detail: true, at: true } })
    ?? await prisma.log.findFirst({ where: fundsWhere, orderBy: { at: 'desc' }, select: { detail: true, at: true } });
  // Deposit confirmed as a part payment: gross is what was received.
  const invoiced = p.invoicedAmount == null ? null : Number(p.invoicedAmount);

  const statusChip = PAY_CHIP[p.status] ?? 'expired';
  const statusLabel = PAY_LABEL[p.status] ?? p.status;
  const orderOverridden = !!p.order?.manualFulfillmentOverride;

  // Financials
  const gross = Number(p.gross);
  const fees = Number(p.fees);
  const net = Number(p.net);
  const refunded = Number(p.refundedAmount ?? 0) > 0
    ? Number(p.refundedAmount)
    : (p.status === 'REFUNDED' ? gross : 0);
  // Returned straight from manual review: the payment was never confirmed, so
  // the invoiced gross was never received — nothing was kept.
  const neverConfirmed = p.confirmedAt === null && (p.status === 'REFUND_IN_PROGRESS' || p.status === 'REFUNDED');
  const netAfterRefunds = neverConfirmed ? 0 : Math.max(0, net - refunded);
  // Mark paid on a dead charge of a LIVE order does not extend the order: the
  // settle path credits the invoiced amount to the balance (approach A).
  const liveOrderCharge = !!p.order && p.order.status !== 'NEW' && p.order.status !== 'CANCELLED';

  // Header actions — real wired actions only, canon grouping/order.
  // (Resend receipt stays an unwired Stage-1.5 stub, so it's omitted.
  //  Download invoice is REAL now — audit B-8, admin-only PDF.)
  const noteBtn = <AddNoteToolbar key="note" objectType="PAYMENT" objectId={p.id} label="Add note" />;
  // Keyed on orderId, like the server (markPaymentPaid / initiateRefund).
  const isDeposit = !p.orderId;
  const markPaidBtn = <MarkPaidButton key="paid" paymentId={p.id} paymentLabel={`${p.provider} · ${money(gross)}`} depositInvoiced={isDeposit ? gross : undefined} />;
  // A credited deposit is not refundable — hide the affordance. A deposit
  // parked in MANUAL_REVIEW keeps it: nothing was credited.
  const refundBtn = !isDeposit || p.status === 'MANUAL_REVIEW' ? <RefundButton key="refund" paymentId={p.id} amount={gross} neverCredited={p.status === 'MANUAL_REVIEW'} /> : null;
  const completeRefundBtn = <CompleteRefundButton key="complete-refund" paymentId={p.id} amount={refunded > 0 ? refunded : gross} />;
  const invoiceBtn = p.invoice
    ? <a key="invoice" className="btn" href={`/api/admin/invoices/${p.invoice.id}/pdf`}>Download invoice</a>
    : null;
  let actions: ReactNode[];
  if (REFUND_COMPLETABLE.includes(p.status)) {
    actions = [completeRefundBtn, noteBtn];
  } else {
    // Additive, not either/or: MANUAL_REVIEW sits in BOTH lists — its two
    // legitimate exits are MarkPaid (the money is good → settle) and Refund
    // (return it). The old either/or branching dropped MarkPaid for it.
    actions = [];
    if (CONFIRMABLE.includes(p.status)) actions.push(markPaidBtn);
    actions.push(noteBtn);
    if (REFUNDABLE.includes(p.status) && refundBtn) actions.push(refundBtn);
  }
  if (invoiceBtn) actions = [invoiceBtn, ...actions];

  const c = p.client;
  const tierBadge = c.tier === 'VIP' ? <span className="client-tier">VIP</span>
    : c.tier === 'PRO' ? <span className="client-tier">Pro</span>
    : <span className="muted">Standard</span>;
  const riskChip = c.risk === 'NONE' ? <span className="chip released">Clean</span>
    : c.risk === 'REVIEW' ? <span className="chip review">Under review</span>
    : <span className="chip flag">Flagged</span>;

  return (
    <>
      <AdminTopbar crumbs={[
        { label: 'Payments', href: '/admin/payments' },
        { label: p.id },
      ]} />
      <main style={{ padding: '24px 32px 32px', overflowY: 'auto' }}>
        <div className="plan-edit-page">
          <div className="detail-header">
            <div className="detail-header-left">
              <div className="detail-id">{p.id}</div>
              <div className="detail-chips">
                <span className={`chip ${statusChip}`}>{statusLabel}</span>
                {orderOverridden && (
                  <span className="exc-chip" title={`Linked order ${p.order!.id} was manually fulfilled by an admin despite this payment's state. Finance reconciliation pending.`}>
                    Linked order manually fulfilled despite {statusLabel.toLowerCase()} payment
                  </span>
                )}
              </div>
            </div>
            <div className="detail-header-actions">{actions}</div>
          </div>

          <div className="plan-edit-shell">
            <div className="grid-left">
              {/* Payment Summary — identity, processing, financials */}
              <div className="panel">
                <div className="panel-header"><span className="panel-title">Payment summary</span></div>
                {fundsNote && (p.status === 'MANUAL_REVIEW' || invoiced !== null || p.status === 'REFUND_IN_PROGRESS' || p.status === 'REFUNDED') && (
                  <div style={{ background: 'var(--warning-dim)', padding: '10px 14px', borderRadius: 'var(--radius-md)', margin: '12px 16px 4px', fontSize: 12.5, lineHeight: 1.6 }}>
                    <strong>Funds reported by the processor</strong> · {fmtAdminStamp(fundsNote.at)}
                    <div>{fundsNote.detail}</div>
                    <div className="muted" style={{ marginTop: 4 }}>
                      {invoiced !== null
                        ? `Confirmed as a part payment: ${money(gross)} credited of ${money(invoiced)} invoiced. If the rest arrives, add it with Adjust balance on the client.`
                        : isDeposit
                        ? 'Mark paid credits the balance — enter the amount received if it is less than the invoice. Refund sends the funds back; nothing was credited.'
                        : liveOrderCharge
                        ? `Mark paid credits the FULL invoiced amount (${money(gross)}) to the client balance and does not extend the order — use it only when the full amount arrived. For a part payment use Refund, or refund and add the received amount with Adjust balance.`
                        : 'Mark paid accepts the payment in full. Refund sends the funds back.'}
                    </div>
                  </div>
                )}
                <div className="kv">
                  <div className="kv-row"><span className="kv-key">Payment ID</span><span className="kv-val">{p.id}</span></div>
                  <div className="kv-row"><span className="kv-key">Type</span><span className="kv-val">{p.kind === 'TOPUP' ? 'Balance deposit' : 'Order payment'}</span></div>
                  {p.order && <div className="kv-row"><span className="kv-key">Order</span><span className="kv-val"><Link href={`/admin/orders/${p.order.id}`} className="td-link">{p.order.id}</Link></span></div>}
                  {p.order?.plan && <div className="kv-row"><span className="kv-key">Plan</span><span className="kv-val">{p.order.plan.name}</span></div>}
                  <div className="kv-row"><span className="kv-key">Date</span><span className="kv-val">{fmtAdminStamp(p.createdAt)}</span></div>
                  {orderOverridden && <div className="kv-row"><span className="kv-key">Reconciliation</span><span className="kv-val">Payment state: {statusLabel} · manual fulfillment override</span></div>}
                  <div className="kv-row"><span className="kv-key">Provider</span><span className="kv-val">{p.provider}</span></div>
                  <div className="kv-row"><span className="kv-key">Method</span><span className="kv-val">{p.method}</span></div>
                  {p.order && p.renewalDiscountApplied === null && Math.abs(p.createdAt.getTime() - p.order.createdAt.getTime()) < 300_000 && (p.order.discountPct > 0 || (p.order.discountAmount != null && Number(p.order.discountAmount) > 0)) && (
                    <div className="kv-row"><span className="kv-key">Discount</span><span className="kv-val" style={{ color: 'var(--success)' }}>{p.order.discountPct > 0 ? `−${p.order.discountPct}%` : `−${money(Number(p.order.discountAmount))}`} <span className="muted">· gross is post-discount</span></span></div>
                  )}
                  {invoiced !== null && <div className="kv-row"><span className="kv-key">Invoiced</span><span className="kv-val">{money(invoiced)} <span className="muted">· part payment accepted</span></span></div>}
                  <div className="kv-row"><span className="kv-key">{invoiced !== null ? 'Received (gross)' : neverConfirmed ? 'Invoiced (never confirmed)' : 'Gross'}</span><span className="kv-val">{money(gross)}</span></div>
                  <div className="kv-row"><span className="kv-key">Provider fees</span><span className="kv-val">−{money(fees)}</span></div>
                  {refunded > 0 && <div className="kv-row"><span className="kv-key">Refunds</span><span className="kv-val">−{money(refunded)}</span></div>}
                  <div className="kv-row"><span className="kv-key">Net</span><span className="kv-val">{money(refunded > 0 ? netAfterRefunds : net)}</span></div>
                  {p.refundReason && <div className="kv-row"><span className="kv-key">Refund reason</span><span className="kv-val">{p.refundReason}</span></div>}
                  {p.refundProof && <div className="kv-row"><span className="kv-key">Refund proof</span><span className="kv-val mono">{p.refundProof}</span></div>}
                </div>
              </div>

              <EntityNotesPanel objectType="PAYMENT" objectId={p.id} />
            </div>

            <aside className="form-aside">
              <div className="panel">
                <div className="panel-header"><span className="panel-title">Customer</span></div>
                <div className="kv">
                  <div className="kv-row"><span className="kv-key">Client ID</span><span className="kv-val"><Link href={`/admin/clients/${c.id}`} className="client-link">{c.id}</Link></span></div>
                  <div className="kv-row"><span className="kv-key">Name</span><span className="kv-val">{c.name}</span></div>
                  <div className="kv-row"><span className="kv-key">Email</span><span className="kv-val">{c.email}</span></div>
                  {c.telegram && c.telegram !== '—' && <div className="kv-row"><span className="kv-key">Telegram</span><span className="kv-val">{c.telegram}</span></div>}
                  <div className="kv-row"><span className="kv-key">Country</span><span className="kv-val">{c.country ?? '—'}</span></div>
                  <div className="kv-row"><span className="kv-key">Tier</span><span className="kv-val">{tierBadge}</span></div>
                  <div className="kv-row"><span className="kv-key">Risk</span><span className="kv-val">{riskChip}</span></div>
                </div>
              </div>

              <EntityActivityWidget objectType="PAYMENT" objectId={p.id} />
            </aside>
          </div>
        </div>
      </main>
    </>
  );
}
