'use client';
import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/Toast';
import { ConfirmAction } from '@/components/ui/ConfirmAction';
import { setProviderEnabledAction } from '@/lib/ui-actions/settings-actions';
import { SettingsSection, SwitchRow } from './SettingsKit';

// Payments as they really work: clients pay from their balance or by crypto
// (NOWPayments). Crypto is the only method with a switch. `apiKeySet` comes
// from the server (is NOWPAYMENTS_API_KEY present) — the key itself never
// reaches the browser.
export function PaymentsForm({ cryptoEnabled, apiKeySet }: { cryptoEnabled: boolean; apiKeySet: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = useTransition();
  const [confirmOff, setConfirmOff] = useState(false);

  function flip(next: boolean, reason?: string) {
    // Rejects on failure so the confirm dialog stays open with the error.
    return new Promise<void>((resolve, reject) => start(async () => {
      try {
        await setProviderEnabledAction('crypto', next, reason);
        toast(`Crypto payments: ${next ? 'ON' : 'OFF'}`, '', next ? 'success' : 'warning');
        router.refresh();
        resolve();
      } catch (e) { reject(e); }
    }));
  }

  const accepting = cryptoEnabled && apiKeySet;

  return (
    <>
      <SettingsSection
        title="Crypto payments (NOWPayments)"
        badge={<span className="chip muted">Applies immediately</span>}
        desc="Clients pay for orders and top up their balance in crypto. The payment is confirmed automatically when the transfer arrives."
      >
        <SwitchRow
          label="Accept crypto payments"
          desc={
            !apiKeySet ? 'The NOWPayments API key is not set on the server, so crypto is unavailable whatever this switch says.'
              : cryptoEnabled ? 'Clients can pay and top up in crypto.'
              : 'Off — clients can pay only from the balance they already have.'
          }
          checked={cryptoEnabled} disabled={pending}
          state={<span className={`chip ${accepting ? 'active' : cryptoEnabled ? 'danger' : 'muted'}`}>{accepting ? 'Accepting payments' : cryptoEnabled ? 'API key missing' : 'Off'}</span>}
          onChange={next => { if (next) flip(true).catch((e: any) => toast('Not saved', e.message, 'warning')); else setConfirmOff(true); }}
        />
        <div className="setting-row">
          <div className="setting-row-text">
            <span className="setting-row-label">NOWPayments API key</span>
            <span className="setting-row-desc">Set in the server environment, not here. The coins and networks offered are a fixed list in the portal code.</span>
          </div>
          <div className="setting-row-control">
            <span className={`chip ${apiKeySet ? 'active' : 'danger'}`}>{apiKeySet ? 'Configured' : 'Not configured'}</span>
          </div>
        </div>
      </SettingsSection>

      <SettingsSection
        title="Account balance"
        desc="Clients can always pay from their balance. A balance is funded by a crypto top-up or by an adjustment you make on the client’s card."
      >
        <div className="setting-row">
          <div className="setting-row-text">
            <span className="setting-row-label">Pay from balance</span>
            <span className="setting-row-desc">Always available — there is nothing to configure.</span>
          </div>
          <div className="setting-row-control"><span className="chip active">Always on</span></div>
        </div>
      </SettingsSection>

      <SettingsSection title="Not available" desc="These methods are not connected. Nothing here is offered to clients.">
        <div className="setting-row">
          <div className="setting-row-text">
            <span className="setting-row-label">Card · Bank transfer · PayPal</span>
            <span className="setting-row-desc">No processor is connected for these methods.</span>
          </div>
          <div className="setting-row-control"><span className="chip muted">Not connected</span></div>
        </div>
      </SettingsSection>

      <ConfirmAction
        open={confirmOff} onClose={() => setConfirmOff(false)}
        title="Stop crypto payments?" entityLabel="Payments · Crypto (NOWPayments)"
        message="Crypto is the only way a client can bring in new money. This applies immediately."
        impact={[
          'Clients cannot pay a new order or a renewal in crypto',
          'Balance top-ups stop',
          'Clients can still pay from the balance they already have',
          'Crypto payments already started are still confirmed when the transfer arrives',
        ]}
        requireReason confirmLabel="Stop crypto payments" confirmTone="danger"
        onConfirm={async ({ reason }) => { await flip(false, reason); }}
      />
    </>
  );
}
