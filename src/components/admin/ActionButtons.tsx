'use client';
import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import * as A from '@/lib/ui-actions/admin-actions';
import { useToast } from '@/components/ui/Toast';
import { money } from '@/lib/money';
import { ConfirmAction } from '@/components/ui/ConfirmAction';
import { RELEASE_PROXY_COPY } from '@/lib/proxy-copy';
import { ReplaceProxyModal } from './modals/ReplaceProxyModal';
import { MarkPaidModal } from './modals/MarkPaidModal';
import { RefundModal, CompleteRefundModal } from './modals/RefundModal';
import { MarkFaultyModal } from './modals/MarkFaultyModal';
import { EditProxyModal, type EditProxyInitial } from './modals/EditProxyModal';
import { RiskModal } from './modals/RiskModal';
import { BlockClientModal } from './modals/BlockClientModal';
import { CancelOrderModal } from './modals/CancelOrderModal';
import { CloseWithoutRefundModal } from './modals/CloseWithoutRefundModal';
import { DeclineRefundRequestModal } from './modals/DeclineRefundRequestModal';
import { SuspendOrderModal } from './modals/SuspendOrderModal';
import { ExtendOrderModal } from './modals/ExtendOrderModal';
import { EndOrderNowModal, type EndOrderNowModalProps } from './modals/EndOrderNowModal';

function useAction<T extends (...args: any[]) => Promise<any>>(fn: T) {
  const [pending, start] = useTransition();
  const router = useRouter();
  const [err, setErr] = useState<string | null>(null);
  const call = (...args: Parameters<T>) =>
    new Promise<Awaited<ReturnType<T>>>((resolve, reject) => {
      setErr(null);
      start(async () => {
        try {
          const r = await fn(...args);
          router.refresh();
          resolve(r as any);
        } catch (e: any) {
          setErr(e?.message ?? 'Failed');
          reject(e);
        }
      });
    });
  return { call, pending, err, setErr };
}

/* ─── PAYMENT BUTTONS ──────────────────────────────────────────────── */

export function MarkPaidButton({ paymentId, label = 'Mark paid', paymentLabel, depositInvoiced }: { paymentId: string; label?: string; paymentLabel?: string; depositInvoiced?: number }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn primary" onClick={() => setOpen(true)}>{label}</button>
      <MarkPaidModal open={open} onClose={() => setOpen(false)} paymentId={paymentId} paymentLabel={paymentLabel} depositInvoiced={depositInvoiced} />
    </>
  );
}

export function RefundButton({ paymentId, amount, neverCredited = false }: { paymentId: string; amount: number; neverCredited?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn danger" onClick={() => setOpen(true)}>Refund</button>
      <RefundModal open={open} onClose={() => setOpen(false)} paymentId={paymentId} maxAmount={amount} neverCredited={neverCredited} />
    </>
  );
}

export function CompleteRefundButton({ paymentId, amount }: { paymentId: string; amount: number }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn primary" onClick={() => setOpen(true)}>Complete refund</button>
      <CompleteRefundModal open={open} onClose={() => setOpen(false)} paymentId={paymentId} amount={amount} />
    </>
  );
}

/* ─── ORDER BUTTONS ────────────────────────────────────────────────── */

export function CancelOrderButton({ orderId, wasPaid = false, assignmentCount = 0, pastDue = false }: { orderId: string; wasPaid?: boolean; assignmentCount?: number; pastDue?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn danger" onClick={() => setOpen(true)}>Cancel order</button>
      <CancelOrderModal open={open} onClose={() => setOpen(false)} orderId={orderId} wasPaid={wasPaid} assignmentCount={assignmentCount} pastDue={pastDue} />
    </>
  );
}

export function CloseWithoutRefundButton({ orderId, isTerminal, hasClientRequest }: { orderId: string; isTerminal: boolean; hasClientRequest: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn" onClick={() => setOpen(true)}>Close without refund</button>
      <CloseWithoutRefundModal open={open} onClose={() => setOpen(false)} orderId={orderId} isTerminal={isTerminal} hasClientRequest={hasClientRequest} />
    </>
  );
}

export function DeclineRefundRequestButton({ orderId }: { orderId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn" onClick={() => setOpen(true)}>Decline request</button>
      <DeclineRefundRequestModal open={open} onClose={() => setOpen(false)} orderId={orderId} />
    </>
  );
}

