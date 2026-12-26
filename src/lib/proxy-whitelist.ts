// Client IP whitelist: the writes. Server only. Every change goes to the
// provider FIRST and to the portal's table after it: a row in
// `proxy_whitelist` means "this address is on the list at the provider".
import { prisma } from './prisma';
import * as X from './upstream/xgodo';
import { xgodoRef } from './upstream/reset-rules';
import { whitelistEntry, whitelistDiff, WHITELIST_MAX, WHITELIST_PROVIDER_LABEL, WHITELIST_COPY } from './whitelist-rules';

/** The client's open, not suspended assignment of this proxy, with what the
 *  provider calls need. Throws 'Forbidden' for anybody else. */
async function ownedProxy(proxyId: string, userId: string) {
  const a = await prisma.assignment.findFirst({
    where: { proxyId, releasedAt: null, order: { clientId: userId, status: { not: 'SUSPENDED' } } },
    select: { id: true, proxy: { select: { id: true, username: true, rotationUrl: true, status: true, upstreamResetPending: true } } },
  });
  if (!a) throw new Error('Forbidden');
  return a;
}

function providerRef(p: { username: string; rotationUrl: string | null; status: string; upstreamResetPending: boolean }) {
  const ref = xgodoRef(p);
  if (!ref || !X.xgodoConfigured() || p.status !== 'ASSIGNED' || p.upstreamResetPending) throw new Error(WHITELIST_COPY.notAvailable);
  return ref;
}

const log = (actorId: string | null, action: string, proxyId: string, detail: string) =>
  prisma.log.create({ data: { actorId, action, objectType: 'PROXY', objectId: proxyId, detail } }).catch(() => undefined);

export async function addClientWhitelistIp(proxyId: string, userId: string, raw: string): Promise<{ ip: string; first: boolean }> {
  const a = await ownedProxy(proxyId, userId);
  const parsed = whitelistEntry(raw);
  if (!parsed.ok) throw new Error(parsed.error);
  const ip = parsed.value;
  // Duplicate before the cap: at 25/25 a repeat must say "already listed".
  if (await prisma.proxyWhitelist.findUnique({ where: { proxyId_ip: { proxyId, ip } } })) throw new Error(`${ip} is already on the list`);
  const count = await prisma.proxyWhitelist.count({ where: { proxyId } });
  if (count >= WHITELIST_MAX) throw new Error(`The list is full (${WHITELIST_MAX}). Remove an address first.`);
  const ref = providerRef(a.proxy);

  try { await X.addWhitelist(ref.connectionId, ip, WHITELIST_PROVIDER_LABEL); }
  catch (e) {
    await log(userId, 'PROXY.WHITELIST_FAILED', proxyId, `Add ${ip}: ${e instanceof X.XgodoError ? e.message : 'provider call failed'} · nothing changed`);
    throw new Error(WHITELIST_COPY.busy);
  }
  // The provider has the address. The row is written only while the same
  // assignment is still open: a release meanwhile clears the list.
  let stored = false; let dupe = false;
  try {
    stored = await prisma.$transaction(async tx => {
      const still = await tx.assignment.findFirst({ where: { id: a.id, releasedAt: null }, select: { id: true } });
      if (!still) return false;
      await tx.proxyWhitelist.create({ data: { proxyId, ip, addedBy: userId } });
      // From the first entry on the portal's servers cannot reach the proxy:
      // the health check stops for it, and an old run of failures is closed.
      if (count === 0) await tx.proxy.update({ where: { id: proxyId }, data: { probeAt: null, probeOk: null, probeMs: null, probeIp: null, probeError: null, probeFails: 0, probeAlertedAt: null } });
      return true;
    });
  } catch (e) {
    dupe = (e as { code?: string })?.code === 'P2002'; // a second tab added the same address
    if (!dupe) {
      await X.removeWhitelist(ref.connectionId, ip).catch(() => undefined);
      await log(userId, 'PROXY.WHITELIST_FAILED', proxyId, `Add ${ip}: could not be saved · removed at the provider again`);
      throw new Error(WHITELIST_COPY.busy);
    }
  }
  if (dupe) throw new Error(`${ip} is already on the list`);
  if (!stored) {
    await X.removeWhitelist(ref.connectionId, ip).catch(() => undefined);
    throw new Error('Forbidden');
  }
  await log(userId, 'PROXY.WHITELIST_ADD', proxyId, `Client added ${ip} · applied at Xgodo${count === 0 ? ' · the proxy now accepts only listed addresses' : ''}`);
  return { ip, first: count === 0 };
}

