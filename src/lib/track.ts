// First-party behaviour tracking — the server side. Writes TrackEvent rows for
// POST /api/track (browser events) and for the server hooks (sign-up, login,
// email verified, payment placed / confirmed, trial started). Rules for what
// an event may hold live in ./track-events.ts.
//
// Tracking must never break the flow it observes: every entry point here
// catches its own errors and returns quietly.
import { prisma } from './prisma';
import {
  ATTRIBUTION_COOKIE, SESSION_COOKIE, VISITOR_COOKIE, EMPTY_ATTRIBUTION,
  countryFromHeaders, decodeAttribution, deviceClass, isTrackId, sanitizeProps, type Attribution, type ServerEventName,
} from './track-events';

export type TrackRow = {
  name: string;
  visitorId: string;
  sessionId: string;
  userId: string | null;
  path: string;
  referrer: string | null;
  attribution: Attribution;
  device: string | null;
  country: string | null;
  props: Record<string, string | number | boolean> | null;
  at?: Date;
};

export async function insertTrackRows(rows: TrackRow[]): Promise<number> {
  if (!rows.length) return 0;
  const r = await prisma.trackEvent.createMany({
    data: rows.map(e => ({
      name: e.name,
      visitorId: e.visitorId,
      sessionId: e.sessionId,
      userId: e.userId,
      path: e.path,
      referrer: e.referrer,
      src: e.attribution.src,
      utmSource: e.attribution.utmSource,
      utmMedium: e.attribution.utmMedium,
      utmCampaign: e.attribution.utmCampaign,
      device: e.device,
      country: e.country,
      props: e.props ?? undefined,
      ...(e.at ? { createdAt: e.at } : {}),
    })),
  });
  return r.count;
}

type RequestContext = { vid: string | null; sid: string | null; attr: Attribution; device: string | null; country: string | null };

/** Reads the tracking cookies (and device / country) of the current request, if there is one. */
async function requestContext(): Promise<RequestContext> {
  try {
    const { cookies, headers } = await import('next/headers');
    const jar = await cookies();
    const h = await headers();
    const vid = jar.get(VISITOR_COOKIE)?.value;
    const sid = jar.get(SESSION_COOKIE)?.value;
    const ua = h.get('user-agent');
    return {
      vid: isTrackId(vid) ? vid : null,
      sid: isTrackId(sid) ? sid : null,
      attr: decodeAttribution(jar.get(ATTRIBUTION_COOKIE)?.value),
      // A server-to-server caller (the payment IPN) is not the visitor's device.
      device: vid && ua ? deviceClass(ua) : null,
      country: vid ? countryFromHeaders(n => h.get(n)) : null,
    };
  } catch {
    // Outside a request (the sweep, a script): no cookies.
    return { vid: null, sid: null, attr: EMPTY_ATTRIBUTION, device: null, country: null };
  }
}

/**
 * Record an outcome the server knows for certain. Inside a browser request the
 * visitor / session cookies tie it to the anonymous journey; outside one (the
 * NOWPayments IPN, the reconciler) the user's latest tracked visitor is
 * borrowed, so the funnel still joins up. Fire-and-forget: never throws.
 */
export async function trackServerEvent(
  name: ServerEventName,
  opts: { userId: string; path?: string; props?: Record<string, unknown> },
): Promise<void> {
  try {
    const c = await requestContext();
    let { vid, sid, device, country } = c;
    let attr = c.attr;
    if (!vid || !sid) {
      const last = await prisma.trackEvent.findFirst({
        where: { userId: opts.userId },
        orderBy: { createdAt: 'desc' },
        select: { visitorId: true, sessionId: true, src: true, utmSource: true, utmMedium: true, utmCampaign: true, device: true, country: true },
      });
      vid = vid ?? last?.visitorId ?? `u:${opts.userId}`;
      sid = sid ?? last?.sessionId ?? `u:${opts.userId}`;
      if (last && !attr.src && !attr.utmSource) {
        attr = { src: last.src, utmSource: last.utmSource, utmMedium: last.utmMedium, utmCampaign: last.utmCampaign };
      }
      device = device ?? last?.device ?? null;
      country = country ?? last?.country ?? null;
    }
    await insertTrackRows([{
      name, visitorId: vid, sessionId: sid, userId: opts.userId,
      path: opts.path ?? '(server)', referrer: null, attribution: attr,
      device, country, props: sanitizeProps(opts.props),
    }]);
  } catch (err) {
    console.error(`[track] ${name} not recorded`, err);
  }
}

/** Delete events past the retention window, oldest first, in bounded batches. */
export async function purgeOldTrackEvents(now: number, retentionDays: number, batch: number): Promise<number> {
  const cutoff = new Date(now - retentionDays * 86_400_000);
  const n = await prisma.$executeRaw`
    DELETE FROM track_events WHERE id IN (
      SELECT id FROM track_events WHERE "createdAt" < ${cutoff} ORDER BY "createdAt" LIMIT ${batch}
    )`;
  return Number(n);
}