export function SuspendButton({ orderId, pastDue = false }: { orderId: string; pastDue?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn danger" onClick={() => setOpen(true)}>Suspend</button>
      <SuspendOrderModal open={open} onClose={() => setOpen(false)} orderId={orderId} pastDue={pastDue} />
    </>
  );
}

export function ResumeButton({ orderId }: { orderId: string }) {
  const toast = useToast();
  const { call, pending, err } = useAction(A.resumeOrderAction);
  return (
    <>
      <button className="btn" onClick={async () => { try { await call(orderId); toast('Order resumed', orderId, 'success'); } catch {} }} disabled={pending}>
        {pending ? '…' : 'Resume'}
      </button>
      {err && <span style={{ color: 'var(--danger)', fontSize: 12 }}>{err}</span>}
    </>
  );
}

// Past-due orders only — the page hides it via the shared endOrderNowGate.
export function EndOrderNowButton(props: Omit<EndOrderNowModalProps, 'open' | 'onClose'>) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn danger" onClick={() => setOpen(true)}>End order now</button>
      <EndOrderNowModal open={open} onClose={() => setOpen(false)} {...props} />
    </>
  );
}

export function ExtendButton({
  orderId, currentQty = 1, currentDuration = 30, currentExpiry, status, liveProxies, autoProvision,
}: { orderId: string; currentQty?: number; currentDuration?: number; currentExpiry?: Date | null; status: string; liveProxies: number; autoProvision: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn" onClick={() => setOpen(true)}>Extend</button>
      <ExtendOrderModal
        open={open} onClose={() => setOpen(false)}
        orderId={orderId}
        currentQty={currentQty}
        currentDuration={currentDuration}
        currentExpiry={currentExpiry ?? null}
        status={status}
        liveProxies={liveProxies}
        autoProvision={autoProvision}
      />
    </>
  );
}

/* ─── PROXY BUTTONS ────────────────────────────────────────────────── */

export function EditProxyButton({ proxyId, initial }: { proxyId: string; initial: EditProxyInitial }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn" onClick={() => setOpen(true)}>Edit</button>
      <EditProxyModal open={open} onClose={() => setOpen(false)} proxyId={proxyId} initial={initial} />
    </>
  );
}

export function DeleteProxyButton({ proxyId }: { proxyId: string }) {
  const [open, setOpen] = useState(false);
  const router = useRouter();
  const toast = useToast();
  return (
    <>
      <button className="btn danger" onClick={() => setOpen(true)}>Delete</button>
      <ConfirmAction
        open={open} onClose={() => setOpen(false)}
        title="Delete proxy"
        entityLabel={`Proxy · ${proxyId}`}
        message="Permanently removes this proxy from the system. This cannot be undone."
        impact={[
          'Proxy row is deleted — its ID disappears from the proxies list',
          'Past assignment history for this proxy is removed from order records',
          'Whitelist entries and admin notes are removed',
          'Audit log entries are kept',
        ]}
        requireReason
        confirmLabel="Delete proxy"
        confirmTone="danger"
        onConfirm={async ({ reason }) => {
          await A.deleteProxyAction(proxyId, reason!);
          toast('Proxy deleted', proxyId, 'warning');
          router.replace('/admin/proxies');
          router.refresh();
        }}
      />
    </>
  );
}

export function MarkFaultyButton({ proxyId }: { proxyId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn danger" onClick={() => setOpen(true)}>Mark faulty</button>
      <MarkFaultyModal open={open} onClose={() => setOpen(false)} proxyId={proxyId} />
    </>
  );
}

export function ReturnToPoolButton({ proxyId }: { proxyId: string }) {
  const [open, setOpen] = useState(false);
  const router = useRouter();
  const toast = useToast();
  return (
    <>
      <button className="btn primary" onClick={() => setOpen(true)}>Return to pool</button>
      <ConfirmAction
        open={open} onClose={() => setOpen(false)}
        title="Return proxy to pool"
        entityLabel={`Proxy · ${proxyId}`}
        message="The proxy becomes AVAILABLE for new assignments."
        impact={[
          'Proxy status → AVAILABLE',
          'If a client used it since its last credential reset and the automatic reset is on, the password and rotation link are changed at the provider first; the proxy returns to the pool after that',
        ]}
        confirmLabel="Return to pool"
        onConfirm={async () => {
          const r = await A.returnProxyToPoolAction(proxyId);
          if (r.resetQueued) toast('Queued for the credential reset', 'It returns to the pool after the reset', 'info');
          else toast('Proxy returned to pool', proxyId, 'success');
          router.refresh();
        }}
      />
    </>
  );
}