export async function removeClientWhitelistIp(proxyId: string, userId: string, raw: string): Promise<{ last: boolean }> {
  const a = await ownedProxy(proxyId, userId);
  const ip = String(raw).slice(0, 64);
  const row = await prisma.proxyWhitelist.findUnique({ where: { proxyId_ip: { proxyId, ip } } });
  if (!row) throw new Error('That address is not on the list'); // stale tab / already removed
  const ref = providerRef(a.proxy);
  try { await X.removeWhitelist(ref.connectionId, ip); }
  catch (e) {
    await log(userId, 'PROXY.WHITELIST_FAILED', proxyId, `Remove ${ip}: ${e instanceof X.XgodoError ? e.message : 'provider call failed'} · nothing changed`);
    throw new Error(WHITELIST_COPY.busy);
  }
  await prisma.proxyWhitelist.deleteMany({ where: { proxyId, ip } });
  const left = await prisma.proxyWhitelist.count({ where: { proxyId } });
  await log(userId, 'PROXY.WHITELIST_REMOVE', proxyId, `Client removed ${ip} · applied at Xgodo${left === 0 ? ' · the list is empty: the proxy accepts any address with its password again' : ''}`);
  return { last: left === 0 };
}

export type WhitelistSync = { checked: number; fixed: string[]; cleared: string[]; failed: string[] };

/** Sweep step. Makes the provider's lists equal to the portal's:
 *  - a rented proxy: the entries of `proxy_whitelist`, nothing else;
 *  - a free proxy (AVAILABLE): an empty list — an entry left there would
 *    lock the next client out.
 *  One cheap read (the connection list carries each list's size); a list is
 *  read and changed only where the size differs. A proxy with an open
 *  credential reset is left to the reset. Never throws. */
export async function reconcileWhitelists(opts: { maxFixes?: number } = {}): Promise<WhitelistSync> {
  const out: WhitelistSync = { checked: 0, fixed: [], cleared: [], failed: [] };
  if (!X.xgodoConfigured()) return out;
  const rows = (await prisma.proxy.findMany({
    where: { status: { in: ['ASSIGNED', 'AVAILABLE'] }, upstreamResetPending: false },
    select: { id: true, username: true, rotationUrl: true, status: true, whitelist: { select: { ip: true } } },
    orderBy: { id: 'asc' },
  })).filter(p => xgodoRef(p));
  if (rows.length === 0) return out;
  let sizes: Map<string, number>;
  try { sizes = new Map((await X.listConnections()).map(c => [c.connectionId, c.whitelistCount ?? 0])); }
  catch { return out; }
  let budget = opts.maxFixes ?? 10;
  for (const p of rows) {
    if (!sizes.has(p.username)) continue; // the provider does not know the connection: the reset queue reports that
    out.checked++;
    const want = p.status === 'ASSIGNED' ? p.whitelist.map(w => w.ip) : [];
    if (sizes.get(p.username) === want.length) continue;
    if (budget-- <= 0) break;
    try {
      const d = whitelistDiff(want, await X.listWhitelist(p.username));
      // The state is read again right before the writes: the client may have
      // changed the list, or the proxy may have been released, meanwhile.
      const now = await prisma.proxy.findUnique({ where: { id: p.id }, select: { status: true, upstreamResetPending: true, whitelist: { select: { ip: true } } } });
      if (!now || now.status !== p.status || now.upstreamResetPending || now.whitelist.map(w => w.ip).sort().join() !== [...want].sort().join()) continue;
      for (const ip of d.add) await X.addWhitelist(p.username, ip, WHITELIST_PROVIDER_LABEL);
      for (const ip of d.remove) await X.removeWhitelist(p.username, ip);
      if (d.add.length + d.remove.length === 0) continue;
      (p.status === 'ASSIGNED' ? out.fixed : out.cleared).push(p.id);
      await log(null, 'PROXY.WHITELIST_SYNC', p.id, p.status === 'ASSIGNED'
        ? `The list at Xgodo did not match the portal's: ${d.add.length} added, ${d.remove.length} removed`
        : `A free proxy had ${d.remove.length} whitelist ${d.remove.length === 1 ? 'entry' : 'entries'} at Xgodo: removed`);
    } catch { out.failed.push(p.id); }
  }
  return out;
}
