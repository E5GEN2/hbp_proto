'use client';
import { useEffect, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/Toast';
import { ConfirmAction } from '@/components/ui/ConfirmAction';
import { saveGraceRulesAction, setSystemFlagAction } from '@/lib/ui-actions/settings-actions';
import {
  GRACE_LIVE_FIELDS, GRACE_FIELD_LABEL, GRACE_HOURS_MAX, SYSTEM_SWITCHES,
  validateGraceInput, graceChanges, graceShortened, fmtHours,
  type GraceLiveField, type GraceLiveValues, type SystemSwitchKey,
} from '@/lib/settings-rules';
import { SettingsSection, SwitchRow, SaveBar } from './SettingsKit';

type Switches = Record<SystemSwitchKey, boolean>;
type Draft = Record<GraceLiveField, string>;

const toDraft = (v: GraceLiveValues): Draft =>
  Object.fromEntries(GRACE_LIVE_FIELDS.map(k => [k, String(v[k])])) as Draft;

// What the operator must read before a switch is flipped. `on` / `off` are the
// two directions; a direction without an entry saves on click.
const SWITCH_CONFIRM: Record<SystemSwitchKey, { on?: { title: string; impact: string[]; label: string }; off?: { title: string; impact: string[]; label: string } }> = {
  freezeNewOrders: {
    on: {
      title: 'Freeze new orders?',
      impact: [
        'Clients cannot place a new order — checkout refuses at the last step',
        'Renewals, balance top-ups and existing orders keep working',
        'Orders you create from the admin panel are not affected',
        'Stays on until you switch it off here',
      ],
      label: 'Freeze new orders',
    },
  },
  autoReleaseAfterGrace: {
    on: {
      title: 'Release proxies when grace ends?',
      impact: [
        'Expired orders that are already past their grace period lose their proxies on the next sweep (within 5 minutes)',
        'Released proxies return to the pool; this cannot be undone. An order renewed later gets proxies from the pool, not necessarily the same ones',
      ],
      label: 'Switch on',
    },
    off: {
      title: 'Keep proxies after grace ends?',
      impact: [
        'Expired orders keep their proxies until you end each order by hand',
        'Those proxies are not available to sell while they stay assigned',
      ],
      label: 'Switch off',
    },
  },
  upstreamResetOnRelease: {
    on: {
      title: 'Change password and rotation link when a rental ends?',
      impact: [
        'A proxy that leaves an order (cancel, end, expiry, replace, release) does not return to the pool at once: it waits as Released until its password and rotation link were changed at Xgodo and the IP of its phone was changed (this cuts sessions the previous client still holds open)',
        'After the IP change the phone is offline for up to a minute; a proxy sold in that minute starts working a little later',
        'An Xgodo proxy needs a rotation link for this. Without one it waits for you',
        'One proxy normally takes under 5 minutes; a large order takes several runs (up to 25 proxies per 5-minute run). If the provider does not answer, the proxy stays out of sale, the system retries, and you get an alert',
        'A proxy that is not an Xgodo proxy always waits for you: reset it by hand and confirm on its page',
        'Needs XGODO_API_TOKEN on the server. Without it every released proxy waits',
        'Proxies that are in the pool now are NOT changed: they keep the password and link of their last client until their next rental ends. Released or faulty proxies that never had a reset get one when you use Return to pool or Mark healthy',
        'Also at every release, with this switch on or off: the allowed IPs and the label the client set on the proxy are removed',
      ],
      label: 'Switch on',
    },
    off: {
      title: 'Stop changing credentials when a rental ends?',
      impact: [
        'Released proxies return to the pool at once with the SAME password and rotation link the last client had',
        'Resets that are already waiting are still finished by the system: calls to Xgodo go on until the queue is empty, and those proxies return to the pool after their reset',
      ],
      label: 'Switch off',
    },
  },
  systemAutoProvisionOnPayment: {
    on: {
      title: 'Auto-fill orders from the pool?',
      impact: [
        'Every 5 minutes the system assigns available proxies to paid orders that hold fewer proxies than they bought — active orders and orders waiting in Provisioning',
        'A Provisioning order that becomes full is activated and its term starts',
        'Only orders placed with auto-provision are filled; orders held for manual assignment are skipped',
        'The client gets a notice in the portal',
      ],
      label: 'Switch on',
    },
  },
};

export function OrdersRenewalsForm({ grace, switches }: { grace: GraceLiveValues; switches: Switches }) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = useTransition();

  /* ── Draft section: grace + reminder ─────────────────────────────── */
  const [draft, setDraft] = useState<Draft>(toDraft(grace));
  // After a save the server sends fresh values; show them.
  // Keyed on the VALUES: the page passes a new object on every refresh, and
  // a refresh after a switch flip must not wipe a draft being typed.
  const { VIPGraceHours: gV, ProGraceHours: gP, StandardGraceHours: gS, preRenewalReminderHours: gR } = grace;
  useEffect(() => {
    setDraft(toDraft({ VIPGraceHours: gV, ProGraceHours: gP, StandardGraceHours: gS, preRenewalReminderHours: gR }));
  }, [gV, gP, gS, gR]);
  const dirty = GRACE_LIVE_FIELDS.some(k => draft[k].trim() !== String(grace[k]));
  const checked = validateGraceInput(draft);
  const [confirmGrace, setConfirmGrace] = useState(false);

  function requestSave() {
    if (!checked.ok) { toast('Check the values', checked.error, 'warning'); return; }
    if (graceShortened(grace, checked.values).length > 0) { setConfirmGrace(true); return; }
    doSave(checked.values).catch((e: any) => toast('Not saved', e.message, 'warning'));
  }
  // Rejects on failure: a confirm dialog then stays open and shows the error;
  // a direct call (no dialog) turns the rejection into a toast.
  function doSave(values: GraceLiveValues) {
    return new Promise<void>((resolve, reject) => start(async () => {
      try {
        await saveGraceRulesAction(values);
        const n = graceChanges(grace, values).length;
        toast('Saved', `${n} ${n === 1 ? 'value' : 'values'} updated`, 'success');
        router.refresh();
        resolve();
      } catch (e) { reject(e); }
    }));
  }

  // One number field. Grace fields warn at 0 (no grace at all); the reminder
  // field treats 0 as "off", which is a normal choice.
  const field = (k: GraceLiveField, label: string, hint: (n: number) => string) => {
    const text = draft[k].trim();
    const n = /^\d{1,4}$/.test(text) ? parseInt(text, 10) : NaN;
    const bad = !Number.isFinite(n) || n > GRACE_HOURS_MAX;
    const zeroGrace = k !== 'preRenewalReminderHours' && n === 0;
    return (
      <div className="form-field" key={k}>
        <div className="form-label">{label} (hours)</div>
        <input
          className="form-input" inputMode="numeric" maxLength={4} value={draft[k]} aria-label={`${label} in hours`}
          style={bad ? { borderColor: 'var(--danger)' } : undefined}
          onChange={e => setDraft({ ...draft, [k]: e.target.value.replace(/[^\d]/g, '') })}
        />
        <span className="setting-field-hint" style={bad ? { color: 'var(--danger)' } : zeroGrace ? { color: 'var(--warning)' } : undefined}>
          {bad ? `Whole hours, 0 to ${GRACE_HOURS_MAX}`
            : zeroGrace ? (switches.autoReleaseAfterGrace ? 'No grace — proxies are released the moment an order expires' : 'No grace — an expired order can no longer be renewed')
            : hint(n)}
        </span>
      </div>
    );
  };

  /* ── Instant section: switches ───────────────────────────────────── */
  const [ask, setAsk] = useState<{ key: SystemSwitchKey; next: boolean } | null>(null);

  function requestFlip(key: SystemSwitchKey, next: boolean) {
    const cfg = SWITCH_CONFIRM[key][next ? 'on' : 'off'];
    if (cfg) { setAsk({ key, next }); return; }
    doFlip(key, next).catch((e: any) => toast('Not saved', e.message, 'warning'));
  }
  function doFlip(key: SystemSwitchKey, next: boolean, reason?: string) {
    return new Promise<void>((resolve, reject) => start(async () => {
      try {
        await setSystemFlagAction(key, next, reason);
        toast(`${SYSTEM_SWITCHES[key].label}: ${next ? 'ON' : 'OFF'}`, '', next && key === 'freezeNewOrders' ? 'warning' : 'success');
        router.refresh();
        resolve();
      } catch (e) { reject(e); }
    }));
  }
  const askCfg = ask ? SWITCH_CONFIRM[ask.key][ask.next ? 'on' : 'off']! : null;
  const stateChip = (on: boolean, onWord = 'On', offWord = 'Off') =>
    <span className={`chip ${on ? 'active' : 'muted'}`}>{on ? onWord : offWord}</span>;

  const shortened = checked.ok ? graceShortened(grace, checked.values) : [];

  return (
    <>
      <SettingsSection
        title="Grace period"
        desc="How long an expired order keeps its proxies and can still be renewed. Set per client tier; a grace value on a client’s own card wins over the tier value. A change applies to all orders at once, including orders that are already expired."
      >
        <div className="form-grid cols-3 settings-fields">
          {field('VIPGraceHours', GRACE_FIELD_LABEL.VIPGraceHours, n => `${fmtHours(n)} · VIP clients`)}
          {field('ProGraceHours', GRACE_FIELD_LABEL.ProGraceHours, n => `${fmtHours(n)} · Pro clients`)}
          {field('StandardGraceHours', GRACE_FIELD_LABEL.StandardGraceHours, n => `${fmtHours(n)} · Standard clients`)}
        </div>
      </SettingsSection>

      <SettingsSection
        title="Renewal reminder"
        desc="How long before expiry a client is reminded to renew. This is the default: a value on the plan wins over it, and a value on the client’s card wins over both."
      >
        <div className="form-grid cols-3 settings-fields">
          {field('preRenewalReminderHours', 'Remind before expiry', n => n === 0 ? '0 = no reminder by default' : `${fmtHours(n)} before the order expires`)}
        </div>
        <SaveBar dirty={dirty} pending={pending} onReset={() => setDraft(toDraft(grace))} onSave={requestSave} />
      </SettingsSection>

      <SettingsSection
        title="Automation"
        badge={<span className="chip muted">Applies immediately</span>}
        desc="What the system does on its own every 5 minutes. These switches save on click."
      >
        <SwitchRow
          label={SYSTEM_SWITCHES.autoReleaseAfterGrace.label}
          desc="When an expired order’s grace period is over, its proxies return to the pool. Off = they stay assigned until you end the order by hand."
          checked={switches.autoReleaseAfterGrace} disabled={pending}
          state={stateChip(switches.autoReleaseAfterGrace)}
          onChange={next => requestFlip('autoReleaseAfterGrace', next)}
        />
        <SwitchRow
          label={SYSTEM_SWITCHES.systemAutoProvisionOnPayment.label}
          desc="A paid order that holds fewer proxies than it bought is topped up from available proxies. Off = you assign the missing proxies by hand."
          checked={switches.systemAutoProvisionOnPayment} disabled={pending}
          state={stateChip(switches.systemAutoProvisionOnPayment)}
          onChange={next => requestFlip('systemAutoProvisionOnPayment', next)}
        />
        <SwitchRow
          label={SYSTEM_SWITCHES.upstreamResetOnRelease.label}
          desc="When a proxy leaves an order, its password and rotation link are changed at Xgodo and the phone gets a new IP (this cuts open sessions) before it can be sold again. Off = it returns to the pool at once with the same credentials."
          checked={switches.upstreamResetOnRelease} disabled={pending}
          state={stateChip(switches.upstreamResetOnRelease)}
          onChange={next => requestFlip('upstreamResetOnRelease', next)}
        />
      </SettingsSection>

      <SettingsSection
        title="Emergency"
        badge={<span className="chip muted">Applies immediately</span>}
        desc="For incidents only."
      >
        <SwitchRow
          tone="danger"
          label={SYSTEM_SWITCHES.freezeNewOrders.label}
          desc="Clients cannot place new orders. Renewals, top-ups and existing orders keep working."
          checked={switches.freezeNewOrders} disabled={pending}
          state={switches.freezeNewOrders ? <span className="chip danger">Frozen</span> : <span className="chip muted">Off</span>}
          onChange={next => requestFlip('freezeNewOrders', next)}
        />
      </SettingsSection>

      <ConfirmAction
        open={confirmGrace} onClose={() => setConfirmGrace(false)}
        title="Shorten the grace period?" entityLabel="Orders & renewals · Grace period"
        message="A shorter grace period also applies to orders that are already expired."
        impact={[
          ...shortened.map(k => `${GRACE_FIELD_LABEL[k]}: ${grace[k]} h → ${checked.ok ? checked.values[k] : ''} h`),
          switches.autoReleaseAfterGrace
            ? 'Expired orders that are past the new grace period lose their proxies on the next sweep (within 5 minutes)'
            : 'Proxies stay assigned (auto-release is off), but orders past the new grace period can no longer be renewed',
          'Auto-renew orders still waiting in grace past the new limit expire on the next sweep',
          'Clients with their own grace value on the client card are not affected',
        ]}
        confirmLabel="Save shorter grace" confirmTone="danger"
        onConfirm={async () => { if (checked.ok) await doSave(checked.values); }}
      />
      <ConfirmAction
        open={!!ask} onClose={() => setAsk(null)}
        title={askCfg?.title ?? ''} entityLabel="Orders & renewals"
        message="This applies immediately."
        impact={askCfg?.impact ?? []}
        requireReason={ask?.key === 'freezeNewOrders'}
        confirmLabel={askCfg?.label ?? 'Confirm'} confirmTone={ask?.key === 'systemAutoProvisionOnPayment' ? 'primary' : 'danger'}
        onConfirm={async ({ reason }) => { if (ask) await doFlip(ask.key, ask.next, reason); }}
      />
    </>
  );
}
