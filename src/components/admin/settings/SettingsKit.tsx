'use client';
import type { ReactNode } from 'react';

// Shared building blocks of Admin → Settings. Every tab is made of the same
// three parts so the page reads and behaves the same way everywhere:
//   SettingsSection — a titled block with one sentence about the outcome
//   Toggle          — the one switch control (a real button, keyboard-usable)
//   SaveBar         — Reset + Save for sections that are edited as a draft
// Save model (one rule for the whole page): values are a draft saved with the
// SaveBar; switches under "Applies immediately" save on click and confirm
// first when the change reaches clients or proxies.

export function SettingsSection({ title, desc, badge, children }: {
  title: string; desc?: ReactNode; badge?: ReactNode; children: ReactNode;
}) {
  return (
    <section className="settings-block">
      <div className="settings-block-head">
        <span className="settings-section-title">{title}</span>
        {badge}
      </div>
      {desc && <div className="settings-section-desc">{desc}</div>}
      {children}
    </section>
  );
}

export function Toggle({ checked, onChange, disabled, tone, label }: {
  checked: boolean; onChange: (next: boolean) => void; disabled?: boolean; tone?: 'danger'; label: string;
}) {
  return (
    <button
      type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled}
      className={`toggle-v2 ${tone === 'danger' ? 'danger' : ''} ${checked ? 'on' : ''}`}
      onClick={() => onChange(!checked)}
    />
  );
}

// One switch with its label, a line about what it does, and its state word.
export function SwitchRow({ label, desc, checked, onChange, disabled, tone, state }: {
  label: string; desc: ReactNode; checked: boolean; onChange: (next: boolean) => void;
  disabled?: boolean; tone?: 'danger'; state?: ReactNode;
}) {
  return (
    <div className="setting-row">
      <div className="setting-row-text">
        <span className="setting-row-label" style={tone === 'danger' ? { color: 'var(--danger)' } : undefined}>{label}</span>
        <span className="setting-row-desc">{desc}</span>
      </div>
      <div className="setting-row-control">
        {state}
        <Toggle checked={checked} onChange={onChange} disabled={disabled} tone={tone} label={label} />
      </div>
    </div>
  );
}

export function SaveBar({ dirty, pending, onReset, onSave, saveLabel = 'Save changes' }: {
  dirty: boolean; pending: boolean; onReset: () => void; onSave: () => void; saveLabel?: string;
}) {
  return (
    <div className="settings-savebar">
      <span className="muted" style={{ fontSize: 11.5, marginRight: 'auto' }}>
        {dirty ? 'Unsaved changes' : 'No unsaved changes'}
      </span>
      <button type="button" className="btn" disabled={!dirty || pending} onClick={onReset}>Reset</button>
      <button type="button" className="btn primary" disabled={!dirty || pending} onClick={onSave}>
        {pending ? 'Saving…' : saveLabel}
      </button>
    </div>
  );
}
