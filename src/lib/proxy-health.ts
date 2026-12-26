// Proxy health check — storing results, the background run, the alert lists.
// Server only. The request itself is lib/proxy-probe; the rules are
// lib/probe-rules. A result never changes `status` or `health`: those stay
// the operators' decisions (owner decision 2026-12-26).
import { prisma } from './prisma';
import { probeProxy } from './proxy-probe';
import { probeColumns, nextProbeRun, mapPool, PROBE_ALERT_FAILS, PROBE_ALERT_STATUSES, probeSummary, type ProbeResult, type ProbeSource } from './probe-rules';

const TARGET = { id: true, ip: true, port: true, username: true, password: true, status: true, probeFails: true } as const;
type TargetRow = { id: string; ip: string; port: number; username: string; password: string; status: string; probeFails: number };

/** Stores one result. Returns false when the proxy changed while the request
 *  was out (an Edit, a credential reset, another check): the result is about
 *  values that are gone, or the run of failures moved on — nothing is written. */
async function record(p: TargetRow, r: ProbeResult, source: ProbeSource): Promise<boolean> {
  const at = new Date();
  const run = nextProbeRun(p.probeFails, r.ok, source);
  const w = await prisma.proxy.updateMany({
    // Not while a credential reset is open: its password is changing, and
    // the reset keeps its own test results in these columns.
    where: { id: p.id, ip: p.ip, port: p.port, username: p.username, password: p.password, probeFails: p.probeFails, upstreamResetPending: false, whitelist: { none: {} } },
    data: probeColumns(r, at, p.probeFails, source),
  });
  if (w.count === 0) return false;
  // The two moments worth a line in the proxy's own history. Single checks
  // are not logged here: one line per proxy every 5 minutes would bury it.
  if (run.becameDown) {
    await prisma.log.create({ data: { actorId: null, action: 'PROXY.NO_ANSWER', objectType: 'PROXY', objectId: p.id,
      detail: `No answer to ${PROBE_ALERT_FAILS} background health checks in a row · ${probeSummary(r)} · status not changed` } }).catch(() => undefined);
  } else if (run.recovered) {
    await prisma.log.create({ data: { actorId: null, action: 'PROXY.ANSWERS_AGAIN', objectType: 'PROXY', objectId: p.id,
      detail: `Answers health checks again · ${probeSummary(r)}` } }).catch(() => undefined);
  }
  if (source === 'background' && (PROBE_ALERT_STATUSES as readonly string[]).includes(p.status)) {
    // Raw data for "Uptime 30D": one row per proxy and UTC day.
    const day = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
    await prisma.proxyProbeDay.upsert({
      where: { proxyId_day: { proxyId: p.id, day } },
      create: { proxyId: p.id, day, checks: 1, ok: r.ok ? 1 : 0 },
      update: { checks: { increment: 1 }, ...(r.ok ? { ok: { increment: 1 } } : {}) },
    }).catch(() => undefined);
  }
  return true;
}

/** One check started by a person. `null` = no such proxy. */
export async function checkProxy(proxyId: string): Promise<{ result: ProbeResult; stored: boolean; status: string } | null> {
  const p = await prisma.proxy.findUnique({ where: { id: proxyId }, select: TARGET });
  if (!p) return null;
  const result = await probeProxy(p);
  return { result, stored: await record(p, result, 'manual'), status: p.status };
}

/** A proxy whose credentials are being reset is left alone: its password is
 *  changing, and the reset runs its own test before the proxy is sold. */
// Nor a proxy with a client IP whitelist: the provider refuses every address
// that is not on the list, the portal's servers included. No check is sent
// and none is counted, so the whitelist never looks like an outage.
const NOT_IN_RESET = { upstreamResetPending: false, whitelist: { none: {} } } as const;

export type ProbeRun = { checked: number; ok: number; failed: string[]; left: number };

/** Checks proxies, the longest-unchecked first, until `budgetMs` is used.
 *  source 'background' = the sweep (counts toward "N in a row" and uptime);
 *  'manual' = an admin's "Run health check". */
