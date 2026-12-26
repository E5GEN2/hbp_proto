'use client';
import { useTransition } from 'react';
import { useRouter } from 'next/navigation';
import * as A from '@/lib/ui-actions/admin-actions';
import { useToast } from '@/components/ui/Toast';

/** Proxy detail: one real request through this proxy. Shows the result;
 *  changes neither status nor health. */
export function HealthCheckButton({ proxyId }: { proxyId: string }) {
  const [pending, start] = useTransition();
  const router = useRouter();
  const toast = useToast();
  return (
    <button className="btn" disabled={pending} onClick={() => start(async () => {
      try {
        const r = await A.checkProxyHealthAction(proxyId);
        const extra = [r.phone, r.stored ? null : 'not saved: the proxy changed during the check'].filter(Boolean).join(' · ');
        if (r.ok) toast('The proxy answers', `${r.ms} ms · exit IP ${r.ip}${extra ? ` · ${extra}` : ''}`, 'success');
        else toast('The proxy does not answer', `${r.reason}${extra ? ` · ${extra}` : ''}`, 'danger');
      } catch (e) { toast('Health check failed', (e as Error).message, 'danger'); }
      router.refresh();
    })}>{pending ? 'Checking…' : 'Health check'}</button>
  );
}

/** Proxies list: the same request through every proxy. */
export function RunHealthCheckButton() {
  const [pending, start] = useTransition();
  const router = useRouter();
  const toast = useToast();
  return (
    <button className="btn" disabled={pending} onClick={() => start(async () => {
      try {
        const r = await A.runHealthCheckAllAction();
        const left = r.left ? ` · ${r.left} not checked` : '';
        if (r.failed.length === 0) toast('Health check finished', `${r.ok} of ${r.checked} answer${left}`, 'success');
        else toast('Health check finished', `${r.ok} answer · ${r.failed.length} no answer: ${r.failed.slice(0, 6).join(', ')}${r.failed.length > 6 ? '…' : ''}${left}`, 'warning');
      } catch (e) { toast('Health check failed', (e as Error).message, 'danger'); }
      router.refresh();
    })}>{pending ? 'Checking…' : 'Run health check'}</button>
  );
}
