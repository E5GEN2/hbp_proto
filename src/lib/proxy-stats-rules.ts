// "Data 30D" and "Uptime 30D" of a proxy: the pure rules. No database, no
// network — tested in scripts/test-proxy-stats.ts.
//
// Uptime 30D = the share of background health checks that got an answer
// (proxy_probe_days; one check about every 5 minutes while the proxy is in
// service). Data 30D = the traffic the provider reports for the phone behind
// the proxy (proxy_traffic_days). Both cover the last 30 UTC days, today
// included, and both show "—" when there is no measurement: a number is
// never invented.

export const STATS_DAYS = 30;
const DAY_MS = 86_400_000;

/** Midnight UTC of the day `d` is in. */
export function utcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** First day of the 30-day window that ends today. */
export function statsSince(now: Date): Date {
  return new Date(utcDay(now).getTime() - (STATS_DAYS - 1) * DAY_MS);
}

// ── Traffic read from the provider ─────────────────────────────────────────

/** A good read is repeated after this long. */
export const TRAFFIC_REFRESH_MS = 60 * 60_000;
/** A failed read is not repeated sooner than this. */
export const TRAFFIC_RETRY_MS = 15 * 60_000;
/** A refresh reads today and this many days before it: a finished day gets
 *  its final value even when the reads of one evening failed. */
export const TRAFFIC_REFRESH_BACK_DAYS = 2;
/** Day rows older than this are deleted. */
export const TRAFFIC_KEEP_DAYS = 45;
/** The data is "old" when the last good read is older than this. */
export const TRAFFIC_STALE_MS = 6 * 60 * 60_000;

export type TrafficState = { trafficSyncedAt: Date | null; trafficBackfilledAt: Date | null; trafficTriedAt: Date | null };

/** What the proxy needs now: the first full read of the window ('backfill'),
 *  a short read of the last days ('refresh'), or nothing. */
export function trafficDue(p: TrafficState, now: number): 'backfill' | 'refresh' | null {
  const good = p.trafficSyncedAt?.getTime() ?? 0;
  const tried = p.trafficTriedAt?.getTime() ?? 0;
  // The last attempt failed (or is still running): wait before the next one.
  if (tried > good && now - tried < TRAFFIC_RETRY_MS) return null;
  if (!p.trafficBackfilledAt) return 'backfill';
  // The last good read is older than the days a short read covers: days in
  // between would stay half-read or missing, so the whole window is read again.
  if (utcDay(new Date(good)).getTime() < utcDay(new Date(now)).getTime() - TRAFFIC_REFRESH_BACK_DAYS * DAY_MS) return 'backfill';
  return now - good >= TRAFFIC_REFRESH_MS ? 'refresh' : null;
}

/** The time range of one read. It always starts at a UTC midnight: the
 *  provider cuts a day at `from`, and half a day must never overwrite a
 *  whole one. */
export function trafficWindow(kind: 'backfill' | 'refresh', now: Date): { from: Date; to: Date } {
  const back = kind === 'backfill' ? STATS_DAYS : TRAFFIC_REFRESH_BACK_DAYS;
  return { from: new Date(utcDay(now).getTime() - back * DAY_MS), to: now };
}

export type TrafficDay = { day: Date; bytesIn: bigint; bytesOut: bigint };

function bytes(v: unknown): bigint | null {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? BigInt(Math.trunc(v)) : null;
  if (typeof v === 'string' && /^\d{1,30}$/.test(v)) return BigInt(v);
  return null;
}

/** The provider's rows → one entry per UTC day inside [from, to]. A row is
 *  one day of one phone (`fromTimestamp` … `toTimestamp`, measured live
 *  2026-12-26; the documented `bucket` is accepted too). Rows of the same day
 *  are added. A row that cannot be read is dropped, never guessed.
 *  null = the answer is not a row list at all. */
export function parseTrafficRows(rows: unknown, from: Date, to: Date): TrafficDay[] | null {
  if (!Array.isArray(rows)) return null;
  const first = utcDay(from).getTime(), last = utcDay(to).getTime();
  const byDay = new Map<number, TrafficDay>();
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const x = r as Record<string, unknown>;
    const stamp = typeof x.fromTimestamp === 'string' ? x.fromTimestamp : typeof x.bucket === 'string' ? x.bucket : null;
    const at = stamp ? new Date(stamp) : null;
    const i = bytes(x.bytesIn), o = bytes(x.bytesOut);
    if (!at || Number.isNaN(at.getTime()) || i === null || o === null) continue;
    // A row that runs over a midnight is not one day: its bytes cannot be
    // put on a day.
    if (typeof x.toTimestamp === 'string') {
      const end = new Date(x.toTimestamp);
      if (Number.isNaN(end.getTime()) || utcDay(end).getTime() !== utcDay(at).getTime()) continue;
    }
    const day = utcDay(at).getTime();
    if (day < first || day > last) continue;
    const e = byDay.get(day);
    if (e) { e.bytesIn += i; e.bytesOut += o; }
    else byDay.set(day, { day: new Date(day), bytesIn: i, bytesOut: o });
  }
  return [...byDay.values()].sort((a, b) => a.day.getTime() - b.day.getTime());
}

