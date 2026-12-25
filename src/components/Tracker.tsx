'use client';
import { useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';
import { isUntrackedPath, onBeforeTrackHide, setTrackReferrer, track } from '@/lib/track-client';
import {
  AREA_RULES, SECTION_RULES, cleanSectionId, clickLabel, hrefPath, isClientEvent, isSectionVisible, newScrollMarks,
} from '@/lib/track-events';

// Site-wide first-party tracker (admin → Analytics). Mounted once in the root
// providers; with no per-page wiring it records:
//   · page_view on every route change (App Router navigations included)
//   · section_view (once per page view) and section_time (seconds in view)
//     for every section in SECTION_RULES / [data-section]
//   · scroll_depth at 25 / 50 / 75 / 100 % of the page
//   · click for every link, button, summary and [data-track] element — the
//     visible label, the href path (no query), the section it sits in; buy
//     links also send plan_selected
//   · register_started on the first interaction with the sign-up form
//   · error_shown when a visible error message appears
// Nothing runs under /admin or /api. Typed values are never read.

const ERROR_SELECTOR = '.form-help.error, .toast.danger, [data-track-error]';
const CLICKABLE = 'a[href], button, [role="button"], [data-track], summary, input[type="submit"], input[type="button"]';
const SECTION_SELECTOR = ['[data-section]', ...SECTION_RULES.map(r => r[0])].join(', ');
const MIN_SECTION_MS = 1000;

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

/** The section id an element itself stands for, or null. */
function sectionIdOf(el: Element): string | null {
  const own = el.getAttribute('data-section');
  if (own) return cleanSectionId(own);
  for (const [sel, id] of SECTION_RULES) { try { if (el.matches(sel)) return id; } catch { /* bad selector */ } }
  return null;
}

/** The innermost section an element sits in, else its page area. */
function sectionOf(el: Element): string {
  for (let n: Element | null = el; n && n !== document.body; n = n.parentElement) {
    const id = sectionIdOf(n);
    if (id) return id;
  }
  for (const [sel, id] of AREA_RULES) { try { if (el.closest(sel)) return id; } catch { /* bad selector */ } }
  return 'page';
}

const whereOf = (el: Element) => (el.closest('.mkt') ? 'landing' : window.location.pathname.split('/')[1] || 'home');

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

  // Sections + scroll depth, per page view.
  useEffect(() => {
    if (!pathname || isUntrackedPath(pathname) || typeof IntersectionObserver === 'undefined') return;
    const pageUrl = window.location.pathname + window.location.search;

    type S = { id: string; inView: boolean; since: number | null; accMs: number };
    const states = new Map<Element, S>();
    const viewed = new Set<string>();
    const running = () => document.visibilityState === 'visible';

    const start = (s: S, now: number) => {
      if (s.since == null && running()) s.since = now;
      if (!viewed.has(s.id)) { viewed.add(s.id); track('section_view', { section: s.id }, pageUrl); }
    };
    const stop = (s: S, now: number) => { if (s.since != null) { s.accMs += now - s.since; s.since = null; } };
    // Report the time gathered so far (one event per section id) and keep
    // counting from now for sections still in view.
    const flushTimes = () => {
      const now = Date.now();
      const byId = new Map<string, number>();
      states.forEach(s => {
        if (s.since != null) { s.accMs += now - s.since; s.since = running() ? now : null; }
        if (s.accMs > 0) { byId.set(s.id, (byId.get(s.id) ?? 0) + s.accMs); s.accMs = 0; }
      });
      byId.forEach((ms, id) => { if (ms >= MIN_SECTION_MS) track('section_time', { section: id, seconds: Math.round(ms / 1000) }, pageUrl); });
    };

    const io = new IntersectionObserver(entries => {
      const now = Date.now();
      for (const e of entries) {
        const s = states.get(e.target);
        if (!s) continue;
        const vis = e.isIntersecting && isSectionVisible(e.intersectionRatio, e.intersectionRect.height, window.innerHeight);
        s.inView = vis;
        if (vis) start(s, now); else stop(s, now);
      }
    }, { threshold: [0, 0.1, 0.25, 0.5, 0.75, 1] });

    const scanSections = () => {
      document.querySelectorAll(SECTION_SELECTOR).forEach(el => {
        if (states.has(el) || el.closest('.theme-admin')) return;
        const id = sectionIdOf(el);
        if (!id) return;
        states.set(el, { id, inView: false, since: null, accMs: 0 });
        io.observe(el);
      });
    };
    scanSections();
    let scanTimer: ReturnType<typeof setTimeout> | null = null;
    const mo = new MutationObserver(() => { if (!scanTimer) scanTimer = setTimeout(() => { scanTimer = null; scanSections(); }, 300); });
    mo.observe(document.body, { childList: true, subtree: true });

    const onVisibility = () => {
      const now = Date.now();
      if (running()) states.forEach(s => { if (s.inView) start(s, now); });
      else states.forEach(s => stop(s, now));
    };
    document.addEventListener('visibilitychange', onVisibility);
    const offHide = onBeforeTrackHide(flushTimes);

    const marks = new Set<number>();
    let raf = 0;
    const checkScroll = () => {
      raf = 0;
      const doc = document.documentElement;
      for (const m of newScrollMarks(window.scrollY, window.innerHeight, doc.scrollHeight, marks)) {
        marks.add(m);
        track('scroll_depth', { depth: m }, pageUrl);
      }
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(checkScroll); };
    window.addEventListener('scroll', onScroll, { passive: true });

    return () => {
      flushTimes();
      io.disconnect();
      mo.disconnect();
      if (scanTimer) clearTimeout(scanTimer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('scroll', onScroll);
      if (raf) cancelAnimationFrame(raf);
      offHide();
    };
  }, [pathname]);

  // Clicks, sign-up form start, visible errors.
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (isUntrackedPath(window.location.pathname)) return;
      const t = e.target as Element | null;
      if (!t || typeof t.closest !== 'function') return;
      const el = t.closest<HTMLElement>(CLICKABLE);
      if (!el || el.closest('.theme-admin')) return;

      const isInput = el instanceof HTMLInputElement;
      const rawHref = el instanceof HTMLAnchorElement ? el.getAttribute('href') ?? '' : '';
      const soldOut = el.hasAttribute('data-soldout-duration');
      const target = el.dataset.trackTarget ?? (soldOut ? 'soldout' : ctaTarget(rawHref));
      const plan = target === 'buy' ? planFromHref(rawHref) : null;
      let label = clickLabel({
        dataLabel: el.dataset.trackLabel,
        aria: el.getAttribute('aria-label'),
        title: el.getAttribute('title'),
        text: isInput ? null : el.textContent,
        // A submit/button input's value is its caption, not typed data.
        buttonValue: isInput ? el.value : null,
      });
      if (plan?.duration) label = `${label} · ${plan.duration}d`;
      const where = whereOf(el);
      const props: Record<string, unknown> = {
        label,
        href: hrefPath(rawHref, window.location.host),
        section: sectionOf(el),
        element: el.dataset.track ? 'data' : isInput ? 'input' : el.tagName.toLowerCase(),
        where,
        ...(target ? { target } : {}),
        ...(plan ?? {}),
      };
      if (el.dataset.trackPlan) props.plan = el.dataset.trackPlan;
      if (el.dataset.trackDuration) props.duration = Number(el.dataset.trackDuration);

      // data-track="<other allowlisted event>" keeps its own name.
      const named = el.dataset.track;
      track(named && named !== 'click' && isClientEvent(named) ? named : 'click', props);
      if (plan) track('plan_selected', { ...plan, where, section: props.section });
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
        track('error_shown', { message: msg.slice(0, 120), where: window.location.pathname.split('/')[1] || 'home', section: sectionOf(el) });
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
