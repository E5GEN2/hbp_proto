'use client';
import { useState, Suspense } from 'react';
import { signIn } from 'next-auth/react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { passwordChecklist, passwordPolicyError } from '@/lib/password-policy';
import { safeReturn } from '@/lib/safe-return';
import { acquisitionTag } from '@/lib/acquisition';
import { parseTelegramHandle } from '@/lib/telegram-handle';

// What the visitor is about to buy, read from the checkout ?return link, so a
// visitor sent here from an ad or the Telegram bot sees the offer above the form.
function orderSummary(ret: string): string | null {
  const q = new URLSearchParams(ret.split('?')[1] ?? '');
  if (!ret.startsWith('/checkout')) return null;
  if (q.get('plan') === 'PLAN-VERI-TRIAL-1H') return '1 hour of a dedicated US 5G mobile proxy — $1';
  const d = q.get('duration');
  const byDays: Record<string, string> = { '7': '7 days — $19', '30': '30 days — $55', '90': '90 days — $149' };
  return d && byDays[d] ? `Dedicated US 5G mobile proxy, ${byDays[d]}` : null;
}

function RegisterForm() {
  const router = useRouter();
  const params = useSearchParams();
  const ret = safeReturn(params.get('return')) ?? '/dashboard';
  const fromSite = params.get('from') === 'site';
  const src = acquisitionTag(params.get('src'));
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
    <span style={{ color: ok ? 'var(--success)' : 'var(--muted)', fontSize: 11.5, marginRight: 12 }}>
      {ok ? '✓' : '·'} {label}
    </span>
  );

  return (
    <div className="auth-card">
      {orderSummary(ret) && (
        <div style={{ marginBottom: 16, padding: '12px 14px', borderRadius: 10, background: 'var(--surface-2, rgba(0,0,0,0.04))', fontSize: 13.5, lineHeight: 1.45 }}>
          <div style={{ fontWeight: 600 }}>Your order: {orderSummary(ret)}</div>
          <div style={{ color: 'var(--muted)', marginTop: 4 }}>Create an account, enter the 6-digit code we email you, then pay by card or crypto. Takes about a minute; the proxy login appears right after payment.</div>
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
          <div style={{ marginTop: 6 }}>
            <Check ok={checks.length} label="8+ characters" />
            <Check ok={checks.upper} label="Uppercase letter" />
            <Check ok={checks.digit} label="Digit" />
          </div>
        </div>
        <div className="form-row">
          <label className="form-label" htmlFor="reg-telegram">Telegram username <span style={{ color: 'var(--muted)', fontWeight: 400 }}>· optional</span></label>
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

export default function RegisterPage() {
  return (
    <Suspense fallback={<div className="auth-card">Loading…</div>}>
      <RegisterForm />
    </Suspense>
  );
}