// ── What the admin sees ────────────────────────────────────────────────────

/** Bytes as text: "1.43 TB", "182 GB", "9.2 GB", "512 MB", "0 MB". Decimal units (1 GB = 10^9
 *  bytes), the way traffic is sold. */
export function formatBytes(n: bigint): string {
  const v = Number(n);
  if (Math.round(v / 1e9) >= 1000) return `${(v / 1e12).toFixed(2)} TB`;
  if (v >= 99.95e9) return `${Math.round(v / 1e9)} GB`;
  if (Math.round(v / 1e6) >= 1000) return `${(v / 1e9).toFixed(1)} GB`;
  return `${Math.round(v / 1e6)} MB`;
}

export type Stats30 = {
  /** null = no traffic was ever read for this proxy. */
  bytesIn: bigint | null; bytesOut: bigint | null;
  trafficSyncedAt: Date | null; trafficError: string | null;
  /** Background health checks in the window, and how many got an answer. */
  checks: number; ok: number;
  /** First day in the window that has a check. */
  uptimeSince: Date | null;
};

export const NO_STATS: Stats30 = { bytesIn: null, bytesOut: null, trafficSyncedAt: null, trafficError: null, checks: 0, ok: 0, uptimeSince: null };

/** Percent with one decimal, rounded DOWN: 99.96 % shows as 99.9 %, and
 *  "100%" means every check answered. null = no check in the window. */
export function uptimePct(ok: number, checks: number): number | null {
  if (!(checks > 0)) return null;
  return Math.floor(Math.max(0, Math.min(ok, checks)) / checks * 1000) / 10;
}

const dayText = (d: Date) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const stampText = (d: Date) => `${dayText(d)}, ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`;

export type StatsCell = { text: string; tip: string; tone: 'ok' | 'warn' | 'bad' | 'none' };

export const UPTIME_HELP = 'Share of the background health checks (one about every 5 minutes while the proxy is in service) that got an answer through the proxy in the last 30 days.';
export const DATA_HELP = 'Traffic of the phone behind this proxy in the last 30 days, both directions, as the provider reports it for the whole phone. Read about once an hour.';

export function uptimeCell(s: Stats30, now: Date): StatsCell {
  const pct = uptimePct(s.ok, s.checks);
  if (pct === null) return { text: '—', tip: 'No background health check in the last 30 days', tone: 'none' };
  const days = s.uptimeSince ? Math.round((utcDay(now).getTime() - s.uptimeSince.getTime()) / DAY_MS) + 1 : STATS_DAYS;
  const span = s.uptimeSince && days < STATS_DAYS ? ` · measured since ${dayText(s.uptimeSince)} (${days} ${days === 1 ? 'day' : 'days'})` : '';
  return {
    text: `${pct % 1 === 0 ? pct.toFixed(0) : pct.toFixed(1)}%`,
    tip: `${s.ok} of ${s.checks} health ${s.checks === 1 ? 'check' : 'checks'} answered${span}`,
    tone: pct >= 99 ? 'ok' : pct >= 95 ? 'warn' : 'bad',
  };
}

export function dataCell(s: Stats30, now: Date): StatsCell {
  if (s.bytesIn === null || s.bytesOut === null || !s.trafficSyncedAt) {
    return { text: '—', tip: s.trafficError ? `No data: ${s.trafficError}` : 'No traffic data from the provider yet', tone: 'none' };
  }
  // The last good read is older than the window: the stored days say nothing
  // about the last 30 days, so no number is shown.
  if (s.trafficSyncedAt.getTime() < statsSince(now).getTime()) {
    return { text: '—', tip: `No data in the last 30 days · last read ${stampText(s.trafficSyncedAt)}${s.trafficError ? `: ${s.trafficError}` : ''}`, tone: 'warn' };
  }
  const old = now.getTime() - s.trafficSyncedAt.getTime() > TRAFFIC_STALE_MS;
  return {
    text: formatBytes(s.bytesIn + s.bytesOut),
    tip: `In ${formatBytes(s.bytesIn)} · out ${formatBytes(s.bytesOut)} · read ${stampText(s.trafficSyncedAt)}${old ? ` · NOT updated since then${s.trafficError ? `: ${s.trafficError}` : ''}` : ''}`,
    tone: old ? 'warn' : 'none',
  };
}
