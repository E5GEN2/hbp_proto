// Client IP whitelist: the writes. Server only.
//
// Order of a change: the portal's row first, the provider after it.
//   add    — the row is stored (under a lock on the proxy row), then the
//            address is added at the provider; a refused add deletes the row.
//   remove — the address is removed at the provider, then the row is deleted.
// So an address never exists at the provider without a row: a release always
// sees the rows, and a proxy that had any always goes through the credential
// reset, which empties the provider's list (lib/upstream/release.ts).
// The sweep (reconcileWhitelists) makes the provider's lists equal to the rows.
import { prisma } from './prisma';
import * as X from './upstream/xgodo';
import { isXgodoLogin } from './upstream/reset-rules';
import { whitelistEntry, whitelistDiff, WHITELIST_MAX, WHITELIST_PROVIDER_LABEL, WHITELIST_COPY } from './whitelist-rules';

/** The sweep leaves a rented proxy's list alone this long after a client change. */
const IN_FLIGHT_MS = 90_000;

const log = (actorId: string | null, action: string, proxyId: string, detail: string) =>
  prisma.log.create({ data: { actorId, action, objectType: 'PROXY', objectId: proxyId, detail } }).catch(() => undefined);
const why = (e: unknown) => e instanceof X.XgodoError ? e.message.slice(0, 160) : 'provider call failed';

