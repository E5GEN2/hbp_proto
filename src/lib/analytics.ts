// Admin → Analytics: read-side queries over track_events.
//
// A "person" is a visitor cookie, merged with every other visitor cookie of
// the same signed-in user (phone + laptop count once once they log in). A
// person's acquisition tag is the FIRST src seen on any of their events in the
// selected range (the Telegram bot links carry src=tg:<ad-key>).
import { Prisma } from '@/generated/prisma/client';
import { prisma } from './prisma';
import { isTelegramSrc } from './track-events';

// ── Range + filter (pure) ───────────────────────────────────────────────────
export const RANGE_PRESETS = [
  { v: '1d', l: '24 hours', days: 1 },
  { v: '7d', l: '7 days', days: 7 },
  { v: '30d', l: '30 days', days: 30 },
  { v: '90d', l: '90 days', days: 90 },
  { v: '180d', l: '180 days', days: 180 },
] as const;

export type AnalyticsRange = { from: Date; to: Date; preset: string | null };

const DAY = 86_400_000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** ?range=7d, or ?from=YYYY-MM-DD&to=YYYY-MM-DD (UTC, `to` inclusive). Default 7 days. */
export function parseRange(sp: { range?: string; from?: string; to?: string }, now = Date.now()): AnalyticsRange {
  if (sp.from && ISO_DAY.test(sp.from)) {
    const from = new Date(`${sp.from}T00:00:00Z`);
    const toDay = sp.to && ISO_DAY.test(sp.to) ? new Date(`${sp.to}T00:00:00Z`) : new Date(now);
    const to = new Date(Date.UTC(toDay.getUTCFullYear(), toDay.getUTCMonth(), toDay.getUTCDate()) + DAY);
    if (!Number.isNaN(from.getTime()) && !Number.isNaN(to.getTime()) && from < to) {
      return { from, to: new Date(Math.min(to.getTime(), now + DAY)), preset: null };
    }
  }
  const p = RANGE_PRESETS.find(r => r.v === sp.range) ?? RANGE_PRESETS[1];
  return { from: new Date(now - p.days * DAY), to: new Date(now + 60_000), preset: p.v };
}

/**
 * Acquisition filter: '' all · 'tg' Telegram bot (src starts with "tg") ·
 * 'other' tagged but not Telegram · 'direct' no tag · anything else = exact tag.
 */
export function matchesSrcFilter(filter: string, src: string | null): boolean {
  if (!filter) return true;
  if (filter === 'tg') return isTelegramSrc(src);
  if (filter === 'direct') return !src;
  if (filter === 'other') return !!src && !isTelegramSrc(src);
  return src === filter;
}

export type SrcBucket = 'telegram' | 'other' | 'direct';
export const srcBucket = (src: string | null): SrcBucket => (!src ? 'direct' : isTelegramSrc(src) ? 'telegram' : 'other');

// ── Funnel ──────────────────────────────────────────────────────────────────
export const FUNNEL_STEPS = [
  { key: 'visitors', label: 'Visited the site' },
  { key: 'landing', label: 'Saw the landing page' },
  { key: 'register', label: 'Opened sign-up' },
  { key: 'signup', label: 'Created an account' },
  { key: 'verified', label: 'Verified email' },
  { key: 'checkout', label: 'Opened checkout' },
  { key: 'placed', label: 'Placed a payment' },
  { key: 'paid', label: 'Paid' },
] as const;
export type FunnelKey = (typeof FUNNEL_STEPS)[number]['key'];
/**
 * Funnel step counts (distinct people) plus the media-buying figures:
 * trials = people who started a trial, purchases = confirmed payments (orders
 * and renewals, not balance top-ups), revenue = their USD total.
 */
export type FunnelCounts = Record<FunnelKey, number> & { trials: number; purchases: number; revenue: number };
export type SrcRow = { src: string | null } & FunnelCounts;
const SUM_KEYS = [...FUNNEL_STEPS.map(s => s.key), 'trials', 'purchases', 'revenue'] as const;

export const emptyFunnel = (): FunnelCounts => ({ visitors: 0, landing: 0, register: 0, signup: 0, verified: 0, checkout: 0, placed: 0, paid: 0, trials: 0, purchases: 0, revenue: 0 });

