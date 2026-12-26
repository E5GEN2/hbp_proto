'use client';
import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/Toast';
import { ConfirmAction } from '@/components/ui/ConfirmAction';
import { setNotificationSwitchAction } from '@/lib/ui-actions/settings-actions';
import { OPS_ALERTS, CLIENT_EMAILS, isSecurityAlert, type NotifyGroup, type NotifyState } from '@/lib/notify-rules';
import { SettingsSection, SwitchRow } from './SettingsKit';

type Def = { label: string; desc: string; locked?: string };
type Ask = { group: NotifyGroup; kind: string; label: string };

// Switches save on click. Switching one OFF asks first: the message stops
// for every operator or every client.
export function NotificationsForm({ state, emailReady, telegramReady }: { state: NotifyState; emailReady: boolean; telegramReady: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = useTransition();
  const [ask, setAsk] = useState<Ask | null>(null);

  function flip(group: NotifyGroup, kind: string, label: string, next: boolean) {
    return new Promise<void>((resolve, reject) => start(async () => {
      try {
        await setNotificationSwitchAction(group, kind, next);
        toast(`${label}: ${next ? 'ON' : 'OFF'}`, '', 'success');
        router.refresh();
        resolve();
      } catch (e) { reject(e); }
    }));
  }
  function request(group: NotifyGroup, kind: string, label: string, next: boolean) {
    if (!next) { setAsk({ group, kind, label }); return; }
    flip(group, kind, label, next).catch((e: Error) => toast('Not saved', e.message, 'warning'));
  }

  const rows = (group: NotifyGroup, defs: Record<string, Def>, on: Record<string, boolean>) =>
    Object.entries(defs).map(([kind, d]) => d.locked ? (
      <div className="setting-row" key={kind}>
        <div className="setting-row-text">
          <span className="setting-row-label">{d.label}</span>
          <span className="setting-row-desc">{d.desc} {d.locked}</span>
        </div>
        <div className="setting-row-control"><span className="chip muted">Always on</span></div>
      </div>
    ) : (
      <SwitchRow
        key={kind} label={d.label} desc={d.desc} checked={on[kind]} disabled={pending}
        state={<span className={`chip ${on[kind] ? 'active' : 'muted'}`}>{on[kind] ? 'On' : 'Off'}</span>}
        onChange={next => request(group, kind, d.label, next)}
      />
    ));

  return (
    <>
      <SettingsSection
        title="Sent to you"
        badge={<span className="chip muted">Applies within 10 seconds</span>}
        desc={<>Telegram alerts to the admin chat. The bell in this panel and the log are not affected by these switches.{telegramReady ? '' : ' The Telegram channel is not configured, so nothing is sent now whatever the switches say.'}</>}
      >
        {rows('ops', OPS_ALERTS, state.ops)}
      </SettingsSection>

      <SettingsSection
        title="E-mails to clients"
        badge={<span className="chip muted">Applies within 10 seconds</span>}
        desc={<>A switch here applies to every client. The bell in the client portal always shows the event. Clients keep their own switches for renewal reminders and incident e-mails; a message is sent only when both are on.{emailReady ? '' : ' The e-mail channel is not configured, so nothing is sent now whatever the switches say.'}</>}
      >
        {rows('email', CLIENT_EMAILS, state.email)}
      </SettingsSection>

      <ConfirmAction
        open={!!ask} onClose={() => setAsk(null)}
        title={ask ? `Switch off "${ask.label}"?` : ''} entityLabel="Notifications"
        message={ask?.group === 'ops'
          ? `The admin chat stops getting this alert. The event still happens and is still in the log.${ask && isSecurityAlert(ask.kind) ? ' This alert watches the admin accounts: the admin chat gets one message that says who switched it off.' : ''}`
          : 'No client gets this e-mail until you switch it on again. The bell in the client portal still shows the event.'}
        confirmLabel="Switch off" confirmTone="danger"
        onConfirm={async () => { if (ask) await flip(ask.group, ask.kind, ask.label, false); }}
      />
    </>
  );
}
