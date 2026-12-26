// "Data 30D": reads the traffic of each proxy's phone from the provider and
// keeps it per day (proxy_traffic_days). Server only. Called by the sweep.
// The read is slow at the provider (30 days of one phone ≈ 17 s), so it is
// never done while a page renders: pages read the stored rows.
import { prisma } from './prisma';
import * as X from './upstream/xgodo';
import { xgodoRef } from './upstream/reset-rules';
import { trafficDue, trafficWindow, parseTrafficRows, utcDay, TRAFFIC_KEEP_DAYS } from './proxy-stats-rules';

const BACKFILL_TIMEOUT_MS = 40_000;
const REFRESH_TIMEOUT_MS = 12_000;

export type TrafficRun = { read: number; failed: number; left: number };

/** One run: at most ONE first full read (it is the slow one) and as many
 *  short reads as fit in `budgetMs`, the longest-waiting proxy first. One
 *  call at a time: the provider documents no rate limit. Never throws for one
 *  proxy; a provider outage ends the run. */
export async function runTrafficSync(opts: { budgetMs?: number } = {}): Promise<TrafficRun> {
  const out: TrafficRun = { read: 0, failed: 0, left: 0 };
  if (!X.xgodoConfigured()) return out;
  const budgetMs = opts.budgetMs ?? 30_000;
  const started = Date.now();

  const rows = await prisma.proxy.findMany({
    select: { id: true, username: true, rotationUrl: true, trafficSyncedAt: true, trafficBackfilledAt: true, trafficTriedAt: true },
    orderBy: [{ trafficTriedAt: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }],
  });
  const due = rows.filter(p => xgodoRef(p)).map(p => ({ p, kind: trafficDue(p, started) })).filter((x): x is { p: typeof rows[number]; kind: 'backfill' | 'refresh' } => x.kind !== null);
  if (due.length === 0) return out;

  // Which phone is behind each connection, read once per run.
  const phones = new Map((await X.listConnections()).map(c => [c.connectionId, c.deviceId]));
  let backfilled = false;
  for (const { p, kind } of due) {
    if (Date.now() - started > budgetMs) break;
    // The second slow read waits for the next run.
    if (kind === 'backfill' && backfilled) continue;
    const now = new Date();
    // The claim: a second run (another replica) that read the same row
    // changes nothing and skips the proxy.
    const claim = await prisma.proxy.updateMany({ where: { id: p.id, trafficTriedAt: p.trafficTriedAt }, data: { trafficTriedAt: now } });
    if (claim.count === 0) continue;
    const fail = async (message: string) => {
      out.failed++;
      await prisma.proxy.updateMany({ where: { id: p.id }, data: { trafficError: message.slice(0, 200) } }).catch(() => undefined);
    };
    const deviceId = phones.get(p.username);
    if (!deviceId) { await fail(phones.has(p.username) ? 'the connection has no phone at Xgodo' : 'no such connection at Xgodo'); continue; }
    if (kind === 'backfill') backfilled = true;
    const w = trafficWindow(kind, now);
    try {
      const days = parseTrafficRows(await X.deviceBandwidth(deviceId, w.from, w.to, kind === 'backfill' ? BACKFILL_TIMEOUT_MS : REFRESH_TIMEOUT_MS), w.from, w.to);
      if (!days) { await fail('the provider answered without a row list'); continue; }
      await prisma.$transaction([
        ...days.map(d => prisma.proxyTrafficDay.upsert({
          where: { proxyId_day: { proxyId: p.id, day: d.day } },
          create: { proxyId: p.id, day: d.day, bytesIn: d.bytesIn, bytesOut: d.bytesOut },
          update: { bytesIn: d.bytesIn, bytesOut: d.bytesOut },
        })),
        prisma.proxy.update({ where: { id: p.id }, data: { trafficSyncedAt: now, trafficError: null, ...(kind === 'backfill' ? { trafficBackfilledAt: now } : {}) } }),
      ]);
      out.read++;
    } catch (e) {
      const outage = e instanceof X.XgodoError && (e.status === 0 || e.status === 401 || e.status === 429 || e.status >= 500);
      await fail(e instanceof X.XgodoError ? e.message : 'the traffic rows could not be saved');
      // The provider does not answer: the other proxies would fail the same way.
      if (outage) break;
    }
  }
  out.left = Math.max(0, due.length - out.read - out.failed);
  await prisma.proxyTrafficDay.deleteMany({ where: { day: { lt: new Date(utcDay(new Date()).getTime() - TRAFFIC_KEEP_DAYS * 86_400_000) } } }).catch(() => undefined);
  return out;
}