const addInto = (out: FunnelCounts, r: FunnelCounts) => {
  for (const k of SUM_KEYS) out[k] += Number(r[k]) || 0;
  out.revenue = Math.round(out.revenue * 100) / 100;
};

/** Sums per-src rows into one funnel. Exact: each person has exactly one src row. */
export function sumFunnel(rows: SrcRow[], filter = ''): FunnelCounts {
  const out = emptyFunnel();
  for (const r of rows) if (matchesSrcFilter(filter, r.src)) addInto(out, r);
  return out;
}

/** Share of persons / sign-ups / paid by acquisition bucket. */
export function bucketShares(rows: SrcRow[]) {
  const by: Record<SrcBucket, FunnelCounts> = { telegram: emptyFunnel(), other: emptyFunnel(), direct: emptyFunnel() };
  for (const r of rows) addInto(by[srcBucket(r.src)], r);
  return by;
}

/** Revenue per visitor / per paying user, rounded to cents (0 when nothing to divide). */
export const perHead = (amount: number, n: number) => (n > 0 ? Math.round((amount / n) * 100) / 100 : 0);

/** The optimizer's JSON row for one src tag. */
export function summaryRow(r: SrcRow) {
  return {
    src: r.src,
    visitors: r.visitors,
    signups: r.signup,
    verified: r.verified,
    checkouts: r.checkout,
    trials: r.trials,
    purchasers: r.paid,
    purchases: r.purchases,
    revenueUsd: Math.round((Number(r.revenue) || 0) * 100) / 100,
    signupRate: pct(r.signup, r.visitors),
    purchaseRate: pct(r.paid, r.visitors),
    revenuePerVisitorUsd: perHead(Number(r.revenue) || 0, r.visitors),
  };
}

export const pct = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 1000) / 10 : 0);

// ── SQL ─────────────────────────────────────────────────────────────────────
// Events in range, each tagged with its person key.
function evCte(r: AnalyticsRange) {
  return Prisma.sql`
    vmap AS (
      SELECT "visitorId", max("userId") AS uid
      FROM track_events WHERE "userId" IS NOT NULL GROUP BY "visitorId"
    ),
    ev AS (
      SELECT e.*, COALESCE(m.uid, e."visitorId") AS person
      FROM track_events e LEFT JOIN vmap m ON m."visitorId" = e."visitorId"
      WHERE e."createdAt" >= ${r.from} AND e."createdAt" < ${r.to}
    ),
    per AS (
      SELECT person, (array_agg(src ORDER BY "createdAt") FILTER (WHERE src IS NOT NULL))[1] AS src
      FROM ev GROUP BY person
    )`;
}

function srcWhere(filter: string) {
  if (!filter) return Prisma.sql`TRUE`;
  if (filter === 'tg') return Prisma.sql`per.src LIKE 'tg%'`;
  if (filter === 'direct') return Prisma.sql`per.src IS NULL`;
  if (filter === 'other') return Prisma.sql`per.src IS NOT NULL AND per.src NOT LIKE 'tg%'`;
  return Prisma.sql`per.src = ${filter}`;
}

// USD of a purchase event: `usd` (since the tracking follow-up), else the
// older `amount` (also USD). Only JSON numbers are read.
const USD = Prisma.sql`(CASE
  WHEN jsonb_typeof(ev.props->'usd') = 'number' THEN (ev.props->>'usd')::numeric
  WHEN jsonb_typeof(ev.props->'amount') = 'number' THEN (ev.props->>'amount')::numeric
  ELSE 0 END)`;

