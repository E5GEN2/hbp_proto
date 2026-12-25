'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { PROMO_DISMISS_KEY, promoCheckoutPath, type ActivePromo } from '@/lib/promo';

// Dismissal is remembered per promo plan (the stored value is the plan id), so
// a new promo plan shows again. The inline script hides a dismissed banner
// before first paint; this hook then makes React agree with it.
function useDismissed(planId: string): [boolean, () => void] {
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    try { setDismissed(localStorage.getItem(PROMO_DISMISS_KEY) === planId); } catch { /* storage blocked */ }
  }, [planId]);
  const dismiss = () => {
    try { localStorage.setItem(PROMO_DISMISS_KEY, planId); } catch { /* storage blocked */ }
    setDismissed(true);
  };
  return [dismissed, dismiss];
}

// A trial order placed in this tab: the layout's promo prop is stale until the
// next full request, so the checkout tells the bar directly.
let usedInTab: string | null = null;
const USED_EVENT = 'odatai:promo-used';
export function markPromoUsed(planId: string) {
  usedInTab = planId;
  try { window.dispatchEvent(new Event(USED_EVENT)); } catch { /* no window */ }
}
function useUsedInTab(planId: string): boolean {
  const [used, setUsed] = useState(false);
  useEffect(() => {
    const sync = () => setUsed(usedInTab === planId);
    sync();
    window.addEventListener(USED_EVENT, sync);
    return () => window.removeEventListener(USED_EVENT, sync);
  }, [planId]);
  return used;
}

const prePaintHide = (planId: string) =>
  `try{if(localStorage.getItem(${JSON.stringify(PROMO_DISMISS_KEY)})===${JSON.stringify(planId).replace(/</g, '\\u003c')}){document.currentScript.previousElementSibling.hidden=true}}catch(e){}`;

/** Sign-in / sign-up pages: the same rail as the public site. The button keeps
 *  the visitor on the page they are on and only sets where they land after. */
export function AuthPromoRail({ promo }: { promo: ActivePromo }) {
  const pathname = usePathname();
  const params = useSearchParams();
  const [dismissed, dismiss] = useDismissed(promo.planId);
  if (pathname !== '/login' && pathname !== '/register') return null;
  const target = promoCheckoutPath(promo.planId);
  const alreadyTargeted = params.get('return') === target;
  return (
    <>
      <div className="promo-rail promo-rail--auth" data-promo-rail={promo.planId} role="region" aria-label="Trial offer" hidden={dismissed} suppressHydrationWarning>
        <span className="promo-rail__tag">Trial</span>
        <span className="promo-rail__text">
          <span className="promo-rail__long">{promo.text}</span><span className="promo-rail__short">{promo.termLabel}</span>
        </span>
        <b className="promo-rail__price">— {promo.price}</b>
        {alreadyTargeted
          ? <span className="promo-rail__note">
              <span className="promo-rail__long">{pathname === '/login' ? 'Sign in to start' : 'Create an account to start'}</span>
              <span className="promo-rail__short">{pathname === '/login' ? 'Sign in below' : 'Sign up below'}</span>
            </span>
          : <Link className="promo-rail__cta" href={`${pathname}?return=${encodeURIComponent(target)}`}>
              <span className="promo-rail__long">Start trial</span><span className="promo-rail__short">Start</span> <span className="arr">→</span>
            </Link>}
        <button type="button" className="promo-rail__close" aria-label="Dismiss the trial offer" onClick={dismiss}>×</button>
      </div>
      <script dangerouslySetInnerHTML={{ __html: prePaintHide(promo.planId) }} />
    </>
  );
}

/** Client portal: a bar above the page, in portal tokens. The layout passes a
 *  promo only when this client has not used the trial. */
export function PortalPromoBar({ promo }: { promo: ActivePromo }) {
  const pathname = usePathname();
  const [dismissed, dismiss] = useDismissed(promo.planId);
  const used = useUsedInTab(promo.planId);
  if (used || pathname.startsWith('/checkout')) return null; // already bought, or buying now
  return (
    <>
      <div className="promo-bar" data-promo-bar={promo.planId} role="region" aria-label="Trial offer" hidden={dismissed} suppressHydrationWarning>
        <span className="chip accent">Trial</span>
        <span className="promo-bar__text">{promo.text}</span>
        <b className="promo-bar__price">— {promo.price}</b>
        <span className="promo-bar__gap" />
        <Link className="btn primary sm" href={promoCheckoutPath(promo.planId)}>Start trial</Link>
        <button type="button" className="promo-bar__close" aria-label="Dismiss the trial offer" onClick={dismiss}>×</button>
      </div>
      <script dangerouslySetInnerHTML={{ __html: prePaintHide(promo.planId) }} />
    </>
  );
}
