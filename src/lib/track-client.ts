// Browser helper for first-party tracking. `track()` queues an allowlisted
// event and flushes it to POST /api/track (batched, sendBeacon on page hide).
// No third-party script, no identifiers in JS: the visitor / session cookies
// are httpOnly and set by the server.
import type { ClientEventName } from './track-events';

type Queued = { name: ClientEventName; url: string; ref: string; props?: Record<string, unknown>; t: number };

const queue: Queued[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
let hooked = false;
let lastRef = '';

/** Paths never tracked: the operator panel and the API. */
export const isUntrackedPath = (p: string) => /^\/(admin|api)(\/|$)/i.test(p);

function send(batch: Queued[], beacon: boolean) {
  const body = JSON.stringify({ events: batch });
  try {
    if (beacon && typeof navigator !== 'undefined' && navigator.sendBeacon) {
      navigator.sendBeacon('/api/track', new Blob([body], { type: 'application/json' }));
      return;
    }
    void fetch('/api/track', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
      keepalive: true, credentials: 'same-origin',
    }).catch(() => {});
  } catch { /* tracking never breaks the page */ }
}

export function flushTrack(beacon = false) {
  if (timer) { clearTimeout(timer); timer = null; }
  while (queue.length) send(queue.splice(0, 20), beacon);
}

const beforeHide = new Set<() => void>();
/** Run `fn` right before the queue is beaconed on page hide (section timers fold their time in). */
export function onBeforeTrackHide(fn: () => void) { beforeHide.add(fn); return () => { beforeHide.delete(fn); }; }

function hookPageHide() {
  if (hooked || typeof window === 'undefined') return;
  hooked = true;
  const hide = () => { beforeHide.forEach(fn => { try { fn(); } catch { /* ignore */ } }); flushTrack(true); };
  window.addEventListener('pagehide', hide);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') hide(); });
}

/** Remember the in-app page the visitor came from (SPA navigations keep document.referrer stale). */
export function setTrackReferrer(href: string) { lastRef = href; }

/** `url` overrides the page the event belongs to (a section timer flushed after the route changed). */
export function track(name: ClientEventName, props?: Record<string, unknown>, url?: string) {
  if (typeof window === 'undefined') return;
  const { pathname, search } = window.location;
  const page = url ?? pathname + search;
  if (isUntrackedPath(page.split('?')[0])) return;
  hookPageHide();
  queue.push({ name, url: page, ref: lastRef || document.referrer || '', props, t: Date.now() });
  if (queue.length >= 10) { flushTrack(); return; }
  if (!timer) timer = setTimeout(() => flushTrack(), 1500);
}