const STEP_SQL = Prisma.sql`
  count(DISTINCT ev.person)::int AS visitors,
  count(DISTINCT ev.person) FILTER (WHERE ev.name = 'page_view' AND ev.path = '/')::int AS landing,
  count(DISTINCT ev.person) FILTER (WHERE (ev.name = 'page_view' AND ev.path = '/register') OR ev.name IN ('register_started', 'register_submitted'))::int AS register,
  count(DISTINCT ev.person) FILTER (WHERE ev.name = 'register_submitted')::int AS signup,
  count(DISTINCT ev.person) FILTER (WHERE ev.name = 'email_verified')::int AS verified,
  count(DISTINCT ev.person) FILTER (WHERE ev.name = 'checkout_opened' OR (ev.name = 'page_view' AND ev.path = '/checkout'))::int AS checkout,
  count(DISTINCT ev.person) FILTER (WHERE ev.name = 'payment_placed')::int AS placed,
  count(DISTINCT ev.person) FILTER (WHERE ev.name = 'payment_confirmed' AND COALESCE(ev.props->>'kind', '') <> 'deposit')::int AS paid,
  count(DISTINCT ev.person) FILTER (WHERE ev.name = 'trial_started')::int AS trials,
  count(*) FILTER (WHERE ev.name = 'payment_confirmed' AND COALESCE(ev.props->>'kind', '') <> 'deposit')::int AS purchases,
  COALESCE(sum(${USD}) FILTER (WHERE ev.name = 'payment_confirmed' AND COALESCE(ev.props->>'kind', '') <> 'deposit'), 0)::float AS revenue`;

/** Funnel counts per acquisition tag (all tags; filter/sum in JS). */
export async function funnelBySrc(r: AnalyticsRange): Promise<SrcRow[]> {
  return prisma.$queryRaw<SrcRow[]>`
    WITH ${evCte(r)}
    SELECT per.src, ${STEP_SQL}
    FROM ev JOIN per USING (person)
    GROUP BY per.src
    ORDER BY visitors DESC`;
}

export type PageRow = { path: string; views: number; visitors: number; entries: number; exits: number; bounces: number; medianSec: number | null };

/** Top pages: views, entries, exits (last page of a session), bounces, median time on page. */
export async function topPages(r: AnalyticsRange, filter: string, limit = 30): Promise<PageRow[]> {
  return prisma.$queryRaw<PageRow[]>`
    WITH ${evCte(r)},
    pv AS (
      SELECT ev.person, ev.path, ev."createdAt",
        lead(ev."createdAt") OVER (PARTITION BY ev."sessionId" ORDER BY ev."createdAt") AS nxt,
        row_number() OVER (PARTITION BY ev."sessionId" ORDER BY ev."createdAt") AS rn,
        count(*) OVER (PARTITION BY ev."sessionId") AS cnt
      FROM ev JOIN per USING (person)
      WHERE ev.name = 'page_view' AND ${srcWhere(filter)}
    )
    SELECT path,
      count(*)::int AS views,
      count(DISTINCT person)::int AS visitors,
      count(*) FILTER (WHERE rn = 1)::int AS entries,
      count(*) FILTER (WHERE nxt IS NULL)::int AS exits,
      count(*) FILTER (WHERE cnt = 1)::int AS bounces,
      (percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (nxt - "createdAt")))
        FILTER (WHERE nxt IS NOT NULL AND nxt - "createdAt" < interval '30 minutes'))::float AS "medianSec"
    FROM pv GROUP BY path ORDER BY views DESC LIMIT ${limit}`;
}

export type DayRow = { day: Date; visitors: number; signup: number; paid: number };

export async function dailySeries(r: AnalyticsRange, filter: string): Promise<DayRow[]> {
  return prisma.$queryRaw<DayRow[]>`
    WITH ${evCte(r)}
    SELECT date_trunc('day', ev."createdAt") AS day,
      count(DISTINCT ev.person)::int AS visitors,
      count(DISTINCT ev.person) FILTER (WHERE ev.name = 'register_submitted')::int AS signup,
      count(DISTINCT ev.person) FILTER (WHERE ev.name = 'payment_confirmed' AND COALESCE(ev.props->>'kind', '') <> 'deposit')::int AS paid
    FROM ev JOIN per USING (person)
    WHERE ${srcWhere(filter)}
    GROUP BY 1 ORDER BY 1`;
}

export type ErrorRow = { message: string | null; path: string; count: number; people: number; lastAt: Date };

export async function topErrors(r: AnalyticsRange, filter: string, limit = 15): Promise<ErrorRow[]> {
  return prisma.$queryRaw<ErrorRow[]>`
    WITH ${evCte(r)}
    SELECT ev.props->>'message' AS message, ev.path, count(*)::int AS count,
      count(DISTINCT ev.person)::int AS people, max(ev."createdAt") AS "lastAt"
    FROM ev JOIN per USING (person)
    WHERE ev.name = 'error_shown' AND ${srcWhere(filter)}
    GROUP BY 1, 2 ORDER BY count DESC LIMIT ${limit}`;
}

