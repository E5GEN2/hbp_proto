// First-party behaviour tracking — the pure rules (no DB, no Next imports), so
// the browser helper, the /api/track route, the server hooks and the tests all
// share one definition of what an event may contain.
//
// Privacy contract: an event never carries a password, an email address, a
// proxy credential or a token. Paths are stored without their query string
// (reset / verify links carry tokens there), ids in paths are collapsed, only
// allowlisted prop keys survive, and every string value is scrubbed.

/** Events the browser may send to POST /api/track. */
export const CLIENT_EVENTS = [
  'page_view',
  'click',                  // any button / link / [data-track] click (label, href, section, element, target)
  'section_view',           // a page section came into view, once per page view (section)
  'section_time',           // seconds a section was in view, flushed on leave (section, seconds)
  'scroll_depth',           // 25 / 50 / 75 / 100 % of the page reached, once each (depth)
  'cta_click',              // legacy name (≤ PR #256) — still accepted, now sent as `click`
  'plan_selected',          // a plan card or checkout option picked (duration, qty, plan, trial)
  'register_started',       // first interaction with the sign-up form
  'checkout_opened',        // checkout mounted (plan, duration, qty, trial)
  'checkout_step',          // details → payment → pay panel (step)
  'payment_method_chosen',  // balance / crypto / card (method, coin)
  'error_shown',            // a visible error message (message, where)
] as const;

/**
 * Events only the server records (they mark real outcomes, so a browser must
 * not be able to forge them into the funnel).
 */
export const SERVER_EVENTS = [
  'register_submitted',     // account created
  'email_verified',
  'login',
  'payment_placed',         // order / renewal charge created (method, amount, kind, trial)
  'payment_confirmed',      // money settled (kind, amount, via)
  'trial_started',          // promo-plan order placed
] as const;

export type ClientEventName = (typeof CLIENT_EVENTS)[number];
export type ServerEventName = (typeof SERVER_EVENTS)[number];
export type TrackEventName = ClientEventName | ServerEventName;

const CLIENT_SET = new Set<string>(CLIENT_EVENTS);
const SERVER_SET = new Set<string>(SERVER_EVENTS);
export const isClientEvent = (n: unknown): n is ClientEventName => typeof n === 'string' && CLIENT_SET.has(n);
export const isServerEvent = (n: unknown): n is ServerEventName => typeof n === 'string' && SERVER_SET.has(n);

// ── Limits ──────────────────────────────────────────────────────────────────
export const TRACK_MAX_BODY_BYTES = 8 * 1024;
export const TRACK_MAX_BATCH = 20;
// Sections / scroll / clicks make ~20–40 events per landing visit, and mobile
// carriers put many visitors behind one IP (CGNAT) — hence the headroom.
export const TRACK_RATE_LIMIT = 300;          // events per IP per minute
export const TRACK_RATE_WINDOW_MS = 60_000;
// Site-wide cap, all IPs together. Real traffic is far below it (a busy
// visitor sends about 40 events a minute); it bounds what a sender with
// rotating IPs can write: 6 000 rows a minute at most.
export const TRACK_GLOBAL_LIMIT = 6_000;

/** A counter per fixed window. `take(n)` is all-or-nothing. */
export class FixedWindow {
  private start = 0;
  private used = 0;
  constructor(private readonly limit: number, private readonly windowMs: number) {}
  take(n: number, now: number): boolean {
    if (now - this.start >= this.windowMs) { this.start = now; this.used = 0; }
    if (this.used + n > this.limit) return false;
    this.used += n;
    return true;
  }
}
export const TRACK_RETENTION_DAYS = 180;
export const TRACK_PURGE_BATCH = 20_000;      // rows deleted per sweep run
export const SESSION_IDLE_MS = 30 * 60_000;
export const ATTRIBUTION_TTL_DAYS = 30;

export const VISITOR_COOKIE = 'oda_vid';
export const SESSION_COOKIE = 'oda_sid';
export const ATTRIBUTION_COOKIE = 'oda_attr';

const MAX_STR = 120;
const MAX_PATH = 160;
const MAX_PROPS = 12;

