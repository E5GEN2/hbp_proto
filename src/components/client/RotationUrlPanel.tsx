'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/Toast';
import { ConfirmAction } from '@/components/ui/ConfirmAction';
import { resetProxyLinkAction } from '@/lib/ui-actions/proxy-actions';
import { CRED_COPY, CRED_DAILY_MAX } from '@/lib/credential-rules';

/** The link change of this proxy. `off` = why the button is disabled (not
 *  available for this proxy, or the daily limit is used). */
export type LinkReset = { proxyId: string; off: string | null; left: number };

// Shows the device's real rotation endpoint (Proxy.rotationUrl, set at
// registration). Proxies without one simply don't get the panel.
export function RotationUrlPanel({ rotationUrl, reset }: { rotationUrl: string | null; reset?: LinkReset }) {
  const toast = useToast();
  const router = useRouter();
  const [asking, setAsking] = useState(false);

  async function copy() {
    if (!rotationUrl) return;
    try {
      await navigator.clipboard.writeText(rotationUrl);
      toast('URL copied', '', 'success');
    } catch {
      toast('Copy failed', '', 'danger');
    }
  }

  async function resetUrl() {
    if (!reset) return;
    try {
      await resetProxyLinkAction(reset.proxyId);
      toast('Rotation URL changed', 'The old URL no longer works. Copy the new one.', 'success');
    } finally {
      // The page shows the stored URL and the changes left, whatever happened.
      router.refresh();
    }
  }

  if (!rotationUrl) return null;
  return (
    <div className="panel">
      <div className="panel-header">
        <span className="panel-title">Rotation URL</span>
      </div>
      <div className="panel-body">
        <div className="creds-row">
          <pre className="export-preview">{rotationUrl}</pre>
          <div className="creds-actions">
            <button className="btn" onClick={copy}>Copy</button>
            {reset && (
              <button className="btn ghost" disabled={!!reset.off} title={reset.off ?? undefined} onClick={() => setAsking(true)}>Reset URL</button>
            )}
          </div>
        </div>
        {reset && (
          <div className="t-note" style={{ marginTop: 8 }}>
            {reset.off ?? `URL changes left in 24 hours: ${reset.left} of ${CRED_DAILY_MAX}.`}
          </div>
        )}
        {reset && (
          <ConfirmAction
            open={asking}
            onClose={() => setAsking(false)}
            title="Reset the rotation URL?"
            entityLabel={reset.proxyId}
            message={CRED_COPY.linkConfirm}
            impact={CRED_COPY.linkImpact()}
            confirmLabel="Reset URL"
            onConfirm={resetUrl}
          />
        )}
      </div>
    </div>
  );
}