// A released proxy whose password and rotation link are not changed yet at
// the provider. Retry = run the provider reset now. Confirm = the admin did
// it by hand and saved the new values on the proxy.
export function UpstreamResetButtons({ proxyId, canRetry, options, step, toPool, answering = false }: {
  proxyId: string; canRetry: boolean;
  // The provider steps are done; the proxy waits for its first test answer.
  answering?: boolean;
  // What the admin may do by hand — see manualOptions in lib/upstream/reset-rules.
  options: { close: boolean; handover: boolean; override: boolean };
  step: number;
  toPool: boolean;
}) {
  const [open, setOpen] = useState<null | 'confirm' | 'override'>(null);
  const [pending, start] = useTransition();
  const router = useRouter();
  const toast = useToast();
  const handover = options.handover;
  return (
    <>
      {canRetry && (
        <button className="btn" disabled={pending} onClick={() => start(async () => {
          try {
            const r = await A.retryUpstreamResetAction(proxyId);
            if (r.state === 'done') toast('Credential reset finished', proxyId, 'success');
            else if (r.state === 'waiting') toast(r.settling ? 'Too early for a test' : 'The proxy does not answer yet', r.message ?? 'The system keeps testing it.', 'warning');
            else if (r.state === 'none') toast('No reset is waiting for this proxy', proxyId, 'info');
            else if (r.state === 'skipped') toast('Not started', r.message ?? 'Try again in a minute', 'info');
            else toast('A reset run is already working on this proxy', 'Try again in a few minutes', 'info');
          } catch (e) { toast('Reset failed', (e as Error).message, 'danger'); }
          router.refresh();
        })}>{pending ? (answering ? 'Testing…' : 'Resetting…') : answering ? 'Test now' : 'Retry reset now'}</button>
      )}
      {(options.close || options.handover) && <button className="btn" disabled={pending} onClick={() => setOpen('confirm')}>{handover ? 'I changed the password by hand' : 'Confirm manual reset'}</button>}
      {options.override && <button className="btn danger" disabled={pending} onClick={() => setOpen('override')}>Close without the system</button>}
      <ConfirmAction
        open={open === 'confirm'} onClose={() => setOpen(null)}
        title={handover ? 'Confirm manual password change' : 'Confirm manual credential reset'}
        entityLabel={`Proxy · ${proxyId}`}
        message={handover
          ? 'Confirm only after you changed the password at Xgodo and saved the new one here with Edit.'
          : 'Confirm only after you changed the password and the rotation link at the provider, saved the new values here with Edit, and made sure no session of the previous client is still open.'}
        impact={handover ? [
          'The system does the rest on one of its next runs: new rotation link, then an IP change of the phone that cuts open sessions',
          'The proxy stays out of sale until that is done',
          'Refused while the saved password is still the old one',
        ] : [
          'The waiting reset is closed',
          toPool ? 'Proxy status → AVAILABLE: it can be sold again' : 'The proxy keeps its status; it does not enter the pool by this click',
          'Refused while the saved password is still the old one',
          'The system cannot check the rotation link or open sessions of this provider: if they still work, the next client shares them with the previous one',
        ]}
        confirmLabel={handover ? 'I changed the password — continue' : 'I changed them — confirm'}
        onConfirm={async () => {
          const r = await A.confirmManualUpstreamResetAction(proxyId, 'confirm');
          toast(r.mode === 'handover' ? 'Confirmed — the system finishes the reset' : 'Manual reset confirmed', proxyId, 'success');
          router.refresh();
        }}
      />
      <ConfirmAction
        open={open === 'override'} onClose={() => setOpen(null)}
        confirmTone="danger"
        title="Close the reset without the system"
        entityLabel={`Proxy · ${proxyId}`}
        message="Use this only when the system cannot finish (the provider does not recover, the line is retired) or you did all of it by hand at Xgodo."
        impact={[
          `The system did ${step} of 3 steps (password, rotation link, IP change that cuts open sessions); it stops here and does not do the rest`,
          'The proxy does NOT enter the pool: it stays as it is. Check at Xgodo that the password and link are new, and change the IP of the phone once (that cuts open sessions) — then use Return to pool',
          step === 0 ? 'Refused while the saved password is still the old one' : 'After this the proxy can be deleted or returned to the pool by an admin',
          'Recorded in the admin log under your name',
        ]}
        confirmLabel="Close the reset"
        onConfirm={async () => {
          await A.confirmManualUpstreamResetAction(proxyId, 'override');
          toast('Reset closed — the proxy stays out of the pool', proxyId, 'success');
          router.refresh();
        }}
      />
    </>
  );
}