/** Prop keys that survive sanitising; anything else is dropped. */
const PROP_KEYS = new Set([
  'label', 'target', 'duration', 'qty', 'plan', 'trial', 'step', 'method',
  'coin', 'kind', 'amount', 'via', 'message', 'where', 'status', 'renewal',
  'section', 'href', 'element', 'depth', 'seconds',
  'usd',                    // purchase amount in US dollars (revenue per src tag)
]);

// ── Scrubbing ───────────────────────────────────────────────────────────────
const EMAIL_RE = /[^\s@<>()"']+@[^\s@<>()"']+\.[^\s@<>()"']+/g;
// host:port[:user:pass] and user:pass@host — proxy credential shapes.
const PROXY_RE = /\b(?:\d{1,3}\.){3}\d{1,3}(?::[^\s]+)?|\b[\w.-]+:\d{2,5}(?::[^\s:]+:[^\s]+)?\b|[^\s:@/]+:[^\s:@/]+@[^\s]+/g;
const TOKEN_RE = /[A-Za-z0-9_-]{24,}/g;

/** Masks emails, proxy endpoints/credentials and long tokens; trims to `max`. */
export function scrubText(raw: string, max = MAX_STR): string {
  return raw
    .replace(PROXY_RE, '[redacted]')
    .replace(EMAIL_RE, '[email]')
    .replace(TOKEN_RE, '[redacted]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** Allowlisted, scrubbed, size-capped props — or null when nothing is left. */
/** No real prop is near this (the largest are money and seconds). A larger
 *  number is dropped: sums over forged values must not overflow a report. */
export const MAX_PROP_NUMBER = 1_000_000_000;
export const MAX_SECTION_SECONDS = 86_400;

export function sanitizeProps(raw: unknown): Record<string, string | number | boolean> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Record<string, string | number | boolean> = {};
  let n = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (n >= MAX_PROPS) break;
    if (!PROP_KEYS.has(k)) continue;
    if (typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'number') { if (Number.isFinite(v) && Math.abs(v) <= MAX_PROP_NUMBER) out[k] = Math.round(v * 100) / 100; else continue; }
    else if (typeof v === 'string') { const s = scrubText(v); if (!s) continue; out[k] = s; }
    else continue;
    n++;
  }
  return n ? out : null;
}

// ── Paths ───────────────────────────────────────────────────────────────────
// An id-shaped segment (ORD-1234, USR-0001, a cuid, a number) collapses to
// [id] so /orders/ORD-1 and /orders/ORD-2 count as one page.
const ID_SEG = /^(?:[A-Z]{2,6}-[A-Za-z0-9]+|\d+|c[a-z0-9]{20,}|[A-Za-z0-9_-]{16,})$/;

/** Path only (no query/hash), ids collapsed, trailing slash dropped, capped. */
export function normalizePath(raw: unknown): string {
  if (typeof raw !== 'string' || !raw) return '/';
  let p = raw;
  try { p = new URL(raw, 'http://x').pathname; } catch { return '/'; }
  const segs = p.split('/').filter(Boolean).map(s => {
    let d = s;
    try { d = decodeURIComponent(s); } catch { /* keep raw */ }
    return ID_SEG.test(d) ? '[id]' : d.replace(/[^\w.\-[\]]/g, '').slice(0, 40);
  });
  const out = '/' + segs.join('/');
  return out.slice(0, MAX_PATH);
}

/** Referrer: an internal page → its path; an external site → its hostname. */
export function normalizeReferrer(raw: unknown, ownHost: string | null): string | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (ownHost && u.host === ownHost) return normalizePath(u.pathname);
    return u.hostname.toLowerCase().replace(/^www\./, '').slice(0, 80);
  } catch { return null; }
}

// ── Attribution ─────────────────────────────────────────────────────────────
// Same shape as User.acquisition (src/lib/acquisition.ts): a short plain tag,
// lowercased. Telegram-bot links carry src=tg:<ad-key>.
const TAG = /^[A-Za-z0-9_:.-]{1,48}$/;
export function cleanTag(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const t = raw.trim();
  return TAG.test(t) ? t.toLowerCase() : null;
}