/** True when the whitelist of this proxy can be changed at the provider. */
export function whitelistAvailable(p: { username: string; status: string; upstreamResetPending: boolean }): boolean {
  return isXgodoLogin(p.username) && X.xgodoConfigured() && p.status === 'ASSIGNED' && !p.upstreamResetPending;
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
/** Inside a transaction, under a lock on the proxy row: the client's open,
 *  not suspended assignment of this proxy. Throws 'Forbidden' for anybody else. */
async function lockOwned(tx: Tx, proxyId: string, userId: string) {
  await tx.$queryRaw`SELECT "id" FROM "proxies" WHERE "id" = ${proxyId} FOR UPDATE`;
  const a = await tx.assignment.findFirst({
    where: { proxyId, releasedAt: null, order: { clientId: userId, status: { not: 'SUSPENDED' } } },
    select: { id: true, proxy: { select: { id: true, username: true, status: true, upstreamResetPending: true } } },
  });
  if (!a) throw new Error('Forbidden');
  return a;
}

/** After a provider call that failed: is the address on the provider's list?
 *  null = the provider could not be asked. */
async function listedAtProvider(connectionId: string, ip: string): Promise<boolean | null> {
  try { return (await X.listWhitelist(connectionId)).includes(ip); } catch { return null; }
}

export async function addClientWhitelistIp(proxyId: string, userId: string, raw: string): Promise<{ ip: string; first: boolean; pending?: boolean }> {
  const parsed = whitelistEntry(raw);
  // Ownership is answered before the input: a stranger learns nothing.
  const intent = await prisma.$transaction(async tx => {
    const a = await lockOwned(tx, proxyId, userId);
    if (!parsed.ok) throw new Error(parsed.error);
    const ip = parsed.value;
    // Duplicate before the cap: at 25/25 a repeat must say "already listed".
    if (await tx.proxyWhitelist.findUnique({ where: { proxyId_ip: { proxyId, ip } } })) throw new Error(`${ip} is already on the list`);
    const count = await tx.proxyWhitelist.count({ where: { proxyId } });
    if (count >= WHITELIST_MAX) throw new Error(`The list is full (${WHITELIST_MAX}). Remove an address first.`);
    if (!whitelistAvailable(a.proxy)) throw new Error(WHITELIST_COPY.notAvailable);
    const row = await tx.proxyWhitelist.create({ data: { proxyId, ip, addedBy: userId }, select: { id: true } });
    // From the first entry on the portal's servers cannot reach the proxy:
    // the health check stops for it, and an old run of failures is closed.
    await tx.proxy.update({ where: { id: proxyId }, data: {
      whitelistChangedAt: new Date(),
      ...(count === 0 ? { probeAt: null, probeOk: null, probeMs: null, probeIp: null, probeError: null, probeFails: 0, probeAlertedAt: null } : {}),
    } });
    return { ip, rowId: row.id, connectionId: a.proxy.username, first: count === 0 };
  });
  const { ip, rowId, connectionId, first } = intent;

  let applied = true;
  try { await X.addWhitelist(connectionId, ip, WHITELIST_PROVIDER_LABEL); }
  catch (e) {
    // A call that timed out may have been applied: ask the provider.
    const listed = await listedAtProvider(connectionId, ip);
    if (listed === false) {
      await prisma.proxyWhitelist.deleteMany({ where: { id: rowId } });
      await log(userId, 'PROXY.WHITELIST_FAILED', proxyId, `Add ${ip}: ${why(e)} · not on the list at Xgodo · nothing changed`);
      throw new Error(WHITELIST_COPY.busy);
    }
    if (listed === null) {
      await log(userId, 'PROXY.WHITELIST_FAILED', proxyId, `Add ${ip}: ${why(e)} · Xgodo could not be asked for the result · the address stays on the portal's list and the next sweep applies it`);
      return { ip, first, pending: true };
    }
    applied = true;
  }
  // The rental ended while the provider call was open: the release deleted
  // the row and queued the reset. The address must not stay at the provider.
  if (applied && !(await prisma.proxyWhitelist.findUnique({ where: { id: rowId }, select: { id: true } }))) {
    try { await X.removeWhitelist(connectionId, ip); }
    catch (e) { await log(null, 'PROXY.WHITELIST_FAILED', proxyId, `The rental ended while ${ip} was being added, and the address could not be removed at Xgodo again (${why(e)}) · the next sweep removes it`); }
    throw new Error('Forbidden');
  }
  await log(userId, 'PROXY.WHITELIST_ADD', proxyId, `Client added ${ip} · applied at Xgodo${first ? ' · the proxy now accepts only listed addresses' : ''}`);
  return { ip, first };
}

export async function removeClientWhitelistIp(proxyId: string, userId: string, raw: string): Promise<{ last: boolean }> {
  const ip = String(raw).slice(0, 64);
  const a = await prisma.$transaction(async tx => {
    const own = await lockOwned(tx, proxyId, userId);
    const row = await tx.proxyWhitelist.findUnique({ where: { proxyId_ip: { proxyId, ip } }, select: { id: true } });
    if (!row) throw new Error('That address is not on the list'); // stale tab / already removed
    await tx.proxy.update({ where: { id: proxyId }, data: { whitelistChangedAt: new Date() } });
    return { ...own, rowId: row.id };
  });
  // A proxy the provider calls cannot reach has no list there: only the row goes.
  if (isXgodoLogin(a.proxy.username) && X.xgodoConfigured()) {
    try { await X.removeWhitelist(a.proxy.username, ip); }
    catch (e) {
      if ((await listedAtProvider(a.proxy.username, ip)) !== false) {
        await log(userId, 'PROXY.WHITELIST_FAILED', proxyId, `Remove ${ip}: ${why(e)} · nothing changed`);
        throw new Error(WHITELIST_COPY.busy);
      }
    }
  }
  await prisma.proxyWhitelist.deleteMany({ where: { id: a.rowId } }); // the row this call saw, not a newer one
  const left = await prisma.proxyWhitelist.count({ where: { proxyId } });
  await log(userId, 'PROXY.WHITELIST_REMOVE', proxyId, `Client removed ${ip} · applied at Xgodo${left === 0 ? ' · the list is empty: the proxy accepts any address with its password again' : ''}`);
  return { last: left === 0 };
}

/** Empties the provider's list of one proxy. Returns how many entries were
 *  removed. Throws when the provider could not be asked or did not obey.
 *  A connection the account does not have has no list. */
export async function clearProviderWhitelist(username: string): Promise<number> {
  if (!isXgodoLogin(username) || !X.xgodoConfigured()) return 0;
  let ips: string[];
  try { ips = await X.listWhitelist(username); }
  catch (e) {
    // A connection the account does not have has no list. That is decided
    // from the account's connection list, not from the error's status.
    const known = (await X.listConnections()).some(c => c.connectionId === username);
    if (!known) return 0;
    throw e;
  }
  for (const ip of ips) await X.removeWhitelist(username, ip);
  return ips.length;
}

/** Before an admin closes a reset by hand or returns a parked proxy to the
 *  pool: no address of the previous client may stay on the provider's list
 *  (a listed address connects without the password, so a password changed
 *  by hand does not cut it). Refuses when that cannot be made sure. */
export async function requireEmptyProviderWhitelist(proxyId: string, need: 'released' | 'reset'): Promise<void> {
  // Only a proxy nobody holds: for any other state the caller's own checks
  // refuse, and a client's live list must not be touched on the way there.
  const p = await prisma.proxy.findUnique({ where: { id: proxyId }, select: { username: true, status: true, upstreamResetPending: true, _count: { select: { assignments: { where: { releasedAt: null } } } } } });
  if (!p || p._count.assignments > 0) return;
  if (need === 'released' ? p.status !== 'RELEASED' : !p.upstreamResetPending) return;
  // Without the token the portal cannot ask Xgodo at all. Closing a reset by
  // hand is then the admin's manual work, the provider's whitelist included
  // (stated limit; production runs with the token).
  let n: number;
  try { n = await clearProviderWhitelist(p.username); }
  catch (e) { throw new Error(`The previous client's IP whitelist at Xgodo could not be read or removed (${why(e)}). Listed addresses connect without the password, so the proxy cannot be handed on yet. Try again in a minute.`); }
  if (n > 0) await log(null, 'PROXY.WHITELIST_SYNC', proxyId, `${n} whitelist ${n === 1 ? 'entry' : 'entries'} of the previous client removed at Xgodo before the proxy was handed on`);
}

/** An order was suspended: access is withdrawn, so the client's lists go.
 *  The rows were deleted inside the suspension; this removes the provider's
 *  entries at once. A failure is logged — the sweep repeats it. */
export async function clearWhitelistsNow(proxies: { id: string; username: string }[], reason: string): Promise<void> {
  const mine = proxies.filter(p => isXgodoLogin(p.username));
  if (mine.length === 0 || !X.xgodoConfigured()) return;
  // One read tells which proxies have a list at all. The step has one time
  // limit and stops at the first provider failure: the sweep does the rest.
  const until = Date.now() + 20_000;
  let sizes: Map<string, number | undefined>;
  try { sizes = new Map((await X.listConnections()).map(c => [c.connectionId, c.whitelistCount])); }
  catch (e) { await log(null, 'PROXY.WHITELIST_FAILED', mine[0].id, `${reason}: Xgodo could not be asked for the whitelists (${why(e)}) · the next sweep removes them`); return; }
  for (const p of mine) {
    if (!sizes.has(p.username) || sizes.get(p.username) === 0) continue;
    if (Date.now() > until) { await log(null, 'PROXY.WHITELIST_FAILED', p.id, `${reason}: no time left to remove the whitelist at Xgodo · the next sweep removes it`); continue; }
    try { const n = await clearProviderWhitelist(p.username); if (n > 0) await log(null, 'PROXY.WHITELIST_SYNC', p.id, `${reason}: ${n} whitelist ${n === 1 ? 'entry' : 'entries'} removed at Xgodo`); }
    catch (e) { await log(null, 'PROXY.WHITELIST_FAILED', p.id, `${reason}: the whitelist at Xgodo could not be removed (${why(e)}) · the next sweep removes it`); return; }
  }
}

/** Sweep step limits: the provider calls of one run together, and how many
 *  proxies in a row without an answer mean "the provider is down: stop". */
export const WHITELIST_SYNC_BUDGET_MS = 45_000;
export const WHITELIST_SYNC_MAX_FAILS = 2;

export type WhitelistSync = { checked: number; fixed: string[]; cleared: string[]; failed: string[]; waiting: number };

/** Sweep step. Makes the provider's lists equal to the portal's rows:
 *  - a proxy a client holds (open assignment, order not suspended, whatever
 *    the proxy's status): exactly the rows that client stored in this rental (only entries the portal's own rule
 *    accepts are ever added);
 *  - every other proxy (free, parked, faulty, in a reset): an empty list — an
 *    entry left there keeps the previous client connected without a password
 *    and locks the next client out.
 *  Every proxy with an Xgodo login is covered, whatever its rotation link.
 *  One cheap read (the connection list carries each list's size); a list is
 *  read only where the size differs or is not reported. Never throws. */
export async function reconcileWhitelists(opts: { maxFixes?: number; maxReads?: number; now?: Date; budgetMs?: number } = {}): Promise<WhitelistSync> {
  const out: WhitelistSync = { checked: 0, fixed: [], cleared: [], failed: [], waiting: 0 };
  if (!X.xgodoConfigured()) return out;
  const now = opts.now ?? new Date();
  const select = {
    id: true, username: true, status: true, whitelistChangedAt: true,
    whitelist: { select: { id: true, ip: true, addedBy: true, addedAt: true } },
    assignments: { where: { releasedAt: null }, select: { assignedAt: true, order: { select: { clientId: true, status: true } } } },
  } as const;
  type Row = { status: string; whitelistChangedAt: Date | null; whitelist: { id: number; ip: string; addedBy: string; addedAt: Date }[]; assignments: { assignedAt: Date; order: { clientId: string; status: string } }[] };
  const all = (await prisma.proxy.findMany({ select, orderBy: { id: 'asc' } })).filter(p => isXgodoLogin(p.username));
  if (all.length === 0) return out;
  let sizes: Map<string, number | undefined>;
  try { sizes = new Map((await X.listConnections()).map(c => [c.connectionId, c.whitelistCount])); }
  catch { return out; }
  // The holder: the client of the open assignment, unless the order is
  // suspended. The proxy's own status does not matter (a proxy in
  // maintenance is still the client's).
  const holder = (p: Row) => { const a = p.assignments.find(x => x.order.status !== 'SUSPENDED'); return a ? { clientId: a.order.clientId, since: a.assignedAt } : null; };
  // A row counts only when the holder stored it during this rental.
  const live = (p: Row) => { const h = holder(p); return h ? p.whitelist.filter(w => w.addedBy === h.clientId && w.addedAt >= h.since) : []; };
  const wanted = (p: Row) => live(p).map(w => w.ip).filter(ip => whitelistEntry(ip).ok).sort();
  const inFlight = (p: Row, at: Date) => !!holder(p) && !!p.whitelistChangedAt && at.getTime() - p.whitelistChangedAt.getTime() < IN_FLIGHT_MS;
  // Rows nobody holds any more (a hand-over that raced a change): deleted, so
  // they are never enforced for the next client and never shown to him.
  for (const p of all) {
    if (inFlight(p, now)) continue;
    const keep = new Set(live(p).map(w => w.id)); const stale = p.whitelist.filter(w => !keep.has(w.id));
    if (stale.length === 0) continue;
    await prisma.proxyWhitelist.deleteMany({ where: { id: { in: stale.map(w => w.id) } } });
    p.whitelist = p.whitelist.filter(w => keep.has(w.id));
    await log(null, 'PROXY.WHITELIST_SYNC', p.id, `${stale.length} whitelist ${stale.length === 1 ? 'row' : 'rows'} that did not belong to the present rental removed from the portal`);
  }
  // The start point moves every run, so a budget that ends early starves nobody.
  const start = Math.floor(now.getTime() / 300_000) % all.length;
  const rows = [...all.slice(start), ...all.slice(0, start)];
  let fixes = opts.maxFixes ?? 10, reads = opts.maxReads ?? 40;
  // One time limit for the provider calls of this step, and a stop when the
  // provider stops answering: every call may wait for its own time-out, and
  // without a limit a slow provider would hold the sweep past its next run.
  // What is left waits for the next run (the start point moves, see above).
  const until = Date.now() + (opts.budgetMs ?? WHITELIST_SYNC_BUDGET_MS);
  let failsInRow = 0;
  for (const p of rows) {
    if (!sizes.has(p.username)) continue; // the provider does not know the connection: nothing is listed there
    out.checked++;
    if (inFlight(p, now)) continue;
    const want = wanted(p);
    const size = sizes.get(p.username);
    if (size !== undefined && size === want.length) continue;
    if (reads <= 0 || fixes <= 0 || failsInRow >= WHITELIST_SYNC_MAX_FAILS || Date.now() > until) { out.waiting++; continue; }
    reads--;
    try {
      const listed = await X.listWhitelist(p.username);
      failsInRow = 0; // the provider answers
      const d = whitelistDiff(want, listed);
      if (d.add.length + d.remove.length === 0) continue;
      // The state is read again right before the writes: the client may have
      // changed the list, or the proxy may have changed hands, meanwhile.
      const cur = await prisma.proxy.findUnique({ where: { id: p.id }, select });
      if (!cur || !!holder(cur) !== !!holder(p) || holder(cur)?.clientId !== holder(p)?.clientId || wanted(cur).join() !== want.join() || inFlight(cur, now)) continue;
      fixes--;
      for (const ip of d.remove) await X.removeWhitelist(p.username, ip);
      for (const ip of d.add) await X.addWhitelist(p.username, ip, WHITELIST_PROVIDER_LABEL);
      (holder(p) ? out.fixed : out.cleared).push(p.id);
      await log(null, 'PROXY.WHITELIST_SYNC', p.id, holder(p)
        ? `The list at Xgodo did not match the portal's: ${d.add.length} added, ${d.remove.length} removed`
        : `A proxy that is not rented had ${d.remove.length} whitelist ${d.remove.length === 1 ? 'entry' : 'entries'} at Xgodo: removed`);
    } catch (e) {
      out.failed.push(p.id);
      // A refusal for one proxy (4xx) is that proxy's problem. No answer, a
      // server error or a rate limit is the provider's: two in a row end the run.
      const down = !(e instanceof X.XgodoError) || e.status === 0 || e.status >= 500 || e.status === 429;
      failsInRow = down ? failsInRow + 1 : 0;
    }
  }
  return out;
}