export function MarkHealthyButton({ proxyId }: { proxyId: string }) {
  const [open, setOpen] = useState(false);
  const router = useRouter();
  const toast = useToast();
  return (
    <>
      <button className="btn primary" onClick={() => setOpen(true)}>Mark healthy</button>
      <ConfirmAction
        open={open} onClose={() => setOpen(false)}
        title="Mark proxy healthy"
        entityLabel={`Proxy · ${proxyId}`}
        message="Clears the faulty state after the hardware issue is fixed."
        impact={[
          'Health → HEALTHY',
          'Back to serving its order (ASSIGNED) if one is still attached, otherwise → AVAILABLE',
          'With no order, and if a client used it since its last credential reset while the automatic reset is on: the password and rotation link are changed at the provider first; it enters the pool after that',
          'Replacement-pending exception on the attached order clears',
        ]}
        confirmLabel="Mark healthy"
        onConfirm={async () => {
          const r = await A.markProxyHealthyAction(proxyId);
          if (r?.resetQueued) toast('Healthy — queued for the credential reset', 'It enters the pool after the reset', 'info');
          else toast('Proxy marked healthy', proxyId, 'success');
          router.refresh();
        }}
      />
    </>
  );
}

export function MaintenanceButton({ proxyId, inMaintenance }: { proxyId: string; inMaintenance: boolean }) {
  const [open, setOpen] = useState(false);
  const router = useRouter();
  const toast = useToast();
  return (
    <>
      <button className="btn" onClick={() => setOpen(true)}>{inMaintenance ? 'End maintenance' : 'Maintenance'}</button>
      <ConfirmAction
        open={open} onClose={() => setOpen(false)}
        title={inMaintenance ? 'End maintenance' : 'Start maintenance'}
        entityLabel={`Proxy · ${proxyId}`}
        message={inMaintenance
          ? 'The proxy resumes normal duty.'
          : 'The proxy is taken out of rotation; any current assignment is preserved.'}
        impact={inMaintenance
          ? ['Status → ASSIGNED if an order is still attached, otherwise AVAILABLE']
          : ['Status → MAINTENANCE', 'Open assignment (if any) stays attached', 'Not eligible for new assignments while in maintenance']}
        confirmLabel={inMaintenance ? 'End maintenance' : 'Start maintenance'}
        onConfirm={async () => {
          await A.setProxyMaintenanceAction(proxyId, !inMaintenance);
          toast(inMaintenance ? 'Maintenance ended' : 'Maintenance started', proxyId, inMaintenance ? 'success' : 'warning');
          router.refresh();
        }}
      />
    </>
  );
}

export function ReleaseProxyButton({ proxyId }: { proxyId: string }) {
  const [open, setOpen] = useState(false);
  const router = useRouter();
  const toast = useToast();
  return (
    <>
      <button className="btn" onClick={() => setOpen(true)}>Release</button>
      <ConfirmAction
        open={open} onClose={() => setOpen(false)}
        title="Release proxy"
        entityLabel={`Proxy · ${proxyId}`}
        message={RELEASE_PROXY_COPY.single}
        impact={RELEASE_PROXY_COPY.impact}
        confirmLabel="Release"
        confirmTone="danger"
        onConfirm={async () => {
          await A.releaseProxyAction(proxyId);
          toast('Proxy released', proxyId, 'warning');
          router.refresh();
        }}
      />
    </>
  );
}

// Owner revision (admin review 2026-07-28): the yes/no confirm became a full
// modal — auto-or-specific replacement pick (pool visible, cross-pool allowed)
// plus a REQUIRED replacement reason. See ReplaceProxyModal.
export function ReplaceProxyButton({ proxyId, orderId }: { proxyId: string; orderId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn" onClick={() => setOpen(true)}>Replace</button>
      <ReplaceProxyModal open={open} onClose={() => setOpen(false)} orderId={orderId} proxyId={proxyId} />
    </>
  );
}