export type Attribution = { src: string | null; utmSource: string | null; utmMedium: string | null; utmCampaign: string | null };
export const EMPTY_ATTRIBUTION: Attribution = { src: null, utmSource: null, utmMedium: null, utmCampaign: null };
export const hasAttribution = (a: Attribution) => !!(a.src || a.utmSource || a.utmMedium || a.utmCampaign);

/**
 * Reads src / utm_* from a page URL. When the page itself carries none, the
 * `return` param is looked into too: the edge sends a guest who opens
 * /checkout?…&src=tg:x to /login?return=<that url>, so the tag rides inside.
 */
export function attributionFromUrl(raw: unknown): Attribution {
  if (typeof raw !== 'string' || !raw) return EMPTY_ATTRIBUTION;
  let u: URL;
  try { u = new URL(raw, 'http://x'); } catch { return EMPTY_ATTRIBUTION; }
  const read = (q: URLSearchParams): Attribution => ({
    src: cleanTag(q.get('src')),
    utmSource: cleanTag(q.get('utm_source')),
    utmMedium: cleanTag(q.get('utm_medium')),
    utmCampaign: cleanTag(q.get('utm_campaign')),
  });
  const own = read(u.searchParams);
  if (hasAttribution(own)) return own;
  const ret = u.searchParams.get('return');
  if (ret && ret.startsWith('/')) {
    try { return read(new URL(ret, 'http://x').searchParams); } catch { /* fall through */ }
  }
  return EMPTY_ATTRIBUTION;
}

/** Cookie form: four tags joined by '|' (tags never contain '|'). */
export function encodeAttribution(a: Attribution): string {
  return [a.src, a.utmSource, a.utmMedium, a.utmCampaign].map(v => v ?? '').join('|');
}
export function decodeAttribution(raw: string | undefined | null): Attribution {
  if (!raw) return EMPTY_ATTRIBUTION;
  const [src, s, m, c] = raw.split('|');
  return { src: cleanTag(src), utmSource: cleanTag(s), utmMedium: cleanTag(m), utmCampaign: cleanTag(c) };
}

/** Is this attribution tag a Telegram-bot visit? */
export const isTelegramSrc = (src: string | null | undefined) => !!src && src.startsWith('tg');

// ── Device / bots / country ─────────────────────────────────────────────────
const BOT_RE = /bot\b|bot\/|crawl|spider|slurp|headless|lighthouse|preview|facebookexternalhit|embedly|curl\/|wget\/|python-|node-fetch|axios\/|go-http-client|java\//i;
export const isBotUa = (ua: string | null | undefined) => !ua || BOT_RE.test(ua);

export type DeviceClass = 'mobile' | 'tablet' | 'desktop';
export function deviceClass(ua: string | null | undefined): DeviceClass {
  const s = ua ?? '';
  if (/iPad|Tablet|PlayBook|Silk|(Android(?!.*Mobile))/i.test(s)) return 'tablet';
  if (/Mobi|iPhone|iPod|Android|Windows Phone|Opera Mini/i.test(s)) return 'mobile';
  return 'desktop';
}

/** Two-letter country from a CDN header when one is present (never from IP). */
export function countryFromHeaders(get: (name: string) => string | null): string | null {
  for (const h of ['cf-ipcountry', 'x-vercel-ip-country', 'x-country-code', 'x-geo-country']) {
    const v = get(h)?.trim().toUpperCase();
    if (v && /^[A-Z]{2}$/.test(v) && v !== 'XX' && v !== 'T1') return v;
  }
  return null;
}

/** Random opaque id for the visitor / session cookies. */
export function newTrackId(): string {
  const b = new Uint8Array(12);
  crypto.getRandomValues(b);
  return Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
}
export const isTrackId = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{24}$/.test(v);

// ── Sections, clicks, scroll (browser tracker rules) ────────────────────────
/**
 * Stable section ids. The tracker gives an element the id of the FIRST rule it
 * matches; a click belongs to its innermost section. `[data-section]` lets any
 * new markup name itself without touching this list. Keep ids stable: the
 * admin Sections panel and the ads optimizer group by them.
 */
