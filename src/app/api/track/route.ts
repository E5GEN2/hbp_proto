import { NextResponse } from 'next/server';
import { getToken } from 'next-auth/jwt';
import { clientIp, hitRateLimit } from '@/lib/rate-limit';
import { insertTrackRows, type TrackRow } from '@/lib/track';
import {
  ATTRIBUTION_COOKIE, ATTRIBUTION_TTL_DAYS, SESSION_COOKIE, SESSION_IDLE_MS, VISITOR_COOKIE,
  TRACK_MAX_BATCH, TRACK_MAX_BODY_BYTES, TRACK_RATE_LIMIT, TRACK_RATE_WINDOW_MS, TRACK_GLOBAL_LIMIT, FixedWindow, validClientEvent,
  attributionFromUrl, countryFromHeaders, decodeAttribution, deviceClass, encodeAttribution,
  hasAttribution, isBotUa, isClientEvent, isTrackId, newTrackId, normalizePath, normalizeReferrer, sanitizeProps,
} from '@/lib/track-events';

export const dynamic = 'force-dynamic';

const ADMIN_ROLES = new Set(['ADMIN_SUPER', 'ADMIN_OPS', 'ADMIN_SUPPORT']);
const VISITOR_MAX_AGE = 400 * 86_400; // the browser cap for a cookie's lifetime

// First-party event intake (admin → Analytics). Accepts a small batch of
// allowlisted browser events, stamps them with the visitor / session cookies
// (set here, httpOnly) and the signed-in user, and stores them. Always answers
// 204 for anything it chooses not to store, so the page never sees an error
// and a probe learns nothing.
// All visitors together, per minute (process memory: one server instance).
const siteWindow = new FixedWindow(TRACK_GLOBAL_LIMIT, TRACK_RATE_WINDOW_MS);

