'use client';
import { useEffect, useRef } from 'react';
import { PROMO_DISMISS_KEY } from '@/lib/promo';

// Renders the ported marketing markup and re-attaches the design's only piece of
// JS: the Privacy/Terms <dialog> open/close behaviour (the source <script> can't run
// from dangerouslySetInnerHTML). FAQ uses native <details>, so it needs no JS.
export function MarketingView({ html }: { html: string }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const cleanups: Array<() => void> = [];

    root.querySelectorAll<HTMLElement>('[data-legal]').forEach((link) => {
      const onClick = (e: Event) => {
        e.preventDefault();
        const d = document.getElementById(link.getAttribute('data-legal') || '') as HTMLDialogElement | null;
        if (d && typeof d.showModal === 'function') d.showModal();
      };
      link.addEventListener('click', onClick);
      cleanups.push(() => link.removeEventListener('click', onClick));
    });

    // Sold-out plan cards: the CTA carries data-soldout-duration (see
    // lib/plan-tiers) — open the Telegram dialog instead of navigating into
    // login → a checkout where nothing can be bought. The dialog shares the
    // .legal-modal class, so the close/backdrop wiring below covers it.
    root.querySelectorAll<HTMLElement>('[data-soldout-duration]').forEach((link) => {
      const onClick = (e: Event) => {
        e.preventDefault();
        const d = document.getElementById('soldout-modal') as HTMLDialogElement | null;
        if (d && typeof d.showModal === 'function') d.showModal();
      };
      link.addEventListener('click', onClick);
      cleanups.push(() => link.removeEventListener('click', onClick));
    });

    // Trial rail: the close button remembers the dismissal per promo plan
    // (lib/promo.ts PROMO_DISMISS_KEY); the rail's own inline script hides a
    // dismissed rail before first paint on the next visit.
    root.querySelectorAll<HTMLElement>('[data-promo-rail]').forEach((rail) => {
      // Re-apply a remembered dismissal: hydration can restore the markup
      // the inline script had already hidden.
      try { if (localStorage.getItem(PROMO_DISMISS_KEY) === rail.getAttribute('data-promo-rail')) rail.hidden = true; } catch { /* storage blocked */ }
      const btn = rail.querySelector('.promo-rail__close');
      const onClick = () => {
        try { localStorage.setItem(PROMO_DISMISS_KEY, rail.getAttribute('data-promo-rail') || ''); } catch { /* storage blocked */ }
        rail.hidden = true;
      };
      btn?.addEventListener('click', onClick);
      cleanups.push(() => btn?.removeEventListener('click', onClick));
    });

    root.querySelectorAll<HTMLDialogElement>('.legal-modal').forEach((d) => {
      const body = d.querySelector<HTMLElement>('.legal-modal__body');
      const closeBtn = d.querySelector('.legal-modal__close');
      const onClose = () => d.close();
      const onBackdrop = (e: MouseEvent) => { if (e.target === d) d.close(); };
      const onDialogClose = () => { if (body) body.scrollTop = 0; };
      closeBtn?.addEventListener('click', onClose);
      d.addEventListener('click', onBackdrop);
      d.addEventListener('close', onDialogClose);
      cleanups.push(() => {
        closeBtn?.removeEventListener('click', onClose);
        d.removeEventListener('click', onBackdrop);
        d.removeEventListener('close', onDialogClose);
      });
    });

    return () => cleanups.forEach((fn) => fn());
  }, [html]);

  return <div className="mkt" ref={ref} dangerouslySetInnerHTML={{ __html: html }} />;
}