/* ─── PLAN BUTTONS ─────────────────────────────────────────────────── */

export function TogglePlanButton({ planId, active }: { planId: string; active: boolean }) {
  const [open, setOpen] = useState(false);
  const router = useRouter();
  const toast = useToast();
  if (active) {
    return (
      <>
        <button className="btn" onClick={() => setOpen(true)}>Disable plan</button>
        <ConfirmAction
          open={open} onClose={() => setOpen(false)}
          title="Disable plan"
          entityLabel={`Plan · ${planId}`}
          message="The plan stops accepting new orders. Existing orders + renewals continue normally."
          impact={[
            'Hidden from the client portal catalog immediately',
            'New purchases blocked',
            'Existing active orders unaffected',
            'You can re-enable from this same screen',
          ]}
          requireReason
          confirmLabel="Disable plan"
          confirmTone="danger"
          onConfirm={async ({ reason }) => {
            await A.togglePlanActiveAction(planId, false, reason);
            toast('Plan disabled', planId, 'warning');
            router.refresh();
          }}
        />
      </>
    );
  }
  return (
    <button className="btn primary" onClick={async () => {
      try {
        await A.togglePlanActiveAction(planId, true);
        toast('Plan enabled', planId, 'success');
        router.refresh();
      } catch (e: any) {
        toast('Could not enable plan', e?.message ?? 'Failed', 'danger');
      }
    }}>Enable plan</button>
  );
}

/* ─── CLIENT BUTTONS ───────────────────────────────────────────────── */

export function AdjustBalanceButton({ userId }: { userId: string }) {
  const [open, setOpen] = useState(false);
  const router = useRouter();
  const toast = useToast();
  const [delta, setDelta] = useState('50');
  const [reason, setReason] = useState('Goodwill credit');
  const [note, setNote] = useState('');
  return (
    <>
      <button className="btn" onClick={() => setOpen(true)}>Adjust balance</button>
      <ConfirmAction
        open={open} onClose={() => setOpen(false)}
        title="Adjust balance"
        entityLabel={`Client · ${userId}`}
        message={
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ fontSize: 12.5 }}>Signed amount in USD. Positive = credit, negative = debit. A ledger entry is created and the client gets notified.</div>
            <div>
              <label className="form-label">Amount (signed)</label>
              <input className="form-input mono" type="number" step="0.01" value={delta} onChange={e => setDelta(e.target.value)} placeholder="+50 or -25" />
            </div>
            <div>
              <label className="form-label">Reason</label>
              <input className="form-input" value={reason} onChange={e => setReason(e.target.value)} placeholder="goodwill / promo / dispute" />
            </div>
            <div>
              <label className="form-label">Internal note (optional)</label>
              <textarea className="form-textarea" rows={2} value={note} onChange={e => setNote(e.target.value)} />
            </div>
          </div>
        }
        confirmLabel="Apply adjustment"
        confirmTone="primary"
        onConfirm={async () => {
          const d = parseFloat(delta);
          if (isNaN(d) || d === 0) throw new Error('Amount must be a non-zero number');
          if (!reason.trim()) throw new Error('Reason required');
          const r = await A.adjustBalanceAction(userId, d, reason.trim(), note.trim() || undefined);
          toast(d >= 0 ? `Credited ${money(d)}` : `Debited ${money(Math.abs(d))}`, `New balance: ${money(r.newBalance)}`, 'success');
          router.refresh();
        }}
      />
    </>
  );
}

export function BlockUnblockButton({ userId, blocked }: { userId: string; blocked: boolean }) {
  const [open, setOpen] = useState(false);
  const router = useRouter();
  const toast = useToast();
  if (blocked) {
    return (
      <button className="btn primary" onClick={async () => {
        await A.unblockClientAction(userId);
        toast('Client unblocked', userId, 'success');
        router.refresh();
      }}>Unblock client</button>
    );
  }
  return (
    <>
      <button className="btn danger" onClick={() => setOpen(true)}>Block client</button>
      <BlockClientModal open={open} onClose={() => setOpen(false)} userId={userId} />
    </>
  );
}

export function SetRiskButton({ userId, currentRisk }: { userId: string; currentRisk: 'NONE' | 'REVIEW' | 'FLAG' }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn" onClick={() => setOpen(true)}>Set risk flag</button>
      <RiskModal open={open} onClose={() => setOpen(false)} userId={userId} currentRisk={currentRisk} />
    </>
  );
}
