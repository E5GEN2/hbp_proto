'use client';
import { PROMO_HEADLINE_MAX } from '@/lib/promo';
import type { ReactNode } from 'react';
import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import * as A from '@/lib/ui-actions/admin-actions';
import type { PlanInput } from '@/lib/transitions';
import { FormSelect, type FormSelectOption } from '@/components/ui/FormSelect';
import { TogglePlanButton } from '@/components/admin/ActionButtons';

type CatalogOption = { value: string };

// Hardlocked (product ask 2026-07-07) — not catalog-driven, managed in code.
const CURRENCIES: CatalogOption[] = [{ value: 'USD' }, { value: 'RUB' }, { value: 'CNY' }];
const DEFAULT_POOL = 'Default Pool'; // seeded catalog row; create-mode default

export type PlanFormProps = {
  mode: 'create' | 'edit';
  planId?: string;
  sku?: string;
  initial: Partial<PlanInput>;
  catalog: {
    carriers: CatalogOption[]; regions: CatalogOption[]; pools: CatalogOption[];
    protocols: CatalogOption[]; rotations: CatalogOption[]; traffic: CatalogOption[];
    durations: CatalogOption[];
  };
  capacity?: { allocated: number; displayAvailable: number; state: string };
  canDelete?: boolean;
  notesSlot?: ReactNode;
  activitySlot?: ReactNode;
};

// Edit-mode fallback values. Create starts blank so every select shows the
// canon "Choose…" placeholder rather than a pre-filled default.
const DEFAULTS: PlanInput = {
  name: '', description: '', visibility: 'PUBLIC', carrier: 'Verizon', region: 'US East',
  pool: 'Verizon-East-A', durationDays: 30, price: 129, currency: 'USD', availableQuota: 50,
  protocols: 'HTTP, SOCKS5', rotation: 'Sticky', traffic: 'Unlimited', active: true,
  autoProvision: true, autoRenewDefault: true, renewalAllowed: true, preRenewalReminderHours: null,
  renewalDiscountPct: 0, lowCapacityThresholdPct: null,
  promo: false, termHours: null, promoHeadline: '',
};

// Create-mode initial: text/number/select fields empty (Choose… / placeholder),
// behaviour switches ON — matching prototype.html plan-create exactly.
const CREATE_BLANK: Record<string, unknown> = {
  name: '', description: '', visibility: '', carrier: '', region: '', pool: DEFAULT_POOL,
  durationDays: '', price: '', currency: 'USD', availableQuota: '', protocols: '', rotation: '', traffic: '',
  active: true, autoProvision: true, autoRenewDefault: true, renewalAllowed: true,
  preRenewalReminderHours: '', renewalDiscountPct: '', lowCapacityThresholdPct: null,
  promo: false, termHours: '', promoHeadline: '',
};

const CAP_LABEL: Record<string, string> = { 'sold-out': 'Sold out', low: 'Low availability', available: 'Available' };

