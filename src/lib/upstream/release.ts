// The ONE write every release path makes on the proxy row. Runs inside the
// caller's transaction; makes no provider call (see reset.ts for those).
import type { Prisma } from '@/generated/prisma/client';
import { scryptSync } from 'node:crypto';
import { releasedProxyData } from './reset-rules';

/** Fingerprint of a password — proof, at a manual confirmation, that the
 *  password the previous client had is no longer the stored one. Salted per
 *  proxy (equal passwords on two proxies give different fingerprints) and
 *  made with a password hash, not a plain digest. The cost is low on purpose:
 *  it runs inside the release transaction, once per proxy of an order. */
export function passwordHash(password: string, proxyId: string): string {
  return scryptSync(password, `odatai-reset:${proxyId}`, 32, { N: 1024, r: 8, p: 1 }).toString('hex');
}

type Tx = Prisma.TransactionClient;

export async function upstreamResetOnInTx(tx: Tx): Promise<boolean> {
  const row = await tx.systemSetting.findUnique({ where: { key: 'upstreamResetOnRelease' } });
  return row?.value === true;
}

/** Releases a proxy from its client.
 *  - Always: the client's allowed IPs and label leave with the client.
 *  - Switch OFF: writes `offData` — exactly what this path wrote before.
 *  - Switch ON, or the client had an IP whitelist: parks the proxy as RELEASED with the credential reset pending.
 *    `toPool` = it returns to the pool by itself when the reset is done
 *    (cancel, end, expiry); false = it stays released for the admin (replace,
 *    faulty, manual release). `health` is set only where the path set it. */
export async function releaseProxyRow(tx: Tx, proxyId: string, now: Date, o: {
  toPool: boolean;
  offData: Prisma.ProxyUncheckedUpdateInput;
  health?: 'HEALTHY';
}): Promise<{ resetPending: boolean }> {
  // The client's list is enforced at the provider. With the switch off the
  // proxy would return to the pool with that list still there and refuse the
  // next client: a proxy that had a list always goes through the reset,
  // which removes it at the provider before the proxy is sold again.
  // The proxy row is locked first — the lock a whitelist change takes: an add
  // in flight either committed (its row is seen here) or waits and then finds
  // the assignment closed. A change in the last minutes also forces the
  // reset: its provider call may still be open, or may have been applied
  // without a row.
  await tx.$queryRaw`SELECT "id" FROM "proxies" WHERE "id" = ${proxyId} FOR UPDATE`;
  const listed = await tx.proxyWhitelist.deleteMany({ where: { proxyId } });
  // Also a client's own password / link change that is running, that never
  // finished, or whose result is unknown (the mark is then kept, whatever
  // its age): its value may be at the provider and not saved. The reset
  // waits for a running change and then replaces both values.
  const since = new Date(now.getTime() - 10 * 60_000);
  const recent = await tx.proxy.findFirst({ where: { id: proxyId, OR: [{ whitelistChangedAt: { gt: since } }, { credentialChangeAt: { not: null } }] }, select: { id: true } });
  const on = listed.count > 0 || !!recent || await upstreamResetOnInTx(tx);
  const cur = on ? await tx.proxy.findUnique({ where: { id: proxyId }, select: { password: true } }) : null;
  const data: Prisma.ProxyUncheckedUpdateInput = on
    ? { ...releasedProxyData(now, true, o.toPool, cur ? passwordHash(cur.password, proxyId) : null)!, ...(o.health ? { health: o.health } : {}), label: null }
    : { ...o.offData, label: null };
  await tx.proxy.update({ where: { id: proxyId }, data });
  return { resetPending: on };
}