export type PersonRow = {
  person: string; src: string | null; userId: string | null; firstAt: Date; lastAt: Date;
  events: number; views: number; device: string | null; country: string | null;
  signedUp: boolean; paid: boolean; lastPath: string | null;
};

export async function recentPeople(r: AnalyticsRange, filter: string, limit = 50): Promise<PersonRow[]> {
  return prisma.$queryRaw<PersonRow[]>`
    WITH ${evCte(r)}
    SELECT ev.person, per.src, max(ev."userId") AS "userId",
      min(ev."createdAt") AS "firstAt", max(ev."createdAt") AS "lastAt",
      count(*)::int AS events, count(*) FILTER (WHERE ev.name = 'page_view')::int AS views,
      (array_agg(ev.device ORDER BY ev."createdAt" DESC) FILTER (WHERE ev.device IS NOT NULL))[1] AS device,
      (array_agg(ev.country ORDER BY ev."createdAt" DESC) FILTER (WHERE ev.country IS NOT NULL))[1] AS country,
      bool_or(ev.name = 'register_submitted') AS "signedUp",
      bool_or(ev.name = 'payment_confirmed') AS paid,
      (array_agg(ev.path ORDER BY ev."createdAt" DESC) FILTER (WHERE ev.name = 'page_view'))[1] AS "lastPath"
    FROM ev JOIN per USING (person)
    WHERE ${srcWhere(filter)}
    GROUP BY ev.person, per.src ORDER BY "lastAt" DESC LIMIT ${limit}`;
}

// ── Sections + clicks ───────────────────────────────────────────────────────
// Per person: when they first signed up / paid in range — "converted after"
// means after they first saw the section / made the click.
const CONV_CTE = Prisma.sql`
    conv AS (
      SELECT person,
        min("createdAt") FILTER (WHERE name = 'register_submitted') AS su_at,
        min("createdAt") FILTER (WHERE name = 'payment_confirmed' AND COALESCE(props->>'kind', '') <> 'deposit') AS paid_at
      FROM ev GROUP BY person
    )`;

export type SectionRow = { section: string; views: number; people: number; avgSec: number | null; clicks: number; signedAfter: number; paidAfter: number };

/** Each section: views, people, average seconds in view per view, clicks inside, and who converted after seeing it. */
export async function sectionStats(r: AnalyticsRange, filter: string, limit = 40): Promise<SectionRow[]> {
  return prisma.$queryRaw<SectionRow[]>`
    WITH ${evCte(r)}, ${CONV_CTE},
    sv AS (
      SELECT ev.person, ev.props->>'section' AS section, min(ev."createdAt") AS first_at, count(*) AS n
      FROM ev JOIN per USING (person)
      WHERE ev.name = 'section_view' AND ev.props->>'section' IS NOT NULL AND ${srcWhere(filter)}
      GROUP BY 1, 2
    ),
    st AS (
      SELECT ev.props->>'section' AS section,
        -- Only seconds within one day are added (the comparison is on numeric,
        -- which cannot overflow), so forged rows cannot fail or bend the sum.
        sum(CASE WHEN jsonb_typeof(ev.props->'seconds') = 'number' AND (ev.props->'seconds')::numeric BETWEEN 0 AND 86400
                 THEN (ev.props->>'seconds')::float ELSE 0 END) AS secs
      FROM ev JOIN per USING (person)
      WHERE ev.name = 'section_time' AND ${srcWhere(filter)}
      GROUP BY 1
    ),
    ck AS (
      SELECT ev.props->>'section' AS section, count(*) AS clicks
      FROM ev JOIN per USING (person)
      WHERE ev.name IN ('click', 'cta_click') AND ${srcWhere(filter)}
      GROUP BY 1
    )
    SELECT sv.section,
      sum(sv.n)::int AS views,
      count(*)::int AS people,
      (max(st.secs) / NULLIF(sum(sv.n), 0))::float AS "avgSec",
      COALESCE(max(ck.clicks), 0)::int AS clicks,
      count(*) FILTER (WHERE conv.su_at >= sv.first_at)::int AS "signedAfter",
      count(*) FILTER (WHERE conv.paid_at >= sv.first_at)::int AS "paidAfter"
    FROM sv LEFT JOIN conv USING (person) LEFT JOIN st USING (section) LEFT JOIN ck USING (section)
    GROUP BY sv.section ORDER BY people DESC LIMIT ${limit}`;
}

