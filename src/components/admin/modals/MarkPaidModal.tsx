'use client';
import { FormSelect } from '@/components/ui/FormSelect';
import { useState, useTransition, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { Modal } from '@/components/ui/Modal';
import { useToast } from '@/components/ui/Toast';
import { markPaidAction } from '@/lib/ui-actions/admin-actions';
import { parseReceivedInput, resolveDepositCredit } from '@/lib/deposit-received';
import { money } from '@/lib/money';

export function MarkPaidModal({
  open, onClose, paymentId, paymentLabel, depositInvoiced,
}: {
  open: boolean; onClose: () => void; paymentId: string; paymentLabel?: string;
  // Set for a balance deposit only: its invoiced amount in USD. Shows the
  // "Amount received" field (audit MON-01) — a part-paid deposit is credited
  // with what arrived instead of the full invoice.
  depositInvoiced?: number;
}) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = useTransition();
  const [source, setSource] = useState<'bank-transfer' | 'on-chain' | 'cash' | 'other'>('bank-transfer');
  const [ref, setRef] = useState('');
  const [received, setReceived] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const isDeposit = depositInvoiced !== undefined;

  useEffect(() => { if (!open) { setRef(''); setErr(null); setSource('bank-transfer'); setReceived(''); } }, [open]);

  // What will be credited, as the admin types — the server re-checks the same
  // bounds (resolveDepositCredit) before any money moves.
  let credit: { amount: number; partial: boolean } | null = null;
  let receivedErr: string | null = null;
  if (isDeposit) {
    const parsed = parseReceivedInput(received);
    if (parsed.error) receivedErr = parsed.error;
    else {
      try { credit = resolveDepositCredit(depositInvoiced, parsed.value); }
      catch (e) { receivedErr = e instanceof Error ? e.message : 'Invalid amount'; }
    }
  }

  function submit() {
    setErr(null);
    if (receivedErr) { setErr(receivedErr); return; }
    const receivedAmount = isDeposit && credit?.partial ? credit.amount : undefined;
    start(async () => {
      try {
        const r: any = await markPaidAction(paymentId, source, ref.trim() || undefined, receivedAmount);
        // Approach A: a resurrected renewal charge routes through the settle path,
        // whose result tells us what actually happened — report it truthfully
        // instead of unconditionally claiming "order activation triggered".
        if (r?.kind === 'deposit') {
          toast('Charge credited to balance', paymentId + ' · order NOT extended — renew it from the client’s balance', 'success');
        } else if (r?.kind === 'review') {
          toast('Funds received', paymentId + ' · queued for manual review — order NOT changed', 'success');
        } else if (r?.already) {
          toast('Already settled', paymentId + ' · settled by another process — reload to see the result', 'success');
        } else if (typeof r?.credited === 'number') {
          toast('Deposit credited', `${paymentId} · ${money(r.credited)} added to the client’s balance${r.partial ? ' (part payment)' : ''}`, 'success');
        } else {
          toast('Payment confirmed', paymentId, 'success');
        }
        onClose();
        router.refresh();
      } catch (e: any) { setErr(e?.message ?? 'Failed'); }
    });
  }

  return (
    <Modal
      open={open} onClose={onClose}
      title="Mark payment confirmed"
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={pending}>Cancel</button>
          <button className="btn primary" onClick={submit} disabled={pending}>{pending ? 'Confirming…' : 'Confirm payment'}</button>
        </>
      }
    >
      {paymentLabel && (
        <div style={{ fontSize: 11, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.06em', fontWeight: 600, marginBottom: 8 }}>
          {paymentLabel}
        </div>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div>
          <label className="form-label">Confirmation source</label>
          <FormSelect
            value={source}
            onChange={v => setSource(v as any)}
            placeholder={null}
            options={[
              { value: 'bank-transfer', label: 'Bank transfer' },
              { value: 'on-chain', label: 'On-chain (crypto)' },
              { value: 'cash', label: 'Cash' },
              { value: 'other', label: 'Other' },
            ]}
          />
        </div>
        <div>
          <label className="form-label">Reference / txn ID (optional)</label>
          <input className="form-input mono" value={ref} onChange={e => setRef(e.target.value)} placeholder="0xabc… / wire-ref / receipt-#" />
        </div>
        {isDeposit && (
          <div>
            <label className="form-label">Amount received, USD (optional)</label>
            <input
              className="form-input mono" inputMode="decimal" value={received}
              onChange={e => setReceived(e.target.value)} placeholder={money(depositInvoiced)}
            />
            <div style={{ fontSize: 11.5, color: receivedErr ? 'var(--danger)' : 'var(--muted)', marginTop: 4 }}>
              {receivedErr
                ? receivedErr
                : credit?.partial
                  ? `${money(credit.amount)} of ${money(depositInvoiced)} invoiced will be credited to the balance. The payment is recorded as ${money(credit.amount)}.`
                  : `Leave empty to credit the full invoiced amount, ${money(depositInvoiced)}. Enter a smaller amount when only part of it arrived.`}
            </div>
          </div>
        )}
      </div>
      {err && <div style={{ marginTop: 10, padding: 10, background: 'var(--danger-dim)', color: 'var(--danger)', borderRadius: 6, fontSize: 12 }}>{err}</div>}
    </Modal>
  );
}
