'use client';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { promoCheckoutPath, PROMO_PHONE_SVG, type ActivePromo } from '@/lib/promo';
import { acquisitionFromLink } from '@/lib/acquisition';
import { startPromoMotion } from '@/lib/promo-motion';

// The banner has no close button (owner decision 2026-12-26). It leaves when
// the plan is switched off, the client used the trial, or the client bought
// any other plan — all three are decided on the server (lib/promo-banner.ts).
//
// An order placed in this tab: the layout's promo prop is stale until the next
// full request, so the checkout tells the bar directly. Called when a trial
// order is placed (it holds the one trial) and when any other plan is paid.
let goneInTab = false;
const GONE_EVENT = 'odatai:promo-gone';
export function markPromoGone() {
  goneInTab = true;
  try { window.dispatchEvent(new Event(GONE_EVENT)); } catch { /* no window */ }
}
function useGoneInTab(): boolean {
  const [gone, setGone] = useState(false);
  useEffect(() => {
    const sync = () => setGone(goneInTab);
    sync();
    window.addEventListener(GONE_EVENT, sync);
    return () => window.removeEventListener(GONE_EVENT, sync);
  }, []);
  return gone;
}

/** Sign-in / sign-up pages: the same rail as the public site. The button keeps
 *  the visitor on the page they are on and only sets where they land after. */
export function AuthPromoRail({ promo, motionSec = 0 }: { promo: ActivePromo; motionSec?: number }) {
  const pathname = usePathname();
  const params = useSearchParams();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => (box.current ? startPromoMotion(box.current.parentElement ?? box.current) : undefined), [motionSec, pathname]);
  if (pathname !== '/login' && pathname !== '/register') return null;
  const target = promoCheckoutPath(promo.planId);
  const alreadyTargeted = params.get('return') === target;
  // The link replaces ?return= only: where the visitor came from stays on it.
  const src = acquisitionFromLink(params.get('src'), params.get('return'));
  const keep = `${params.get('from') === 'site' ? '&from=site' : ''}${src ? `&src=${src}` : ''}`;
  return (
      <div ref={box} className="promo-rail promo-rail--auth" data-promo-rail={promo.planId} data-promo-motion={motionSec > 0 ? motionSec : undefined} role="region" aria-label="Trial offer">
        <span className="promo-rail__tag">Trial</span>
        <span style={{ display: 'contents' }} dangerouslySetInnerHTML={{ __html: PROMO_PHONE_SVG }} />
        <span className="promo-rail__text">
          <span className="promo-rail__long promo-fx">{promo.text}</span><span className="promo-rail__short promo-fx">{promo.termLabel}</span>
        </span>
        <b className="promo-rail__price">— {promo.price}</b>
        {alreadyTargeted
          ? <span className="promo-rail__note">
              <span className="promo-rail__long">{pathname === '/login' ? 'Sign in to start' : 'Create an account to start'}</span>
              <span className="promo-rail__short">{pathname === '/login' ? 'Sign in below' : 'Sign up below'}</span>
            </span>
          : <Link className="promo-rail__cta" href={`${pathname}?return=${encodeURIComponent(target)}${keep}`}>
              <span className="promo-rail__long">Start trial</span><span className="promo-rail__short">Start</span> <span className="arr">→</span>
            </Link>}
      </div>
  );
}

/** Client portal: a bar above the page, in portal tokens. The layout passes a
 *  promo only when this client has not used the trial. */
export function PortalPromoBar({ promo }: { promo: ActivePromo }) {
  const pathname = usePathname();
  const gone = useGoneInTab();
  if (gone || pathname.startsWith('/checkout')) return null; // already bought, or buying now
  return (
      <div className="promo-bar" data-promo-bar={promo.planId} role="region" aria-label="Trial offer">
        <span className="chip accent">Trial</span>
        <span className="promo-bar__text">{promo.text}</span>
        <b className="promo-bar__price">— {promo.price}</b>
        <span className="promo-bar__gap" />
        <Link className="btn primary sm" href={promoCheckoutPath(promo.planId)}>Start trial</Link>
      </div>
  );
}
