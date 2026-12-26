'use client';
import { useState, useRef } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/Toast';
import { ConfirmAction } from '@/components/ui/ConfirmAction';
import { RELEASE_PROXY_COPY } from '@/lib/proxy-copy';
import { fmtAdminStamp } from '@/lib/date';
import { DATA_HELP, UPTIME_HELP, type StatsCell } from '@/lib/proxy-stats-rules';
import { bulkProxyAction } from '@/lib/ui-actions/admin-actions';
import { proxyBulkEligible, proxyBulkSummary, PROXY_BULK_DELETE_PHRASE, proxyBulkChunks, type ProxyBulkKind, type ProxyBulkResult } from '@/lib/proxy-bulk';
import { ReplaceProxyModal } from './modals/ReplaceProxyModal';

const TONE: Record<StatsCell['tone'], string | undefined> = { ok: undefined, none: undefined, warn: 'var(--warning)', bad: 'var(--danger)' };

type Row = {
  id: string;
  currentOrderId: string | null;
  carrier: string;
  region: string;
  pool: string;
  ip: string;
  port: number;
  username: string;
  password: string;
  modem: string;
  data30: StatsCell;
  uptime30: StatsCell;
  status: string;
  registeredAt: Date;
  resetPending?: boolean;
  resetFailed?: boolean;
  // After a credential reset: 'waiting' / 'settling' for the first test answer, 'late' = none for 15 minutes.
  resetAnswer?: 'none' | 'settling' | 'waiting' | 'late';
  // Fails the background health check.
  noAnswer?: boolean;
  histReleasedAt?: Date | null;
  histReason?: string | null;
};

import { RESET_COPY } from '@/lib/upstream/reset-rules';
import { NO_ANSWER_LABEL } from '@/lib/probe-rules';

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
// History rows describe the client's PAST assignment, so the status chip shows
// why it ended — the proxy's live status belongs to whoever holds it now.
// Note the order itself may still be ACTIVE: REPLACEMENT / QTY_DOWN_ON_RENEWAL
// release a proxy mid-order, so History can hold rows of a living order.
const HIST_REASON: Record<string, { label: string; chip: string }> = {
  ORDER_EXPIRED: { label: 'Expired', chip: 'expired' },
  CANCEL: { label: 'Cancelled', chip: 'cancelled' },
  REPLACEMENT: { label: 'Replaced', chip: 'released' },
  QTY_DOWN_ON_RENEWAL: { label: 'Qty reduced', chip: 'released' },
  RENEWAL_CARRYOVER: { label: 'Carried over', chip: 'released' },
  MIGRATED: { label: 'Migrated', chip: 'released' },
  PRE_BIND_PENDING_RENEWAL: { label: 'Pre-bind', chip: 'released' },
  RENEWAL_CANCELLED_BY_OPERATOR: { label: 'Renewal cancelled', chip: 'released' },
  RELEASED: { label: 'Released', chip: 'released' },
};
// Canon Proxies .dt: 64 chk + 168 Proxy ID = 232 fixed; flex cols sum 29
// (canon 26 + 3 for the Registered date column added by product ask).