export type ClickRow = { label: string; href: string; section: string; clicks: number; people: number; signedAfter: number; paidAfter: number };

/** Top clicked elements (label + href + section), with click → sign-up → paid. */
export async function clickStats(r: AnalyticsRange, filter: string, limit = 40): Promise<ClickRow[]> {
  return prisma.$queryRaw<ClickRow[]>`
    WITH ${evCte(r)}, ${CONV_CTE},
    ck AS (
      SELECT ev.person,
        COALESCE(ev.props->>'label', '') AS label,
        COALESCE(ev.props->>'href', '') AS href,
        COALESCE(ev.props->>'section', ev.props->>'where', '') AS section,
        min(ev."createdAt") AS first_at, count(*) AS n
      FROM ev JOIN per USING (person)
      WHERE ev.name IN ('click', 'cta_click') AND ${srcWhere(filter)}
      GROUP BY 1, 2, 3, 4
    )
    SELECT label, href, section,
      sum(n)::int AS clicks,
      count(*)::int AS people,
      count(*) FILTER (WHERE conv.su_at >= ck.first_at)::int AS "signedAfter",
      count(*) FILTER (WHERE conv.paid_at >= ck.first_at)::int AS "paidAfter"
    FROM ck LEFT JOIN conv USING (person)
    GROUP BY 1, 2, 3 ORDER BY clicks DESC LIMIT ${limit}`;
}

export type ScrollRow = { depth: number; people: number };

/** People who reached each scroll mark on the landing page. */
export async function landingScroll(r: AnalyticsRange, filter: string): Promise<ScrollRow[]> {
  return prisma.$queryRaw<ScrollRow[]>`
    WITH ${evCte(r)}
    SELECT (ev.props->>'depth')::int AS depth, count(DISTINCT ev.person)::int AS people
    FROM ev JOIN per USING (person)
    WHERE ev.name = 'scroll_depth' AND ev.path = '/'
      -- Only the four real marks: the text is compared BEFORE the cast, so a
      -- forged event with a fraction or a huge number cannot fail the query.
      AND (ev.props->>'depth') IN ('25', '50', '75', '100') AND ${srcWhere(filter)}
    GROUP BY 1 ORDER BY 1`;
}

// ── Timeline ────────────────────────────────────────────────────────────────
const USER_ID = /^(USR|ADM)-[A-Za-z0-9]+$/;
export const isUserKey = (k: string) => USER_ID.test(k);

/** Every event of one person: a user id (all their visitor cookies) or a visitor id. */
export async function personTimeline(key: string, limit = 500) {
  const k = key.trim().slice(0, 80);
  if (!k) return { userId: null as string | null, visitorIds: [] as string[], events: [] };
  let userId: string | null = null;
  let visitorIds: string[];
  if (isUserKey(k)) {
    userId = k;
    const vs = await prisma.trackEvent.findMany({ where: { userId: k }, distinct: ['visitorId'], select: { visitorId: true } });
    visitorIds = vs.map(v => v.visitorId);
  } else {
    const u = await prisma.trackEvent.findFirst({ where: { visitorId: k, userId: { not: null } }, select: { userId: true } });
    userId = u?.userId ?? null;
    if (userId) {
      const vs = await prisma.trackEvent.findMany({ where: { userId }, distinct: ['visitorId'], select: { visitorId: true } });
      visitorIds = Array.from(new Set([k, ...vs.map(v => v.visitorId)]));
    } else visitorIds = [k];
  }
  const events = await prisma.trackEvent.findMany({
    where: { OR: [{ visitorId: { in: visitorIds } }, ...(userId ? [{ userId }] : [])] },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });
  return { userId, visitorIds, events };
}