export async function POST(req: Request) {
  const noContent = () => new NextResponse(null, { status: 204 });

  const ua = req.headers.get('user-agent');
  if (isBotUa(ua)) return noContent();
  // Same-origin only: a cross-site page must not write into our funnel.
  // Allowed: the request's own host (as the proxy forwards it) or the
  // configured public URL — behind Railway the two can differ.
  const allowed = new Set<string>();
  for (const h of [req.headers.get('x-forwarded-host'), req.headers.get('host')]) if (h) allowed.add(h);
  for (const u of [process.env.APP_URL, process.env.NEXTAUTH_URL]) {
    try { if (u) allowed.add(new URL(u).host); } catch { /* unset or malformed */ }
  }
  const origin = req.headers.get('origin');
  let host: string | null = req.headers.get('x-forwarded-host') ?? req.headers.get('host');
  if (origin) {
    let oh: string;
    try { oh = new URL(origin).host; } catch { return noContent(); }
    if (!allowed.has(oh)) return noContent();
    host = oh;
  }

  const len = Number(req.headers.get('content-length') ?? 0);
  if (len > TRACK_MAX_BODY_BYTES) return NextResponse.json({ error: 'Too large' }, { status: 413 });
  const text = await req.text().catch(() => '');
  if (!text || text.length > TRACK_MAX_BODY_BYTES) return NextResponse.json({ error: 'Too large' }, { status: 413 });
  let body: unknown;
  try { body = JSON.parse(text); } catch { return NextResponse.json({ error: 'Bad JSON' }, { status: 400 }); }
  const raw = (body as { events?: unknown })?.events;
  if (!Array.isArray(raw) || raw.length === 0) return NextResponse.json({ error: 'No events' }, { status: 400 });
  const events = raw.slice(0, TRACK_MAX_BATCH).filter(
    (e): e is { name: string; url?: unknown; ref?: unknown; props?: unknown; t?: unknown } =>
      !!e && typeof e === 'object' && isClientEvent((e as { name?: unknown }).name) && validClientEvent(e as { name: string; props?: unknown }),
  );
  if (!events.length) return noContent();

  const ip = clientIp(req);
  // Counted per event, not per request, so batching does not stretch the cap.
  for (let i = 0; i < events.length; i++) {
    if (hitRateLimit(`track:${ip}`, TRACK_RATE_LIMIT, TRACK_RATE_WINDOW_MS)) {
      return NextResponse.json({ error: 'Too many events' }, { status: 429, headers: { 'Retry-After': '60' } });
    }
  }

  // Signed-in user from the JWT alone (no DB read per event). Admin browsing
  // is not customer behaviour: dropped.
  let userId: string | null = null;
  try {
    const token = await getToken({ req: req as never, secret: process.env.NEXTAUTH_SECRET });
    if (token) {
      if (ADMIN_ROLES.has(String(token.role))) return noContent();
      userId = typeof token.id === 'string' ? token.id : null;
    }
  } catch { /* anonymous */ }

  // Site-wide cap, all senders together. It is taken AFTER the per-IP cap and
  // the admin drop, so one address can use at most its own 300 of these slots
  // a minute and cannot switch tracking off for the other visitors. It bounds
  // senders that change their address on every request, which the per-IP cap
  // does not see. Over the cap the events are dropped silently (204), like
  // any other event the collector does not keep.
  if (!siteWindow.take(events.length, Date.now())) return noContent();

  const cookieHeader = req.headers.get('cookie') ?? '';
  const readCookie = (n: string) => {
    const m = cookieHeader.match(new RegExp(`(?:^|;\\s*)${n}=([^;]*)`));
    return m ? decodeURIComponent(m[1]) : undefined;
  };
  const oldVid = readCookie(VISITOR_COOKIE);
  const oldSid = readCookie(SESSION_COOKIE);
  const vid = isTrackId(oldVid) ? oldVid : newTrackId();
  const sid = isTrackId(oldSid) ? oldSid : newTrackId();

  // Attribution: the newest tagged URL in the batch wins and is remembered for
  // ATTRIBUTION_TTL_DAYS (last tagged touch); untagged events inherit it.
  let attr = decodeAttribution(readCookie(ATTRIBUTION_COOKIE));
  let attrChanged = false;
  const device = deviceClass(ua);
  const country = countryFromHeaders(h => req.headers.get(h));
  const now = Date.now();

  const rows: TrackRow[] = events.map(e => {
    const fromUrl = attributionFromUrl(e.url);
    if (hasAttribution(fromUrl) && encodeAttribution(fromUrl) !== encodeAttribution(attr)) { attr = fromUrl; attrChanged = true; }
    // Client clock only as an offset within the batch (≤ 10 min back).
    const t = typeof e.t === 'number' && e.t <= now && e.t > now - 600_000 ? new Date(e.t) : undefined;
    return {
      name: e.name, visitorId: vid, sessionId: sid, userId,
      path: normalizePath(e.url), referrer: normalizeReferrer(e.ref, host),
      attribution: attr, device, country, props: sanitizeProps(e.props), at: t,
    };
  });

  try {
    await insertTrackRows(rows);
  } catch (err) {
    console.error('[track] insert failed', err);
    return noContent();
  }

  const res = noContent();
  const secure = new URL(req.url).protocol === 'https:' || process.env.NODE_ENV === 'production';
  const base = { httpOnly: true, sameSite: 'lax' as const, path: '/', secure };
  if (vid !== oldVid) res.cookies.set(VISITOR_COOKIE, vid, { ...base, maxAge: VISITOR_MAX_AGE });
  res.cookies.set(SESSION_COOKIE, sid, { ...base, maxAge: SESSION_IDLE_MS / 1000 }); // sliding idle window
  if (attrChanged) res.cookies.set(ATTRIBUTION_COOKIE, encodeAttribution(attr), { ...base, maxAge: ATTRIBUTION_TTL_DAYS * 86_400 });
  return res;
}
