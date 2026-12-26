'use client';
import { FormSelect } from '@/components/ui/FormSelect';
import { useEffect, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/Toast';
import { saveAnnouncementAction } from '@/lib/ui-actions/settings-actions';
import type { Announcement, AnnouncementVariant } from '@/lib/announcement';
import { MOTION_SECONDS } from '@/lib/promo-motion';
import { SettingsSection, SwitchRow, SaveBar } from './SettingsKit';

const PREVIEW_COLOR: Record<AnnouncementVariant, string> = {
  promo: 'rgb(94, 120, 166)',
  info: '#1F2A3F',
  warning: '#856330',
};

// The one promo line in the public site's navigation. Edited as a draft: the
// switch, style, text and link are saved together with the Save bar.
export function AnnouncementForm({ initial }: { initial: Announcement }) {
  const router = useRouter();
  const toast = useToast();
  const [s, setS] = useState<Announcement>(initial);
  // After a save the server sends the stored value; show it.
  // Keyed on the values — the page passes a new object on every refresh.
  const { enabled: iE, text: iT, href: iH, variant: iV, motionSec: iM } = initial;
  useEffect(() => { setS({ enabled: iE, text: iT, href: iH, variant: iV, motionSec: iM }); }, [iE, iT, iH, iV, iM]);
  const [pending, start] = useTransition();
  const dirty = (['enabled', 'text', 'href', 'variant', 'motionSec'] as const).some(k => s[k] !== initial[k]);

  function save() {
    start(async () => {
      try {
        await saveAnnouncementAction(s);
        toast('Saved', s.enabled && s.text.trim() ? 'The banner is live on the public site' : 'The banner is hidden', 'success');
        router.refresh();
      } catch (e: any) {
        toast('Not saved', e.message, 'warning');
      }
    });
  }

  const hiddenBecauseEmpty = s.enabled && !s.text.trim();
  // The chip states what visitors see NOW (the stored value), not the draft.
  const live = initial.enabled && !!initial.text.trim();

  return (
    <SettingsSection
      title="Public site banner"
      desc="One promo line in the navigation of the public site. Visitors see a saved change on their next page load."
    >
      <SwitchRow
        label="Show the banner"
        desc={hiddenBecauseEmpty ? 'Switched on, but the message is empty — nothing is shown.' : 'Off = the banner is hidden; the text below is kept.'}
        checked={s.enabled} disabled={pending}
        state={<span className={`chip ${live ? 'active' : 'muted'}`}>{live ? 'Shown on the site' : 'Hidden on the site'}{dirty ? ' · not saved' : ''}</span>}
        onChange={next => setS({ ...s, enabled: next })}
      />
      <div className="form-grid cols-2 settings-fields">
      <div className="form-field">
        <div className="form-label">Style</div>
        <FormSelect
          value={s.variant}
          onChange={v => setS({ ...s, variant: v as AnnouncementVariant })}
          placeholder={null}
          options={[
            { value: 'promo', label: 'Promo (blue)' },
            { value: 'info', label: 'Info (neutral)' },
            { value: 'warning', label: 'Highlight (gold)' },
          ]}
        />
      </div>

      <div className="form-field">
        <div className="form-label">Text motion</div>
        <FormSelect
          value={String(s.motionSec)}
          onChange={v => setS({ ...s, motionSec: Number(v) })}
          placeholder={null}
          options={MOTION_SECONDS.map(n => ({ value: String(n), label: n === 0 ? 'Off' : `Every ${n} seconds` }))}
        />
        <div className="t-note" style={{ marginTop: 6 }}>A light sweep and a short move of the text, to draw the eye. It runs on this banner and on the trial banner (Plans section, sign-in pages). Off for visitors who asked their system to reduce motion.</div>
      </div>

      <div className="form-field full">
        <div className="form-label">Message</div>
        <input
          className="form-input"
          value={s.text}
          maxLength={200}
          placeholder="5% off the 90-days plan"
          onChange={(e) => setS({ ...s, text: e.target.value })}
        />
      </div>
      <div className="form-field full">
        <div className="form-label">Link <span className="muted" style={{ textTransform: 'none', letterSpacing: 'normal' }}>(optional — for example #plans or /checkout?duration=90)</span></div>
        <input
          className="form-input"
          value={s.href}
          maxLength={300}
          placeholder="#plans"
          onChange={(e) => setS({ ...s, href: e.target.value })}
        />
      </div>

      <div className="form-field full">
        <div className="form-label">Preview</div>
        <div style={{ display: 'flex', alignItems: 'center', minHeight: 28 }}>
          {s.enabled && s.text.trim() ? (
            // Drawn on a light chip like the public site's nav, so the site
            // colours are judged on the site's background, not the dark admin one.
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10, fontSize: 13, background: '#F7F5EF', padding: '5px 12px', borderRadius: 6 }}>
              <span style={{ width: 6, height: 6, borderRadius: '50%', background: PREVIEW_COLOR[s.variant] }} />
              <b style={{ color: PREVIEW_COLOR[s.variant], fontWeight: 600 }}>{s.text}</b>
              <span style={{ color: '#8A8F98' }}>→</span>
            </span>
          ) : (
            <span className="muted" style={{ fontSize: 12.5 }}>Hidden — nothing is shown on the site.</span>
          )}
        </div>
      </div>

      </div>
      <SaveBar dirty={dirty} pending={pending} onReset={() => setS(initial)} onSave={save} />
    </SettingsSection>
  );
}