export const SECTION_RULES: ReadonlyArray<readonly [selector: string, id: string]> = [
  ['.mkt .nav__promo', 'announcement'],
  ['.promo-rail', 'trial-banner'],
  ['.mkt .nav-wrap', 'nav'],
  ['.mkt section.hero', 'hero'],
  ['.mkt section#apart', 'features'],
  ['.mkt section#plans', 'plans'],
  ['.mkt section#faq', 'faq'],
  ['.mkt section#cta', 'final-cta'],
  ['.mkt footer.foot', 'footer'],
  ['dialog#privacy-modal', 'modal-privacy'],
  ['dialog#terms-modal', 'modal-terms'],
  ['dialog#refund-modal', 'modal-refund'],
  ['dialog#contacts-modal', 'modal-contacts'],
  ['dialog#soldout-modal', 'modal-soldout'],
  ['.auth-card', 'auth-form'],
];
/** Fallback area for a click outside every section (portal chrome). */
export const AREA_RULES: ReadonlyArray<readonly [selector: string, id: string]> = [
  ['.sidebar, aside', 'sidebar'],
  ['.topbar, header', 'topbar'],
  ['nav', 'nav'],
  ['footer', 'footer'],
  ['dialog, [role="dialog"], .modal', 'modal'],
  ['main, .main', 'main'],
];

/** Section ids from [data-section] values: same shape as a tag, max 40. */
export function cleanSectionId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase().replace(/[^a-z0-9_:-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return s || null;
}

/** "In view": half of the section, or half of the screen when it is taller than that. */
export function isSectionVisible(ratio: number, visibleHeight: number, viewportHeight: number): boolean {
  return ratio >= 0.5 || (viewportHeight > 0 && visibleHeight >= viewportHeight * 0.5);
}

export const SCROLL_MARKS = [25, 50, 75, 100] as const;
/** An event from the browser whose fields the reports rely on. A scroll event
 *  must carry one of the four marks (the Analytics page groups by it); a
 *  section-time event must carry seconds within one day (the page sums them). */
export function validClientEvent(e: { name: string; props?: unknown }): boolean {
  const p = e.props as { depth?: unknown; seconds?: unknown } | null | undefined;
  if (e.name === 'scroll_depth') return typeof p?.depth === 'number' && (SCROLL_MARKS as readonly number[]).includes(p.depth);
  // Time in view of a section: the report adds these up.
  if (e.name === 'section_time') return typeof p?.seconds === 'number' && p.seconds >= 0 && p.seconds <= MAX_SECTION_SECONDS;
  return true;
}
/** Scroll-depth marks newly reached (none on a page that barely scrolls). */
export function newScrollMarks(scrollTop: number, viewportH: number, docH: number, done: ReadonlySet<number>): number[] {
  if (docH <= viewportH * 1.25 || docH <= 0) return [];
  const seen = Math.min(100, ((scrollTop + viewportH) / docH) * 100);
  return SCROLL_MARKS.filter(m => !done.has(m) && seen >= m - 0.5);
}

/**
 * Where a link points, without anything personal: internal → normalised path
 * (no query, ids collapsed, '#plans' anchors kept); external → host + path;
 * mailto / tel → the scheme only.
 */
export function hrefPath(raw: unknown, ownHost?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const h = raw.trim();
  if (!h) return null;
  if (h.startsWith('#')) return h.slice(0, 40);
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(h)?.[1]?.toLowerCase();
  if (scheme && scheme !== 'http' && scheme !== 'https') return scheme === 'javascript' ? null : scheme;
  try {
    const u = new URL(h, 'http://x');
    const internal = u.host === 'x' || (!!ownHost && u.host === ownHost);
    const hash = u.hash && u.hash.length <= 40 ? u.hash : '';
    if (internal) return normalizePath(u.pathname) + (u.pathname === '/' ? hash : '');
    const path = normalizePath(u.pathname);
    return (u.hostname.replace(/^www\./, '') + (path === '/' ? '' : path)).slice(0, 120);
  } catch { return null; }
}

/** A visible label for a clicked element, never a typed value. */
export function clickLabel(parts: { dataLabel?: string | null; aria?: string | null; title?: string | null; text?: string | null; buttonValue?: string | null }): string {
  const pick = [parts.dataLabel, parts.aria, parts.title, parts.text, parts.buttonValue]
    .map(v => (v ?? '').replace(/\s+/g, ' ').trim())
    .find(v => v.length > 0) ?? '';
  return scrubText(pick, 60);
}
