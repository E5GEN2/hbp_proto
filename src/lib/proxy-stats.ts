// "Data 30D" and "Uptime 30D" for a set of proxies, read from the stored day
// rows (proxy_traffic_days, proxy_probe_days). Server only; no provider call.
import { prisma } from './prisma';
import { statsSince, NO_STATS, type Stats30 } from './proxy-stats-rules';

export async function proxyStats30(ids: string[], now = new Date()): Promise<Map<string, Stats30>> {
  const out = new Map<string, Stats30>();
  if (ids.length === 0) return out;
  const since = statsSince(now);
  const [state, traffic, probes] = await Promise.all([
    prisma.proxy.findMany({ where: { id: { in: ids } }, select: { id: true, trafficSyncedAt: true, trafficError: true } }),
    prisma.proxyTrafficDay.groupBy({ by: ['proxyId'], where: { proxyId: { in: ids }, day: { gte: since } }, _sum: { bytesIn: true, bytesOut: true } }),
    prisma.proxyProbeDay.groupBy({ by: ['proxyId'], where: { proxyId: { in: ids }, day: { gte: since }, checks: { gt: 0 } }, _sum: { checks: true, ok: true }, _min: { day: true } }),
  ]);
  for (const p of state) {
    // A proxy that was read at least once and has no row in the window used
    // no traffic: that is 0, not "no data".
    out.set(p.id, { ...NO_STATS, trafficSyncedAt: p.trafficSyncedAt, trafficError: p.trafficError, ...(p.trafficSyncedAt ? { bytesIn: 0n, bytesOut: 0n } : {}) });
  }
  for (const t of traffic) {
    const s = out.get(t.proxyId);
    if (s && s.trafficSyncedAt) { s.bytesIn = t._sum.bytesIn ?? 0n; s.bytesOut = t._sum.bytesOut ?? 0n; }
  }
  for (const r of probes) {
    const s = out.get(r.proxyId);
    if (s) { s.checks = r._sum.checks ?? 0; s.ok = r._sum.ok ?? 0; s.uptimeSince = r._min.day; }
  }
  return out;
}
