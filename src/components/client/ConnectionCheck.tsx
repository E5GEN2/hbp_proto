'use client';
import { useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/Toast';
import { checkProxyAction } from '@/lib/ui-actions/proxy-actions';

/** One real request through the client's proxy: does it answer, and from
 *  which IP. `checkedAt` is already formatted by the server (UTC). */
export function ConnectionCheck({ proxyId, last, blocked }: {
  proxyId: string;
  /** Why no check can be sent (the IP whitelist is on), or null. */
  blocked?: string | null;
  last: { ok: boolean; ip: string | null; checkedAt: string; note: string | null } | null;
}) {
  const [pending, start] = useTransition();
  const router = useRouter();
  const toast = useToast();
  const run = () => start(async () => {
    try {
      const r = await checkProxyAction(proxyId);
      if (r.ok) toast('The proxy answers', `Exit IP ${r.ip}`, 'success');
      else toast('No answer', r.message ?? '', 'warning');
      router.refresh();
    } catch (e) { toast('Check not started', (e as Error).message, 'danger'); }
  });
  return (
    <div className="panel">
      <div className="panel-header">
        <span className="panel-title">Connection check</span>
        {!blocked && <button className="panel-action" disabled={pending} onClick={run}>{pending ? 'Checking…' : 'Check now'}</button>}
      </div>
      <div className="panel-body flush">
        <div className="kv-row">
          <span className="kv-label">Result</span>
          <span className="kv-val">{blocked ? <span className="chip muted">Not checked</span> : !last ? <span className="muted">Not checked yet</span>
            : <span className={`chip ${last.ok ? 'success' : 'danger'}`}>{last.ok ? 'Answers' : 'No answer'}</span>}</span>
        </div>
        {last?.ok && last.ip && <div className="kv-row"><span className="kv-label">Exit IP</span><span className="kv-val mono">{last.ip}</span></div>}
        {last && <div className="kv-row"><span className="kv-label">Checked</span><span className="kv-val mono" style={{ whiteSpace: 'nowrap' }}>{last.checkedAt} UTC</span></div>}
      </div>
      <div className="t-note" style={{ padding: '0 20px 14px' }}>
        {blocked ? blocked : <>{last && !last.ok && last.note ? `${last.note} ` : ''}
        A check sends one small request through the proxy. We also run it every few minutes.</>}
      </div>
    </div>
  );
}
