// The ONE write every release path makes on the proxy row. Runs inside the
// caller's transaction; makes no provider call (see reset.ts for those).
import type { Prisma } from '@/generated/prisma/client';
import { releasedProxyData } from './reset-rules';

type Tx = Prisma.TransactionClient;

export async function upstreamResetOnInTx(tx: Tx): Promise<boolean> {
  const row = await tx.systemSetting.findUnique({ where: { key: 'upstreamResetOnRelease' } });
  return row?.value === true;
}

/** Releases a proxy from its client.
 *  - Always: the client's allowed IPs and label leave with the client.
 *  - Switch OFF: writes `offData` — exactly what this path wrote before.
 *  - Switch ON: parks the proxy as RELEASED with the credential reset pending.
 *    `toPool` = it returns to the pool by itself when the reset is done
 *    (cancel, end, expiry); false = it stays released for the admin (replace,
 *    faulty, manual release). `health` is set only where the path set it. */
export async function releaseProxyRow(tx: Tx, proxyId: string, now: Date, o: {
  toPool: boolean;
  offData: Prisma.ProxyUncheckedUpdateInput;
  health?: 'HEALTHY';
}): Promise<{ resetPending: boolean }> {
  await tx.proxyWhitelist.deleteMany({ where: { proxyId } });
  const on = await upstreamResetOnInTx(tx);
  const data: Prisma.ProxyUncheckedUpdateInput = on
    ? { ...releasedProxyData(now, true, o.toPool)!, ...(o.health ? { health: o.health } : {}), label: null }
    : { ...o.offData, label: null };
  await tx.proxy.update({ where: { id: proxyId }, data });
  return { resetPending: on };
}
