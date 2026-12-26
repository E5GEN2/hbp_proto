// The text motion of the public promo lines (nav promo, trial banner).
// An element with `data-promo-motion="<seconds>"` gets the class
// `promo-fx-run` for one run of the effect every that many seconds; the
// effect itself is CSS (`.promo-fx*` in globals.css). No motion for a visitor
// who asked the system to reduce it, and none while the tab is hidden.
const RUN_MS = 1600;

/** The intervals (seconds) an admin can choose; 0 = no motion. Kept in this
 *  file because the settings form (a client component) reads it, and
 *  lib/announcement.ts loads the database client. */
export const MOTION_SECONDS = [0, 5, 10, 15, 30, 60] as const;
export const coerceMotionSec = (v: unknown): number =>
  (MOTION_SECONDS as readonly number[]).includes(Number(v)) ? Number(v) : 0;

export function startPromoMotion(root: ParentNode): () => void {
  if (typeof window === 'undefined') return () => {};
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return () => {};
  const stops: Array<() => void> = [];
  root.querySelectorAll<HTMLElement>('[data-promo-motion]').forEach((el, i) => {
    const sec = Number(el.getAttribute('data-promo-motion'));
    if (!(sec > 0)) return;
    let off = 0;
    let every = 0;
    const run = () => {
      if (document.hidden) return;
      window.clearTimeout(off);
      el.classList.remove('promo-fx-run');
      void el.offsetWidth; // restart the CSS animation
      el.classList.add('promo-fx-run');
      off = window.setTimeout(() => el.classList.remove('promo-fx-run'), RUN_MS);
    };
    // The first run comes soon after the page is shown. Each next line starts
    // one full run later, and the repeat counts from that start, so two lines
    // on one page never move at the same time.
    const first = window.setTimeout(() => {
      run();
      every = window.setInterval(run, Math.max(sec * 1000, 2 * (RUN_MS + 400)));
    }, 1200 + i * (RUN_MS + 400));
    stops.push(() => {
      window.clearTimeout(first); window.clearTimeout(off); window.clearInterval(every);
      el.classList.remove('promo-fx-run');
    });
  });
  return () => { stops.forEach(stop => stop()); };
}
