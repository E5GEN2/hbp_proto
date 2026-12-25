// Credential reset at the upstream provider after a rental ends — the engine.
// The release itself only marks the proxy (releasedProxyData); every provider
// call happens here, after that commit, and is retried by the sweep until it
// succeeds. A provider failure can therefore never block or undo a release.
import { prisma } from '../prisma';
import {
  xgodoRef, xgodoRotateUrl, nextResetStep, resetDoneData, resetDue, RESET_COPY,
} from './reset-rules';
import * as X from './xgodo';

export type ResetOutcome = { proxyId: string; ok: boolean; done: boolean; message?: string };

const FIELDS = {
  id: true, username: true, rotationUrl: true, status: true, health: true,
  upstreamResetPending: true, upstreamResetReturn: true, upstreamResetStep: true,
  upstreamResetAttempts: true, upstreamResetClaimedAt: true, upstreamDeviceId: true,
} as const;

async function fail(proxyId: string, message: string): Promise<ResetOutcome> {
  await prisma.proxy.updateMany({ where: { id: proxyId, upstreamResetPending: true }, data: { upstreamResetError: message.slice(0, 400) } });
  return { proxyId, ok: false, done: false, message };
}

/** One attempt for one proxy. Never throws. */
export async function runUpstreamReset(proxyId: string, opts: { force?: boolean } = {}): Promise<ResetOutcome> {
  const now = new Date();
  try {
    const p = await prisma.proxy.findUnique({ where: { id: proxyId }, select: FIELDS });
    if (!p || !p.upstreamResetPending) return { proxyId, ok: true, done: true };
    if (!opts.force && !resetDue(p, now.getTime())) return { proxyId, ok: true, done: false };

    // Claim the row (compare-and-set on what was just read): two runs — two
    // replicas, or the sweep and an admin click — must not both call the
    // provider for the same proxy.
    const claim = await prisma.proxy.updateMany({
      where: { id: proxyId, upstreamResetPending: true, upstreamResetStep: p.upstreamResetStep, upstreamResetClaimedAt: p.upstreamResetClaimedAt },
      data: { upstreamResetClaimedAt: now, upstreamResetAttempts: { increment: 1 } },
    });
    if (claim.count === 0) return { proxyId, ok: true, done: false };

    const ref = xgodoRef(p);
    if (!ref) return await fail(proxyId, RESET_COPY.notLinked);
    if (!X.xgodoConfigured()) return await fail(proxyId, RESET_COPY.noToken);

    let step = p.upstreamResetStep;
    let deviceId = p.upstreamDeviceId;

    // Before anything changes: learn the device (needed to re-attach) and
    // remove the previous client's allowed IPs at the provider. Both are safe
    // to repeat.
    if (step === 0) {
      const conn = (await X.listConnections()).find(c => c.connectionId === ref.connectionId);
      if (!conn) return await fail(proxyId, `Xgodo has no connection ${ref.connectionId} on this account.`);
      if (!conn.deviceId) return await fail(proxyId, `Xgodo connection ${ref.connectionId} is not attached to a device.`);
      if (conn.deviceId !== deviceId) {
        deviceId = conn.deviceId;
        await prisma.proxy.update({ where: { id: proxyId }, data: { upstreamDeviceId: deviceId } });
      }
      for (const ip of await X.listWhitelist(ref.connectionId)) await X.removeWhitelist(ref.connectionId, ip);
    }

    for (let s = nextResetStep(step); s; s = nextResetStep(step)) {
      if (s === 'password') {
        const password = await X.rotatePassword(ref.connectionId);
        await prisma.proxy.update({ where: { id: proxyId }, data: { password, passwordRotatedAt: new Date(), upstreamResetStep: step + 1 } });
      } else if (s === 'link') {
        if (ref.linkId) {
          const link = await X.rotateLink(ref.linkId);
          await prisma.proxy.update({ where: { id: proxyId }, data: { rotationUrl: link.url || xgodoRotateUrl(link.id), ipRotatedAt: new Date(), upstreamResetStep: step + 1 } });
        } else {
          await prisma.proxy.update({ where: { id: proxyId }, data: { upstreamResetStep: step + 1 } });
        }
      } else if (s === 'detach') {
        if (!deviceId) return await fail(proxyId, 'The provider device of this proxy is not known — re-attach is not possible. Reset by hand.');
        await X.detachConnection(ref.connectionId);
        await prisma.proxy.update({ where: { id: proxyId }, data: { upstreamResetStep: step + 1 } });
      } else {
        if (!deviceId) return await fail(proxyId, 'The provider device of this proxy is not known — attach the connection to its phone at Xgodo, then confirm the manual reset.');
        await X.attachConnection(ref.connectionId, deviceId);
        await prisma.proxy.update({ where: { id: proxyId }, data: { upstreamResetStep: step + 1 } });
      }
      step++;
    }

    // Done. Back to the pool only when the release asked for it AND nobody
    // moved the proxy meanwhile (an admin may have marked it faulty).
    const done = new Date();
    const fresh = await prisma.proxy.findUnique({ where: { id: proxyId }, select: { status: true, health: true, upstreamResetReturn: true } });
    const toPool = !!fresh && fresh.upstreamResetReturn && fresh.status === 'RELEASED' && fresh.health === 'HEALTHY';
    let closed = await prisma.proxy.updateMany({
      where: { id: proxyId, upstreamResetPending: true, ...(toPool ? { status: 'RELEASED', health: 'HEALTHY' } : {}) },
      data: resetDoneData(done, toPool),
    });
    let returned = toPool && closed.count === 1;
    if (closed.count === 0 && toPool) {
      // The proxy moved between the read and the write: close without the move.
      closed = await prisma.proxy.updateMany({ where: { id: proxyId, upstreamResetPending: true }, data: resetDoneData(done, false) });
      returned = false;
    }
    if (closed.count === 1) {
      await prisma.log.create({ data: { actorId: null, action: 'PROXY.UPSTREAM_RESET', objectType: 'PROXY', objectId: proxyId,
        detail: `Password and rotation link changed at Xgodo · sessions cut${returned ? ' · returned to pool' : ' · stays released'}` } });
    }
    return { proxyId, ok: true, done: true };
  } catch (e) {
    const msg = e instanceof X.XgodoError ? e.message : `Reset failed: ${(e as Error)?.message || 'unknown error'}`;
    try { return await fail(proxyId, msg); } catch { return { proxyId, ok: false, done: false, message: msg }; }
  }
}

/** Sweep step: every pending reset that is due. One proxy at a time — the
 *  provider documents no rate limit, so the portal stays gentle. */
export async function runUpstreamResets(limit = 25): Promise<{ done: number; failed: ResetOutcome[] }> {
  const rows = await prisma.proxy.findMany({
    where: { upstreamResetPending: true }, orderBy: { upstreamResetSince: 'asc' }, take: limit,
    select: { id: true, username: true, rotationUrl: true, upstreamResetAttempts: true, upstreamResetClaimedAt: true },
  });
  const now = Date.now();
  let done = 0; const failed: ResetOutcome[] = [];
  for (const r of rows) {
    if (!resetDue(r, now)) continue;
    // A proxy the API cannot reset is reported once; a retry cannot change
    // that. It waits for the admin (Confirm manual reset), or for an edit
    // that gives it an Xgodo login and link.
    if (r.upstreamResetAttempts > 0 && !xgodoRef(r)) continue;
    const o = await runUpstreamReset(r.id);
    if (o.ok && o.done) done++;
    else if (!o.ok) failed.push(o);
  }
  return { done, failed };
}
