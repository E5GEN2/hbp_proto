'use client';
import { useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';
import { isUntrackedPath, setTrackReferrer, track } from '@/lib/track-client';
import { isClientEvent } from '@/lib/track-events';

// Site-wide first-party tracker (admin → Analytics). Mounted once in the root
// providers; it records, without any per-page wiring:
//   · page_view on every route change (App Router navigations included)
//   · cta_click / plan_selected for call-to-action links — the landing's
//     plan cards, Sign in, Contact (Telegram), and any element carrying
//     data-track="<event>" (+ data-track-label / -target / -plan / -duration)
//   · register_started on the first interaction with the sign-up form
//   · error_shown when a visible error message appears (form errors, danger
//     toasts, the checkout failure panel, [data-track-error])
// Nothing runs under /admin or /api. Typed values are never read.

const ERROR_SELECTOR = '.form-help.error, .toast.danger, [data-track-error]';

/** What a link leads to, from its href (null = not a tracked CTA). */
export function ctaTarget(href: string): string | null {
  if (!href) return null;
  if (/^https?:\/\/(t\.me|telegram\.me)\//i.test(href)) return 'telegram';
  if (href === '#plans' || href.endsWith('/#plans')) return 'plans';
  let u: URL;
  try { u = new URL(href, 'http://x'); } catch { return null; }
  if (u.host !== 'x' && !href.startsWith('/')) return null; // other external links
  const ret = u.searchParams.get('return') ?? '';
  if (u.pathname === '/checkout') return 'buy';
  if (u.pathname === '/register') return 'register';
  // The landing's plan cards go through sign-in with the cart in ?return.
  if (u.pathname === '/login') return ret.startsWith('/checkout') ? 'buy' : 'signin';
  return null;
}

/** Plan details carried by a checkout link (or a login link returning to one). */
function planFromHref(href: string): Record<string, unknown> | null {
  try {
    const u = new URL(href, 'http://x');
    const ret = u.pathname === '/checkout' ? u : new URL(u.searchParams.get('return') ?? '', 'http://x');
    if (ret.pathname !== '/checkout') return null;
    const q = ret.searchParams;
    const out: Record<string, unknown> = {};
    const d = Number(q.get('duration')); if (Number.isFinite(d) && d > 0) out.duration = d;
    const n = Number(q.get('qty')); if (Number.isFinite(n) && n > 0) out.qty = n;
    if (q.get('plan')) out.plan = q.get('plan');
    if (q.get('trial') || q.get('promo')) out.trial = true;
    return out;
  } catch { return null; }
}

const textOf = (el: Element) => (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);

export function Tracker() {
  const pathname = usePathname();
  const prevHref = useRef<string>('');

  // Page views.
  useEffect(() => {
    if (!pathname || isUntrackedPath(pathname)) return;
    if (prevHref.current) setTrackReferrer(prevHref.current);
    track('page_view');
    prevHref.current = window.location.href;
  }, [pathname]);

  // Clicks, sign-up form start, visible errors.
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (isUntrackedPath(window.location.pathname)) return;
      const t = e.target as Element | null;
      if (!t || typeof t.closest !== 'function') return;

      const tagged = t.closest<HTMLElement>('[data-track]');
      if (tagged) {
        const name = tagged.dataset.track;
        if (isClientEvent(name)) {
          const props: Record<string, unknown> = { label: tagged.dataset.trackLabel ?? textOf(tagged) };
          if (tagged.dataset.trackTarget) props.target = tagged.dataset.trackTarget;
          if (tagged.dataset.trackPlan) props.plan = tagged.dataset.trackPlan;
          if (tagged.dataset.trackDuration) props.duration = Number(tagged.dataset.trackDuration);
          track(name, props);
        }
        return;
      }

      const a = t.closest<HTMLAnchorElement>('a[href]');
      if (!a) return;
      const href = a.getAttribute('href') ?? '';
      const soldOut = a.hasAttribute('data-soldout-duration');
      const target = soldOut ? 'soldout' : ctaTarget(href);
      if (!target) return;
      const where = a.closest('.mkt') ? 'landing' : window.location.pathname.split('/')[1] || 'home';
      const plan = target === 'buy' ? planFromHref(href) : null;
      track('cta_click', { label: textOf(a), target, where, ...(plan ?? {}) });
      if (plan) track('plan_selected', { ...plan, where });
    };

    let registerStarted = false;
    const onFocus = (e: FocusEvent) => {
      if (registerStarted || window.location.pathname !== '/register') return;
      const t = e.target as Element | null;
      if (t && t.closest && t.closest('form') && /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName)) {
        registerStarted = true;
        track('register_started');
      }
    };

    // Errors: report each visible message once per element + text.
    const seen = new WeakMap<Element, string>();
    let pending: ReturnType<typeof setTimeout> | null = null;
    const scan = () => {
      pending = null;
      if (isUntrackedPath(window.location.pathname)) return;
      document.querySelectorAll(ERROR_SELECTOR).forEach(el => {
        const msg = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!msg || seen.get(el) === msg) return;
        seen.set(el, msg);
        track('error_shown', { message: msg.slice(0, 120), where: window.location.pathname.split('/')[1] || 'home' });
      });
    };
    const mo = new MutationObserver(() => { if (!pending) pending = setTimeout(scan, 400); });
    mo.observe(document.body, { childList: true, subtree: true, characterData: true });

    document.addEventListener('click', onClick, true);
    document.addEventListener('focusin', onFocus, true);
    return () => {
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('focusin', onFocus, true);
      mo.disconnect();
      if (pending) clearTimeout(pending);
    };
  }, []);

  return null;
}
