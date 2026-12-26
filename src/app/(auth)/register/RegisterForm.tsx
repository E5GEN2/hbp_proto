'use client';
import { useState } from 'react';
import { signIn } from 'next-auth/react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { passwordChecklist, passwordPolicyError } from '@/lib/password-policy';
import { safeReturn } from '@/lib/safe-return';
import { acquisitionFromLink } from '@/lib/acquisition';
import { parseTelegramHandle } from '@/lib/telegram-handle';

export function RegisterForm({ orderLine }: { orderLine: string | null }) {
  const router = useRouter();
  const params = useSearchParams();
  const ret = safeReturn(params.get('return')) ?? '/dashboard';
  const fromSite = params.get('from') === 'site';
  const src = acquisitionFromLink(params.get('src'), ret);
  const loginHref = `/login?return=${encodeURIComponent(ret)}${fromSite ? '&from=site' : ''}${src ? `&src=${src}` : ''}`;

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [telegram, setTelegram] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    const policyErr = passwordPolicyError(password);
    if (policyErr) { setErr(policyErr); return; }
    const tg = parseTelegramHandle(telegram);
    if (tg.error) { setErr(tg.error); return; }
    setLoading(true);
    const r = await fetch('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, email, password, ...(tg.value ? { telegram: tg.value } : {}), return: ret, ...(src ? { src } : {}) }),
    });
    const j = await r.json().catch(() => ({} as any));
    if (!r.ok) {
      setErr(j.error ?? 'Registration failed');
      setLoading(false);
      return;
    }
    const res = await signIn('credentials', { redirect: false, email, password });
    setLoading(false);
    if (res?.error) {
      setErr('Account created but sign-in failed');
      return;
    }
    // Email confirmation comes first (owner items 2-3); the chosen plan
    // survives the detour — /verify hands ?return back after the code.
    if (j.verify) {
      const q = new URLSearchParams({ return: ret });
      if (j.sent === false) q.set('sent', '0'); // honest "couldn't send" on a mail outage
      router.push(`/verify?${q.toString()}`);
    } else {
      router.push(ret);
    }
    router.refresh();
  }

  const checks = passwordChecklist(password);
  const Check = ({ ok, label }: { ok: boolean; label: string }) => (
    <span style={{ color: ok ? 'var(--success)' : 'var(--muted)' }}>{ok ? '✓ ' : ''}{label}</span>
  );
  const Dot = () => <span aria-hidden="true" style={{ color: 'var(--muted)' }}>·</span>;

  return (
    <div className="auth-card">
      {orderLine && (
        <div style={{ marginBottom: 16, padding: '12px 14px', borderRadius: 10, background: 'var(--surface-2, rgba(0,0,0,0.04))', fontSize: 13.5, lineHeight: 1.45 }}>
          <div style={{ fontWeight: 600 }}>Your order: {orderLine}</div>
          <div style={{ color: 'var(--muted)', marginTop: 4 }}>Create an account, enter the 6-digit code we email you, then pay with crypto. Takes about a minute; the proxy login appears right after payment.</div>
        </div>
      )}
      <div className="auth-title">Create account</div>
      <form className="auth-form" onSubmit={onSubmit}>
        <div className="form-row">
          <label className="form-label">Name</label>
          <input className="form-input" value={name} onChange={e => setName(e.target.value)} required maxLength={80} />
        </div>
        <div className="form-row">
          <label className="form-label">Email</label>
          <input className="form-input" type="email" value={email} onChange={e => setEmail(e.target.value)} required />
        </div>
        <div className="form-row">
          <label className="form-label">Password</label>
          <input className="form-input" type="password" value={password} onChange={e => setPassword(e.target.value)} required minLength={8} />
          {/* Centred under the field (equal space left and right), as far from
              it as the label is; the two dots sit at one gap from the words. */}
          <div className="pw-rules">
            <Check ok={checks.length} label="8+ characters" /><Dot />
            <Check ok={checks.upper} label="Uppercase letter" /><Dot />
            <Check ok={checks.digit} label="Digit" />
          </div>
        </div>
        <div className="form-row">
          <label className="form-label" htmlFor="reg-telegram">Telegram</label>
          <input id="reg-telegram" className="form-input" value={telegram} onChange={e => setTelegram(e.target.value)} placeholder="@username" maxLength={64} autoComplete="off" autoCapitalize="none" spellCheck={false} />
          <div style={{ marginTop: 6, color: 'var(--muted)', fontSize: 11.5, lineHeight: 1.45 }}>
            We recommend adding it. Telegram is the fastest way for our support to reach you about your proxies, an order or a payment.
          </div>
        </div>
        {err && <div className="form-help error">{err}</div>}
        <button className="btn primary lg" type="submit" disabled={loading} style={{ width: '100%', marginTop: 24 }}>
          {loading ? 'Creating…' : 'Create account'}
        </button>
      </form>
      <div className="auth-links">
        <Link href={loginHref}>Have an account? Sign in</Link>
      </div>
    </div>
  );
}