export function ProxiesBulkTable({ proxies, historyMode = false }: { proxies: Row[]; historyMode?: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirm, setConfirm] = useState<null | 'release' | 'markFaulty' | 'delete' | 'maintenanceOn'>(null);
  // The last bulk run, kept on screen until dismissed: a toast is gone in a
  // few seconds, and the admin must be able to read which rows were refused.
  const [last, setLast] = useState<null | { kind: ProxyBulkKind; result: ProxyBulkResult }>(null);

  function toggle(id: string) {
    setSelected(prev => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  }
  function clear() { setSelected(new Set()); }

  // Only rows that are on the page now: a row that left the list after a
  // refresh (deleted, filtered out) must not stay counted as selected.
  const sel = proxies.filter(p => selected.has(p.id));
  const allOnPage = proxies.length > 0 && sel.length === proxies.length;
  function toggleAll() { setSelected(allOnPage ? new Set() : new Set(proxies.map(p => p.id))); }

  // A button is offered when the action applies to at least one selected row
  // and runs on those rows only; its label carries the number when that is
  // fewer than the selection, and the dialog repeats it.
  const eligible = (kind: ProxyBulkKind) => sel.filter(p => proxyBulkEligible(kind, p));
  const n = (kind: ProxyBulkKind) => eligible(kind).length;
  const lbl = (text: string, kind: ProxyBulkKind) => (n(kind) < sel.length ? `${text} (${n(kind)})` : text);
  const noun = (k: number) => (k === 1 ? 'proxy' : 'proxies');
  const skipped = (kind: ProxyBulkKind) => {
    const k = sel.length - n(kind);
    return k > 0 ? ` ${k} other selected ${noun(k)} ${k === 1 ? 'is' : 'are'} not in a state for this action and will be left as ${k === 1 ? 'it is' : 'they are'}.` : '';
  };
  // Replace is single-only (prototype): one serving/faulty proxy attached to an
  // order gets swapped for a fresh one from the pool.
  const one = sel.length === 1 ? sel[0] : null;
  const canReplace = !!one && ['ASSIGNED', 'FAULTY'].includes(one.status) && !!one.currentOrderId;

  // Owner revision (2026-07-28): Replace goes through the full modal —
  // auto-or-specific pick + required reason. This path used to fire the
  // action with no confirmation at all, which would have bypassed the
  // required-reason rule.
  const [replaceOpen, setReplaceOpen] = useState(false);

  // One run = the eligible rows in chunks, one short server call per chunk;
  // the server runs each row in its own transaction and reports every refusal
  // with its reason. `busy` locks the bar and the checkboxes for the whole
  // run — a dialog closes as soon as the run starts, so without the lock the
  // same rows could be sent twice. The run never throws: a call that fails as
  // a whole (session expired, network) lands in the result panel with the rows
  // it did not reach, so the report of the earlier chunks is not lost.
  const [busy, setBusy] = useState<null | { done: number; total: number }>(null);
  const busyRef = useRef(false);
  async function run(kind: ProxyBulkKind, reason?: string) {
    const ids = eligible(kind).map(p => p.id);
    if (ids.length === 0) return;
    if (busyRef.current) { toast('A bulk action is still running', 'Wait for it to finish, then try again.', 'warning'); return; }
    busyRef.current = true;
    setBusy({ done: 0, total: ids.length });
    const result: ProxyBulkResult = { ok: [], failed: [] };
    const chunks = proxyBulkChunks(ids);
    try {
      for (let i = 0; i < chunks.length; i++) {
        try {
          const r = await bulkProxyAction(kind, chunks[i], reason);
          result.ok.push(...r.ok); result.failed.push(...r.failed);
          if (r.queued?.length) (result.queued ??= []).push(...r.queued);
        } catch (e: any) {
          const why = e?.message || 'Request failed';
          for (const id of chunks[i]) result.failed.push({ id, error: `${why} — outcome not confirmed, check this proxy` });
          for (const id of chunks.slice(i + 1).flat()) result.failed.push({ id, error: 'Not attempted — the run stopped before this proxy' });
          break;
        }
        setBusy({ done: result.ok.length + result.failed.length, total: ids.length });
      }
    } finally {
      busyRef.current = false;
      setBusy(null);
      setLast({ kind, result });
      toast(proxyBulkSummary(kind, result), '', result.failed.length || result.queued?.length ? 'warning' : 'success');
      clear();
      router.refresh();
    }
  }
  const locked = !!busy;
  // Dialogs: start the run and let the dialog close at once; progress shows in
  // the bar. (Awaiting here would keep the run inside the dialog, which can be
  // dismissed with Esc while the bar stays clickable.)
  // Deferred one tick: a dialog calls this inside its own React transition,
  // and a state update made there (the lock) would not render until the first
  // server call returned.
  const begin = (kind: ProxyBulkKind, reason?: string) => { setTimeout(() => { void run(kind, reason); }, 0); };
  const maintAttached = eligible('maintenanceOn').filter(p => !!p.currentOrderId).length;

  return (
    <>
      <div className={`bulk-bar ${!historyMode && sel.length > 0 ? 'visible' : ''}`}>
        <span className="bulk-count">{busy ? `Working… ${busy.done}/${busy.total}` : `${sel.length} selected`}</span>
        <div className="bulk-actions" style={{ flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          {n('returnToPool') > 0 && <button className="btn sm primary" disabled={locked} onClick={() => begin('returnToPool')}>{lbl('Return to pool', 'returnToPool')}</button>}
          {n('markHealthy') > 0 && <button className="btn sm primary" disabled={locked} onClick={() => begin('markHealthy')}>{lbl('Mark healthy', 'markHealthy')}</button>}
          {n('maintenanceOff') > 0 && <button className="btn sm primary" disabled={locked} onClick={() => begin('maintenanceOff')}>{lbl('End maintenance', 'maintenanceOff')}</button>}
          {canReplace && <button className="btn sm primary" disabled={locked} onClick={() => setReplaceOpen(true)}>Replace</button>}
          {n('maintenanceOn') > 0 && <button className="btn sm" disabled={locked} onClick={() => setConfirm('maintenanceOn')}>{lbl('Maintenance', 'maintenanceOn')}</button>}
          {n('release') > 0 && <button className="btn sm" disabled={locked} onClick={() => setConfirm('release')}>{lbl('Release', 'release')}</button>}
          {n('markFaulty') > 0 && <button className="btn sm danger" disabled={locked} onClick={() => setConfirm('markFaulty')}>{lbl('Mark faulty', 'markFaulty')}</button>}
          {n('delete') > 0 && <button className="btn sm danger" disabled={locked} onClick={() => setConfirm('delete')}>{lbl('Delete', 'delete')}</button>}
          <button className="btn sm" disabled={locked} onClick={clear}>Clear</button>
        </div>
      </div>

      {last && last.result.failed.length > 0 && (
        <div role="status" style={{ padding: '10px 20px', background: 'var(--warning-dim, var(--surface-2))', borderBottom: '1px solid var(--border-subtle)', fontSize: 12.5 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'baseline' }}>
            <strong style={{ color: 'var(--text)' }}>{proxyBulkSummary(last.kind, last.result)}</strong>
            <button className="btn sm" onClick={() => setLast(null)}>Dismiss</button>
          </div>
          <ul style={{ margin: '6px 0 0', paddingLeft: 18, color: 'var(--text-secondary)', lineHeight: 1.6 }}>
            {last.result.failed.slice(0, 10).map(f => (
              <li key={f.id}><Link href={`/admin/proxies/${f.id}`} className="td-link">{f.id}</Link> — {f.error}</li>
            ))}
            {last.result.failed.length > 10 && <li>…and {last.result.failed.length - 10} more</li>}
          </ul>
        </div>
      )}

      <div className="table-wrap">
        <table className="dt dt-proxies" style={{ minWidth: 1120 }}>
          {/* ATS colgroup, pan-variant (owner: keep all 11 columns). B*=1120
              = min-width — pans ≤126px at 1280, zero at ≥1406. Anchors: chk
              52, Proxy ID 103, Assigned-to 103, Carrier·Region 114 (wraps),
              Pool 96 (wraps), Hardware ID 110 (td-mono ellipsis+tip), Data
              30D 87, Uptime 100, Registered 133, Status 124 ("Maintenance"
              fits; historyMode labels clip-guarded + tooltip); Credentials
              auto (td-mono ellipsis+tip — the natural absorber).
              Plain % of 1120. */}
          <colgroup>
            <col style={{ width: '4.6429%' }} />
            <col style={{ width: '9.1964%' }} />
            <col style={{ width: '9.1964%' }} />
            <col style={{ width: '10.1786%' }} />
            <col style={{ width: '8.5714%' }} />
            <col />
            <col style={{ width: '9.8214%' }} />
            <col style={{ width: '7.7679%' }} />
            <col style={{ width: '8.9286%' }} />
            <col style={{ width: '11.8750%' }} />
            <col style={{ width: '11.0714%' }} />
          </colgroup>
          <thead><tr>
            <th className="col-chk">{!historyMode && proxies.length > 0 && (
              <span className={`chk ${allOnPage ? 'checked' : ''}`} role="checkbox" aria-checked={allOnPage} aria-label="Select all proxies on this page" title="Select all on this page" onClick={locked ? undefined : toggleAll} />
            )}</th>
            <th className="col-id">Proxy ID</th>
            <th className="col-id">Assigned to</th>
            <th className="col-text">Carrier · Region</th>
            <th className="col-text"><span className="th-label">Pool<span className="help-tip" data-tip="A named group of proxies a plan can draw from. Pools encode carrier + region + any segregation rules (e.g. clean IPs, premium tier).">i</span></span></th>
            <th className="col-text"><span className="th-label">Credentials<span className="help-tip" data-tip="Full connection credentials the customer uses: host:port:login:password.">i</span></span></th>
            <th className="col-text">Hardware ID</th>
            <th className="col-num"><span className="th-label">Data 30D<span className="help-tip" data-tip={DATA_HELP}>i</span></span></th>
            <th className="col-num"><span className="th-label">Uptime 30D<span className="help-tip" data-tip={UPTIME_HELP}>i</span></span></th>
            <th className="col-date">{historyMode ? 'Released' : 'Registered'}</th>
            <th className="col-status">Status</th>
          </tr></thead>
          <tbody>
            {proxies.length === 0 ? (
              <tr><td colSpan={11}><div className="empty"><div className="empty-desc">No proxies match these filters.</div></div></td></tr>
            ) : proxies.map(p => {
              return (
                <tr key={p.id} style={selected.has(p.id) ? { background: 'var(--accent-subtle)' } : undefined}>
                  {/* History is read-only: bulk actions target the proxy's LIVE
                      assignment, which may belong to another client by now. */}
                  <td className="col-chk">{!historyMode && <span className={`chk ${selected.has(p.id) ? 'checked' : ''}`} onClick={locked ? undefined : () => toggle(p.id)} />}</td>
                  <td className="col-id"><Link href={`/admin/proxies/${p.id}`} className="td-link">{p.id}</Link></td>
                  <td className="col-id">{p.currentOrderId ? <Link href={`/admin/orders/${p.currentOrderId}`} className="td-link">{p.currentOrderId}</Link> : <span className="muted">—</span>}</td>
                  <td className="col-text muted">{p.carrier} · {p.region}</td>
                  <td className="col-text muted">{p.pool}</td>
                  <td className="col-text td-mono"><span className="cell-tip" data-tip={`${p.ip}:${p.port}:${p.username}:${p.password}`}>{p.ip}:{p.port}:{p.username}:{p.password}</span></td>
                  <td className="col-text td-mono"><span className="cell-tip" data-tip={p.modem}>{p.modem}</span></td>
                  {/* A bare data-tip always opens; .cell-tip opens only for clipped text. */}
                  <td className="col-num"><span data-tip={p.data30.tip} style={{ color: TONE[p.data30.tone] }}>{p.data30.text}</span></td>
                  <td className="col-num"><span data-tip={p.uptime30.tip} style={{ color: TONE[p.uptime30.tone] }}>{p.uptime30.text}</span></td>
                  <td className="col-date">{fmtAdminStamp(historyMode ? p.histReleasedAt : p.registeredAt)}</td>
                  <td className="col-status">{historyMode
                    ? (() => { const r = HIST_REASON[p.histReason ?? 'RELEASED'] ?? { label: cap((p.histReason ?? 'RELEASED').replace(/_/g, ' ')), chip: 'released' }; return <span className={`chip ${r.chip} cell-tip chip-clip`} data-tip={r.label}>{r.label}</span>; })()
                    : <>
                        <span className={`chip ${p.status.toLowerCase()}`}>{cap(p.status)}</span>
                        {p.resetPending && p.resetAnswer && p.resetAnswer !== 'none'
                          ? <span className={`chip ${p.resetAnswer === 'late' ? 'faulty' : 'muted'} cell-tip`} style={{ marginTop: 4 }}
                              data-tip={p.resetAnswer === 'late' ? 'New credentials are set, but the proxy does not answer a test request for 15 minutes or more. Open the proxy.' : 'New credentials are set. Waits until the proxy answers a test request, then returns to the pool.'}>
                              {p.resetAnswer === 'late' ? RESET_COPY.lateChip : RESET_COPY.answerChip}</span>
                          : p.resetPending && <span className={`chip ${p.resetFailed ? 'faulty' : 'muted'} cell-tip`} style={{ marginTop: 4 }}
                          data-tip={p.resetFailed ? 'The credential reset at the provider failed. Open the proxy.' : 'Waits for the password and rotation link change at the provider.'}>
                          {p.resetFailed ? RESET_COPY.failedChip : RESET_COPY.pendingChip}</span>}
                        {p.noAnswer && <span className="chip faulty cell-tip" style={{ marginTop: 4 }} data-tip="No answer to the background health checks. Status and health are not changed by a check. Open the proxy.">{NO_ANSWER_LABEL}</span>}
                      </>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <ConfirmAction
        open={confirm === 'release'} onClose={() => setConfirm(null)}
        title={`Release ${n('release')} ${noun(n('release'))}`}
        message={RELEASE_PROXY_COPY.bulk + skipped('release')}
        impact={RELEASE_PROXY_COPY.impact}
        confirmLabel="Release" confirmTone="danger"
        onConfirm={async () => begin('release')}
      />
      <ConfirmAction
        open={confirm === 'markFaulty'} onClose={() => setConfirm(null)}
        title={`Mark ${n('markFaulty')} ${noun(n('markFaulty'))} faulty`}
        message={'Flags the selected proxies as faulty so they stop being assigned.' + skipped('markFaulty')}
        impact={['Status → FAULTY', 'Removed from the available pool', 'A proxy that serves an order stays attached; its client is told and the order is flagged as short of proxies', 'Action is logged with the operator']}
        requireReason confirmLabel="Mark faulty" confirmTone="danger"
        onConfirm={async ({ reason }) => begin('markFaulty', reason)}
      />
      <ConfirmAction
        open={confirm === 'maintenanceOn'} onClose={() => setConfirm(null)}
        title={`Start maintenance on ${n('maintenanceOn')} ${noun(n('maintenanceOn'))}`}
        message={'The selected proxies are taken out of rotation; any current assignment is preserved.' + skipped('maintenanceOn')}
        impact={[
          'Status → MAINTENANCE',
          maintAttached > 0
            ? `${maintAttached} of them ${maintAttached === 1 ? 'serves' : 'serve'} an order: the assignment stays and the client is told service may be interrupted (no notice for an order that is suspended)`
            : 'None of them serves an order — no client is notified',
          'Not eligible for new assignments while in maintenance',
        ]}
        confirmLabel="Start maintenance"
        onConfirm={async () => begin('maintenanceOn')}
      />
      <ConfirmAction
        open={confirm === 'delete'} onClose={() => setConfirm(null)}
        title={`Delete ${n('delete')} ${noun(n('delete'))}`}
        entityLabel={eligible('delete').slice(0, 8).map(p => p.id).join(' · ') + (n('delete') > 8 ? ` · +${n('delete') - 8} more` : '')}
        message={`Permanently removes ${n('delete') === 1 ? 'this proxy' : `these ${n('delete')} proxies`} from the system. This cannot be undone.` + skipped('delete')}
        impact={[
          'Proxy rows are deleted — their IDs disappear from the proxies list',
          'Past assignment history for these proxies is removed from order records',
          'Whitelist entries and admin notes are removed',
          'A proxy that serves an order is never deleted — Release or Replace it first',
          'Audit log entries are kept; one PROXY.DELETE row per proxy with your reason',
        ]}
        requireReason requiredPhrase={PROXY_BULK_DELETE_PHRASE}
        confirmLabel={`Delete ${n('delete')} ${noun(n('delete'))}`} confirmTone="danger"
        onConfirm={async ({ reason }) => begin('delete', reason)}
      />
      {one && one.currentOrderId && (
        <ReplaceProxyModal
          open={replaceOpen}
          onClose={() => { setReplaceOpen(false); clear(); router.refresh(); }}
          orderId={one.currentOrderId}
          proxyId={one.id}
        />
      )}
    </>
  );
}