export async function runProxyProbes(source: ProbeSource, opts: { limit?: number; budgetMs?: number; concurrency?: number } = {}): Promise<ProbeRun> {
  const started = Date.now();
  const budget = opts.budgetMs ?? 60_000;
  const limit = opts.limit ?? 120;
  const orderBy = [{ probeAt: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }] as const;
  // Proxies in service first: the run has a time budget, and a faulty or
  // parked proxy that fails slowly must not push a rented one out of it.
  const inService = await prisma.proxy.findMany({ where: { ...NOT_IN_RESET, status: { in: [...PROBE_ALERT_STATUSES] } }, select: TARGET, take: limit, orderBy: [...orderBy] });
  const others = inService.length < limit
    ? await prisma.proxy.findMany({ where: { ...NOT_IN_RESET, status: { notIn: [...PROBE_ALERT_STATUSES] } }, select: TARGET, take: limit - inService.length, orderBy: [...orderBy] })
    : [];
  const rows = [...inService, ...others];
  let checked = 0, ok = 0; const failed: string[] = [];
  await mapPool(rows, opts.concurrency ?? 6, async p => {
    // A check that would start after the budget waits for the next run.
    if (Date.now() - started > budget) return;
    const r = await probeProxy(p);
    if (!(await record(p, r, source))) return;
    checked++;
    if (r.ok) ok++; else failed.push(p.id);
  });
  const total = await prisma.proxy.count({ where: NOT_IN_RESET });
  return { checked, ok, failed: failed.sort(), left: Math.max(0, total - checked) };
}

/** What the operators have not been told yet.
 *  down = in service, past the threshold, no message sent for this run of
 *  failures. back = a message was sent, and the proxy answers again (or left
 *  service: it is no longer their open problem). */
export async function probeAlertLists(): Promise<{ down: { id: string; status: string; orderId: string | null }[]; back: string[]; stale: string[] }> {
  const [down, told, rented] = await Promise.all([
    prisma.proxy.findMany({
      where: { ...NOT_IN_RESET, probeFails: { gte: PROBE_ALERT_FAILS }, probeAlertedAt: null, status: { in: [...PROBE_ALERT_STATUSES] } },
      select: { id: true, status: true, currentOrderId: true }, orderBy: { id: 'asc' },
    }),
    prisma.proxy.findMany({
      where: { probeAlertedAt: { not: null }, OR: [{ probeFails: { lt: PROBE_ALERT_FAILS } }, { status: { notIn: [...PROBE_ALERT_STATUSES] } }, { upstreamResetPending: true }] },
      select: { id: true, probeFails: true, probeOk: true }, orderBy: { id: 'asc' },
    }),
    // Told while it was free, rented afterwards (a check never takes a
    // proxy out of sale), still silent: a client now holds it, so the
    // operators are told again, with the order.
    prisma.assignment.findMany({
      where: { releasedAt: null, proxy: { ...NOT_IN_RESET, status: 'ASSIGNED', probeFails: { gte: PROBE_ALERT_FAILS }, probeAlertedAt: { not: null } } },
      select: { proxyId: true, orderId: true, assignedAt: true, proxy: { select: { probeAlertedAt: true } } }, orderBy: { proxyId: 'asc' },
    }),
  ]);
  const again = rented.filter(a => a.proxy.probeAlertedAt && a.assignedAt > a.proxy.probeAlertedAt).map(a => ({ id: a.proxyId, status: 'ASSIGNED', orderId: a.orderId }));
  return {
    down: [...down.map(d => ({ id: d.id, status: d.status, orderId: d.currentOrderId })), ...again].sort((a, b) => a.id.localeCompare(b.id)),
    // "Answers again" is said only when it does; a proxy that just left
    // service gets its marker cleared without a message.
    back: told.filter(t => t.probeFails === 0 && t.probeOk === true).map(t => t.id),
    stale: told.filter(t => !(t.probeFails === 0 && t.probeOk === true)).map(t => t.id),
  };
}

/** After the message was delivered (or, for `stale`, with no message). */
export async function markProbeAlerts(downIds: string[], clearIds: string[]): Promise<void> {
  if (downIds.length) await prisma.proxy.updateMany({ where: { id: { in: downIds }, probeFails: { gte: PROBE_ALERT_FAILS } }, data: { probeAlertedAt: new Date() } });
  if (clearIds.length) await prisma.proxy.updateMany({ where: { id: { in: clearIds } }, data: { probeAlertedAt: null } });
}