export function PlanForm({ mode, planId, sku, initial, catalog, capacity, canDelete, notesSlot, activitySlot }: PlanFormProps) {
  const router = useRouter();
  const isCreate = mode === 'create';
  const [form, setForm] = useState<Record<string, any>>(
    isCreate ? { ...CREATE_BLANK, ...initial } : { ...DEFAULTS, ...initial },
  );
  const [pending, start] = useTransition();
  const [err, setErr] = useState<string | null>(null);

  function set(k: string, v: unknown) { setForm(f => ({ ...f, [k]: v })); }

  // Store '' while a numeric field is empty so its placeholder shows and the
  // required-check can see it as unset; coerce on submit.
  const setNum = (k: string, raw: string) => set(k, raw === '' ? '' : parseFloat(raw));

  function onSubmit() {
    setErr(null);

    if (isCreate) {
      const required: Array<[unknown, string]> = [
        [typeof form.name === 'string' ? form.name.trim() : form.name, 'Plan name'],
        [form.visibility, 'Visibility'],
        form.promo ? [form.termHours, 'Term (hours)'] : [form.durationDays, 'Duration'],
        [form.price, 'Price'],
        [form.currency, 'Currency'], [form.availableQuota, 'Available quota'],
        [form.carrier, 'Carrier'], [form.region, 'Location'], [form.pool, 'Proxy pool'],
      ];
      const missing = required.filter(([v]) => v === '' || v == null).map(([, label]) => label);
      if (missing.length) { setErr(`Please fill in the required field${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}.`); return; }
    }

    const num = (v: unknown, fallback = 0) => (v === '' || v == null ? fallback : Number(v));
    // `active` is NOT part of the edit form (parity 2026-08-22): the plan's
    // status is owned by the header Disable/Enable flow (reason + log). Writing
    // the mounted form value back would silently re-enable a plan the admin
    // just disabled and then saved. Create keeps active:true (published).
    const { active: formActive, ...rest } = form as PlanInput;
    const payload: PlanInput = {
      ...(rest as PlanInput),
      active: isCreate ? formActive : (initial.active ?? true),
      // A promo plan is sold in hours: the server stores durationDays = 0 and
      // forces renewal / auto-renew off (lib/promo.ts) whatever is sent here.
      durationDays: form.promo ? 0 : num(form.durationDays),
      promo: !!form.promo,
      termHours: form.promo ? (form.termHours === '' || form.termHours == null ? null : num(form.termHours)) : null,
      promoHeadline: form.promo ? (String(form.promoHeadline ?? '').trim() || null) : null,
      price: num(form.price),
      availableQuota: num(form.availableQuota),
      preRenewalReminderHours: form.preRenewalReminderHours === '' || form.preRenewalReminderHours == null ? null : num(form.preRenewalReminderHours),
      renewalDiscountPct: num(form.renewalDiscountPct, 0),
      lowCapacityThresholdPct:
        form.lowCapacityThresholdPct === '' || form.lowCapacityThresholdPct == null ? null : Number(form.lowCapacityThresholdPct),
    };
    start(async () => {
      try {
        if (isCreate) {
          const r = await A.createPlanAction(payload);
          if (r.ok && r.planId) router.push(`/admin/plans/${r.planId}`);
        } else if (planId) {
          await A.updatePlanAction(planId, payload);
          router.refresh();
        }
      } catch (e: any) { setErr(e.message ?? 'Failed'); }
    });
  }

  function onDelete() {
    if (!planId) return;
    if (!confirm(`Delete ${planId}? This removes it from the client catalog.`)) return;
    setErr(null);
    start(async () => {
      try { await A.deletePlanAction(planId); router.push('/admin/plans'); }
      catch (e: any) { setErr(e.message ?? 'Failed'); }
    });
  }

  const Sel = (k: string, label: string, opts: CatalogOption[], required = false, tip?: string, blank = true) => {
    // A plan can hold a value that was since removed from the catalog (values
    // are denormalized strings). A controlled <select> with no matching
    // <option> LOOKS like the first option while the state still holds the
    // stale value — show the truth as a disabled option instead.
    // `blank=false` drops the Choose… placeholder for hardlocked selects that
    // always carry a default (Currency).
    const cur = String(form[k] ?? '');
    const stale = cur !== '' && !opts.some(o => o.value === cur);
    const options: FormSelectOption[] = stale
      ? [{ value: cur, label: `${cur} (removed from catalog)`, disabled: true }, ...opts]
      : opts;
    return (
      <div className="form-field">
        <div className="form-label">{label}{required && <span className="req"> *</span>}{tip && <span className="help-tip" data-tip={tip}>i</span>}</div>
        <FormSelect value={cur} onChange={v => set(k, v)} options={options} placeholder={blank ? 'Choose…' : null} />
      </div>
    );
  };

  const Toggle = (k: 'active' | 'autoProvision' | 'autoRenewDefault' | 'renewalAllowed', label: string, tip?: string) => (
    <div className="toggle-row" key={k}>
      <label onClick={() => set(k, !form[k])}>
        <span className={`toggle-v2 ${form[k] ? 'on' : ''}`} />
        <span className="toggle-label">{label}{tip && <span className="help-tip" data-tip={tip}>i</span>}</span>
      </label>
    </div>
  );

  const AUTO_PROVISION_TIP = 'Controls fulfilment automation AFTER payment confirmation. If ON, the system may assign a proxy from the pool and publish credentials to the portal automatically. If OFF, an admin assigns the proxy, delivers credentials manually, and marks the order delivered. Does NOT control whether payment itself is automatic — payment confirmation may be manual (invoice / crypto) or automatic (Stripe webhook) regardless of this setting.';
  const AUTO_RENEW_TIP = 'Starting position of the auto-renew switch for this plan: in the client checkout and in the admin New Order dialog (paid methods). The client or admin can still change it per order. The charge comes from the client\u2019s portal balance (cards are not implemented).';
  const RENEWAL_ALLOWED_TIP = 'If OFF, the plan can still be sold but cannot be renewed. Used when retiring a plan while honoring existing orders.';

  // Canon: the same 3 switches on create AND edit. Active is not a form
  // toggle — the status lives in the edit header chip and is changed through
  // the Disable/Enable action (requires a reason, logged), never via Save.
  // A promo plan (Trial) is never renewed, so only the provisioning switch
  // is a choice; the other two are fixed off by the server (lib/promo.ts).
  const isPromo = !!form.promo;
  const toggles = isPromo
    ? [Toggle('autoProvision', 'Auto-provision on payment confirm', AUTO_PROVISION_TIP)]
    : [
        Toggle('autoRenewDefault', 'Auto-renew default', AUTO_RENEW_TIP),
        Toggle('autoProvision', 'Auto-provision on payment confirm', AUTO_PROVISION_TIP),
        Toggle('renewalAllowed', 'Renewal allowed', RENEWAL_ALLOWED_TIP),
      ];
  const PROMO_TIP = 'A promo plan (Trial) is sold in hours. Each client account can buy it once, one proxy. It is not renewed and has no grace period: when the term ends the order expires and its proxy is released. Only one promo plan can be active at a time. This choice is fixed once the plan is created.';

  const formPanel = (
    <div className="panel">
      <div className="panel-section">
        <div className="panel-title-row">
          <div className="panel-title">Identity</div>
          <span className="form-required-note"><span className="req">*</span>Required fields</span>
        </div>
        <div className="identity-grid">
          <div className="identity-col">
            <div className="form-field">
              <div className="form-label">Plan name <span className="req">*</span></div>
              <input className="form-input" value={form.name} onChange={e => set('name', e.target.value)} maxLength={80} placeholder="e.g. Verizon 1m NY" />
            </div>
            {/* Internal SKU: auto-generated on save, nothing to input (product
                ask 2026-07-07). On edit it is shown as the header chip — the
                form body is identical on both pages (parity 2026-08-22). */}
            <div className="form-field">
              <div className="form-label">Visibility <span className="req">*</span><span className="help-tip" data-tip="Public appears in client checkout. Internal is admin-only and not shown to clients.">i</span></div>
              <FormSelect
                value={String(form.visibility ?? '')}
                onChange={v => set('visibility', v)}
                options={[{ value: 'PUBLIC', label: 'Public' }, { value: 'INTERNAL', label: 'Internal' }]}
                placeholder={isCreate ? 'Choose…' : null}
              />
            </div>
          </div>
          <div className="identity-desc">
            <div className="form-label">Description<span className="help-tip" data-tip="Internal staff notes for this plan — sourcing quirks, special handling, do-not-renew flags. Never shown to clients, at checkout, or on plan cards.">i</span></div>
            <textarea className="form-textarea" value={form.description ?? ''} onChange={e => set('description', e.target.value)} />
          </div>
        </div>
      </div>

      <div className="panel-section">
        <div className="panel-title">Plan type<span className="help-tip" data-tip={PROMO_TIP}>i</span></div>
        {isCreate ? (
          <div className="toggle-row">
            <label onClick={() => set('promo', !form.promo)}>
              <span className={`toggle-v2 ${isPromo ? 'on' : ''}`} />
              <span className="toggle-label">Promo plan (Trial) — sold in hours, one per account, no renewal</span>
            </label>
          </div>
        ) : (
          <div className="help-text" style={{ margin: 0 }}>
            {isPromo
              ? <>Promo plan (Trial): one per account, one proxy, no renewal, no grace period. Clients buy it at <span className="mono">/checkout?plan={planId}</span>. The plan type cannot be changed after creation.</>
              : <>Regular plan, sold in days. The plan type cannot be changed after creation.</>}
          </div>
        )}
        {isPromo && (
          <div className="form-field" style={{ marginTop: 12 }}>
            <div className="form-label">Banner text<span className="help-tip" data-tip="The sentence shown in the trial banner on the public site, the sign-in pages and the client portal. The price is added automatically. Leave empty for the default text. Up to 80 characters.">i</span></div>
            <input className="form-input" type="text" maxLength={PROMO_HEADLINE_MAX} value={String(form.promoHeadline ?? '')} onChange={e => set('promoHeadline', e.target.value)} placeholder={`Try a 5G mobile proxy for ${Number(form.termHours) > 0 ? `${Number(form.termHours)} ${Number(form.termHours) === 1 ? 'hour' : 'hours'}` : '1 hour'}`} />
            <div className="help-text" style={{ margin: '6px 0 0' }}>
              The banner is shown while this plan is active, public and has free seats: on the site under the plan cards, on the sign-in pages and at the top of the client portal. It hides by itself when the plan is disabled or sold out. A client who used the trial does not see it in the portal.
            </div>
          </div>
        )}
      </div>

      <div className="panel-section">
        <div className="panel-title">Commercial Setup</div>
        <div className="commercial-grid">
          {isPromo ? (
            <div className="form-field">
              <div className="form-label">Term (hours) <span className="req">*</span><span className="help-tip" data-tip="How long a trial runs after it is activated: 1 to 72 whole hours. The sweep closes orders every 5 minutes, so a trial can run up to 5 minutes longer.">i</span></div>
              <input className="form-input" type="number" min={1} max={72} step={1} value={form.termHours ?? ''} onChange={e => set('termHours', e.target.value === '' ? '' : parseInt(e.target.value, 10))} placeholder="e.g. 1" />
            </div>
          ) : Sel('durationDays', 'Duration', catalog.durations, true)}
          <div className="form-field">
            <div className="form-label">Price <span className="req">*</span><span className="help-tip" data-tip="Per-plan price in the selected Currency. Each plan carries its own price — there is no flat fallback.">i</span></div>
            <input className="form-input" type="number" min={0} max={99999} step={0.01} value={form.price} onChange={e => setNum('price', e.target.value)} placeholder="e.g. 50" />
          </div>
          {/* Hardlocked trio, default USD — no blank placeholder needed; Sel's
              stale-value guard still covers a legacy plan on another currency. */}
          {Sel('currency', 'Currency', CURRENCIES, true, undefined, false)}
          {/* Capacity pair lives INSIDE Commercial Setup on BOTH pages (canon
              plan-create; parity 2026-08-22). The edit aside shows only the
              computed readouts — one place to edit, one place to read. */}
          <div className="form-field">
            <div className="form-label">Available quota <span className="req">*</span><span className="help-tip" data-tip="Total concurrent orders this plan can have live at once. The hard ceiling for sales — sales stop at the cap.">i</span></div>
            <input className="form-input" type="number" min={0} max={9999} step={1} value={form.availableQuota} onChange={e => setNum('availableQuota', e.target.value)} placeholder="e.g. 50" />
          </div>
          <div className="form-field">
            <div className="form-label">Low-capacity threshold (%)<span className="help-tip" data-tip="Per-plan override of the global default in Settings → Notifications. Leave blank to inherit the global value (85%).">i</span></div>
            <input className="form-input" type="number" min={0} max={100} step={1} value={form.lowCapacityThresholdPct ?? ''} onChange={e => set('lowCapacityThresholdPct', e.target.value === '' ? null : parseInt(e.target.value, 10))} placeholder="Inherit global" />
          </div>
          {!isPromo && <div className="form-field">
            <div className="form-label">Renewal discount<span className="help-tip" data-tip="Applied to every renewal payment for this plan. 0% = full price.">i</span></div>
            <input className="form-input" type="number" min={0} max={100} step={1} value={form.renewalDiscountPct} onChange={e => setNum('renewalDiscountPct', e.target.value)} placeholder="0%" />
          </div>}
        </div>
      </div>

      <div className="panel-section">
        <div className="panel-title">Infrastructure<span className="help-tip" data-tip="Technical settings. Snapshotted onto each order at purchase time — they don't retroactively change orders that were already sold.">i</span></div>
        <div className="infra-grid">
          {Sel('carrier', 'Carrier', catalog.carriers, true)}
          {Sel('region', 'Location', catalog.regions, true, 'Country, region, state, or city — whichever level the plan targets. Drives which Proxy pools are eligible.')}
          {Sel('pool', 'Proxy pool', catalog.pools, true, 'Named pool this plan draws from when auto-assigning. Pool format: {carrier} | {region}[ | {city}].')}
          {/* Protocols / Rotation / Traffic: dropped from create (product ask
              2026-07-07) and from edit (parity 2026-08-22) — nothing in the
              product reads them (not shown to clients, not used by
              provisioning). Stored values are preserved untouched. */}
        </div>
      </div>

      <div className="panel-section">
        <div className="panel-title">Lifecycle &amp; Automation</div>
        <div className="lifecycle-grid">
          <div className="lifecycle-col">
            {toggles}
          </div>
          {/* Reminder timing on BOTH pages (canon; parity 2026-08-22) — the
              sweep reads plan.preRenewalReminderHours. Blank on create = the
              72h default. Grace moved OFF the plan 2026-08-12 — it's a client
              attribute now (tier default + per-client override on the client
              card; global tiers under Settings → Orders & renewals). */}
          {isPromo ? (
            <div className="lifecycle-col">
              <div className="help-text" style={{ margin: 0 }}>A trial is never renewed: auto-renew, manual renewal and the renewal reminder are off for this plan. There is no grace period — the proxy is released when the term ends.</div>
            </div>
          ) : (
          <div className="lifecycle-col">
            <div className="lifecycle-fields">
              <div className="form-field">
                <div className="form-label">Pre-renewal reminder (hours)<span className="help-tip" data-tip="Hours before expiry for the renewal reminder. Blank = inherit the global default (Settings → Orders & renewals). A per-client override on the client card wins over both. 0 = reminders off for this plan.">i</span></div>
                <input className="form-input" type="number" min={0} max={720} step={1} value={form.preRenewalReminderHours ?? ''} onChange={e => setNum('preRenewalReminderHours', e.target.value)} placeholder="Inherit global" />
              </div>
            </div>
          </div>
          )}
        </div>
      </div>
    </div>
  );

  const capState = capacity?.state ?? 'available';
  const isActive = initial.active ?? true;

  // ── Create: single-column page-shell + compact status header (canon). The
  //    "New plan" title is kept per product ask, rendered in the sans
  //    `.plan-create-title` (not the mono `.detail-id` used by entity pages).
  if (isCreate) {
    return (
      <div className="page-shell">
        <div className="detail-header compact">
          <div className="detail-header-status">
            <div className="plan-create-title">New plan</div>
            <span className="badge-soft">Draft · not yet published</span>
          </div>
          <div className="detail-header-actions">
            <Link href="/admin/plans" className="btn">Cancel</Link>
            <button type="button" className="btn primary" onClick={onSubmit} disabled={pending}>{pending ? 'Saving…' : 'Create plan'}</button>
          </div>
        </div>
        {err && <div className="exc-banner danger" style={{ marginBottom: 0 }}><div className="exc-banner-body"><div className="exc-banner-desc">{err}</div></div></div>}
        {formPanel}
      </div>
    );
  }

  return (
    <div className="plan-edit-page">
      <div className="detail-header">
        <div className="detail-header-left">
          <div className="detail-id">{form.name}</div>
          <div className="detail-chips">
            {/* Server truth (initial), not form state: the Disable/Enable
                action refreshes the page — the chip must follow it. */}
            <span className={`chip ${isActive ? 'active' : 'expired'}`}>{isActive ? 'Active' : 'Disabled'}</span>
            {isPromo && <span className="chip accent">Promo</span>}
            <span className="badge-soft">{sku ?? planId}</span>
          </div>
        </div>
        <div className="detail-header-actions">
          <Link href="/admin/plans" className="btn">Cancel</Link>
          {planId && <TogglePlanButton planId={planId} active={isActive} />}
          {canDelete && <button type="button" className="btn danger" onClick={onDelete} disabled={pending}>Delete</button>}
          <button type="button" className="btn primary" onClick={onSubmit} disabled={pending}>{pending ? 'Saving…' : 'Save changes'}</button>
        </div>
      </div>

      {err && <div className="exc-banner danger" style={{ marginBottom: 0 }}><div className="exc-banner-body"><div className="exc-banner-desc">{err}</div></div></div>}

      <div className="plan-edit-shell">
        <div className="grid-left">
          {formPanel}
          {notesSlot}
        </div>
        <aside className="form-aside">
          <div className="panel">
            <div className="panel-header"><span className="panel-title">Selling Capacity<span className="help-tip" data-tip="Computed from the quota set in Commercial Setup — independent of the physical pool size. The Capacity State is a derived condition, separate from the plan's primary Status.">i</span></span></div>
            <div className="panel-section">
              <div className="kv">
                <div className="kv-row"><span className="kv-key">Allocated</span><span className="kv-val">{capacity?.allocated ?? 0}</span></div>
                <div className="kv-row"><span className="kv-key">Display available</span><span className="kv-val">{capacity?.displayAvailable ?? 0}</span></div>
                <div className="kv-row"><span className="kv-key">Capacity State</span><span className="kv-val"><span className={`cap-label ${capState}`}>{CAP_LABEL[capState] ?? 'Available'}</span></span></div>
              </div>
            </div>
          </div>
          {activitySlot}
        </aside>
      </div>
    </div>
  );
}
