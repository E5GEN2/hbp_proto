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
  'cta_click',              // landing / auth / portal call-to-action (label, target)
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
export const TRACK_RATE_LIMIT = 120;          // events per IP per minute
export const TRACK_RATE_WINDOW_MS = 60_000;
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
export function sanitizeProps(raw: unknown): Record<string, string | number | boolean> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Record<string, string | number | boolean> = {};
  let n = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (n >= MAX_PROPS) break;
    if (!PROP_KEYS.has(k)) continue;
    if (typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'number') { if (Number.isFinite(v)) out[k] = Math.round(v * 100) / 100; else continue; }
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
