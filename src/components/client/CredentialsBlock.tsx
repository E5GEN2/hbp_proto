'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/Toast';
import { ConfirmAction } from '@/components/ui/ConfirmAction';
import { resetProxyPasswordAction } from '@/lib/ui-actions/proxy-actions';
import { CRED_COPY, CRED_DAILY_MAX } from '@/lib/credential-rules';

type Proxy = {
  id: string;
  ip: string;
  port: number;
  username: string;
  password: string;
  carrier: string;
  region: string;
};

type Protocol = 'http' | 'socks5';
type Format = 'ip:port:user:pass' | 'user:pass@ip:port' | 'json' | 'csv';

const FORMATS: { key: Format; label: string }[] = [
  { key: 'ip:port:user:pass', label: 'ip:port:user:pass' },
  { key: 'user:pass@ip:port', label: 'user:pass@ip:port' },
  { key: 'json', label: 'JSON' },
  { key: 'csv', label: 'CSV' },
];

// Mirrors the canon formatProxiesExport (proto:// prefix on the string forms).
function formatExport(proxies: Proxy[], format: Format, proto: Protocol): string {
  // Same port for both protocols — only the scheme prefix differs.
  const portOf = (p: Proxy) => p.port;
  if (format === 'ip:port:user:pass') return proxies.map(p => `${proto}://${p.ip}:${portOf(p)}:${p.username}:${p.password}`).join('\n');
  if (format === 'user:pass@ip:port') return proxies.map(p => `${proto}://${p.username}:${p.password}@${p.ip}:${portOf(p)}`).join('\n');
  if (format === 'json') return JSON.stringify(proxies.map(p => ({ id: p.id, protocol: proto, ip: p.ip, port: portOf(p), username: p.username, password: p.password, carrier: p.carrier, region: p.region })), null, 2);
  return ['id,protocol,ip,port,username,password,carrier,region']
    .concat(proxies.map(p => [p.id, proto, p.ip, portOf(p), p.username, p.password, p.carrier, p.region].join(',')))
    .join('\n');
}

/** The password change of ONE proxy (the proxy page). `off` = why the button
 *  is disabled (not available for this proxy, or the daily limit is used). */
export type PasswordReset = { proxyId: string; off: string | null; left: number; hasLink: boolean; whitelistOn: boolean };

export function CredentialsBlock({ proxies, reset }: { proxies: Proxy[]; reset?: PasswordReset }) {
  const toast = useToast();
  const router = useRouter();
  const [asking, setAsking] = useState(false);

  async function resetPassword() {
    if (!reset) return;
    try {
      const r = await resetProxyPasswordAction(reset.proxyId);
      if (r.cut) toast('Password changed', 'The proxy gets a new IP and answers again in about one minute.', 'success');
      else if (r.linkDead) toast('Password changed', 'Open connections were not closed: the rotation URL of this proxy needs a fix on our side. Support was told.', 'warning');
      else if (r.hadLink) toast('Password changed', 'The IP change failed, so open connections were not closed. Use the rotation URL to close them.', 'warning');
      else toast('Password changed', 'Open connections run on the old password until they close.', 'success');
    } finally {
      // The page shows the stored password and the changes left, whatever happened.
      router.refresh();
    }
  }

  const [protocol, setProtocol] = useState<Protocol>('socks5');
  const [format, setFormat] = useState<Format>('ip:port:user:pass');

  const preview = formatExport(proxies, format, protocol);

  async function copyAll() {
    try {
      await navigator.clipboard.writeText(preview);
      toast('Credentials copied', `${proxies.length} ${proxies.length === 1 ? 'proxy' : 'proxies'} · ${protocol.toUpperCase()}`, 'success');
    } catch {
      toast('Copy failed', 'Select and copy manually', 'danger');
    }
  }

  return (
    <div className="panel">
      <div className="panel-header"><span className="panel-title">Credentials</span></div>
      <div className="panel-body">
        <div className="export-row">
          <span className="export-label">Protocol</span>
          <div className="export-proto-group">
            <button className={`export-proto ${protocol === 'socks5' ? 'active' : ''}`} onClick={() => setProtocol('socks5')}>SOCKS5</button>
            <button className={`export-proto ${protocol === 'http' ? 'active' : ''}`} onClick={() => setProtocol('http')}>HTTP</button>
          </div>
        </div>
        <div className="export-row">
          <span className="export-label">Format</span>
          <div className="export-tabs">
            {FORMATS.map(f => (
              <div key={f.key} className={`export-tab ${format === f.key ? 'active' : ''}`} onClick={() => setFormat(f.key)}>{f.label}</div>
            ))}
          </div>
        </div>
        <div className="creds-row">
          <pre className="export-preview">{preview}</pre>
          <div className="creds-actions">
            <button className="btn" onClick={copyAll}>Copy</button>
            {reset && (
              <button className="btn ghost" disabled={!!reset.off} title={reset.off ?? undefined} onClick={() => setAsking(true)}>Reset password</button>
            )}
          </div>
        </div>
        {reset && (
          <div className="t-note" style={{ marginTop: 8 }}>
            {reset.off ?? `Password changes left in 24 hours: ${reset.left} of ${CRED_DAILY_MAX}.`}
          </div>
        )}
        {reset && (
          <ConfirmAction
            open={asking}
            onClose={() => setAsking(false)}
            title="Reset the password?"
            entityLabel={reset.proxyId}
            message={CRED_COPY.passwordConfirm(reset.hasLink)}
            impact={CRED_COPY.passwordImpact(reset.hasLink, reset.whitelistOn)}
            confirmLabel="Reset password"
            onConfirm={resetPassword}
          />
        )}
      </div>
    </div>
  );
}
