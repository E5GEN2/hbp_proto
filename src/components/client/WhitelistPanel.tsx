'use client';
import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Modal } from '@/components/ui/Modal';
import { useToast } from '@/components/ui/Toast';
import { addWhitelistIpAction, removeWhitelistIpAction } from '@/lib/ui-actions/proxy-actions';
import { WHITELIST_MAX, WHITELIST_COPY } from '@/lib/whitelist-rules';

/** The client's IP whitelist of one proxy. Every change is applied at the
 *  provider before it is shown here. `myIp` = the address this page was
 *  opened from, when it is one the list can hold. `available` = the proxy's
 *  provider supports the list. */
export function WhitelistPanel({
  proxyId, entries, myIp, available,
}: { proxyId: string; entries: { id: number; ip: string }[]; myIp: string | null; available: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [ip, setIp] = useState('');
  const [pending, start] = useTransition();
  const full = entries.length >= WHITELIST_MAX;
  const on = entries.length > 0;
  const mineListed = !!myIp && entries.some(e => e.ip === myIp);

  function add() {
    start(async () => {
      try {
        const r = await addWhitelistIpAction(proxyId, ip);
        if (r.pending) toast('Saved, not applied yet', WHITELIST_COPY.unsure, 'warning');
        else toast('IP added', r.first ? `${r.ip} · this proxy now works only from the listed addresses` : r.ip, 'success');
        setOpen(false);
        setIp('');
        router.refresh();
      } catch (e) { toast('Not added', (e as Error).message, 'danger'); }
    });
  }

  function remove(addr: string) {
    start(async () => {
      try {
        const r = await removeWhitelistIpAction(proxyId, addr);
        toast('IP removed', r.last ? `${addr} · the list is empty: the proxy accepts any address with its password again` : addr, 'success');
        router.refresh();
      } catch (e) { toast('Not removed', (e as Error).message, 'danger'); }
    });
  }

  return (
    <div className="panel">
      <div className="panel-header">
        <span className="panel-title">
          IP whitelist <span className="mono" style={{ marginLeft: 6, color: 'var(--muted)' }}>{entries.length}/{WHITELIST_MAX}</span>
          {(available || on) && <span className={`chip ${on ? 'success' : 'muted'}`} style={{ marginLeft: 8, verticalAlign: 'middle' }}>{on ? 'On' : 'Off'}</span>}
        </span>
        {available && !full && <button className="panel-action" onClick={() => setOpen(true)}>+ Add IP</button>}
      </div>
      <div className="t-note" style={{ padding: '10px 20px 0' }}>
        {on ? WHITELIST_COPY.on : available ? WHITELIST_COPY.off : WHITELIST_COPY.notAvailable}
        {on && !available ? ' New addresses cannot be added right now.' : ''}
      </div>
      {entries.length === 0 ? (
        <div className="empty" style={{ padding: '24px 20px' }}>
          <div className="empty-desc">No IP addresses listed. Up to {WHITELIST_MAX}.</div>
        </div>
      ) : (
        <div className="whitelist-list">
          {entries.map(e => (
            <div key={e.id} className="whitelist-row">
              <span className="widget-dot success" />
              <span className="whitelist-ip">{e.ip}{e.ip === myIp ? <span className="muted" style={{ marginLeft: 8 }}>this device</span> : null}</span>
              <button className="row-icon-btn danger" disabled={pending} title="Remove" onClick={() => remove(e.ip)}>
                <svg viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12" /></svg>
              </button>
            </div>
          ))}
        </div>
      )}

      <Modal open={open} onClose={() => setOpen(false)} title="Add IP to the whitelist"
        footer={<>
          <button className="btn" onClick={() => setOpen(false)} disabled={pending}>Cancel</button>
          <button className="btn primary" onClick={add} disabled={pending || !ip.trim()}>{pending ? 'Adding…' : 'Add IP'}</button>
        </>}
      >
        <div className="t-note" style={{ marginBottom: 10 }}>
          {on ? WHITELIST_COPY.on : WHITELIST_COPY.first}
        </div>
        <label className="form-label">Public IPv4 address</label>
        <input className="form-input mono" value={ip} onChange={e => setIp(e.target.value)} placeholder="8.8.8.8" autoFocus
          onKeyDown={e => { if (e.key === 'Enter' && ip.trim() && !pending) add(); }} />
        <div className="t-note" style={{ marginTop: 10 }}>{WHITELIST_COPY.shared}</div>
        {myIp && !mineListed && (
          <div className="t-note" style={{ marginTop: 10 }}>
            This page is open from <span className="mono">{myIp}</span>.{' '}
            <button type="button" className="panel-action" style={{ padding: 0 }} onClick={() => setIp(myIp)}>Use this address</button>
          </div>
        )}
      </Modal>
    </div>
  );
}
