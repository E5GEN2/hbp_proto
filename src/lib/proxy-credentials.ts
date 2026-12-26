// A client changes the password or the rotation link of a rented proxy.
// Server only.
//
// Order of a change: under a lock on the proxy row the portal checks the
// owner, the limit and that nothing else runs, and marks the proxy as busy
// (credentialChangeAt). Then the provider is called, and its new value is
// saved with a compare-and-set on the value that was read. The credential
// reset waits while the mark is fresh, so a rental that ends in the middle
// cannot interleave with this change.
//
// Password: Xgodo keeps open connections alive on the old password. So the
// portal then changes the phone's IP through the rotation link — the only
// provider action that closes them (owner decision 2026-12-26).
import { prisma } from './prisma';
import * as X from './upstream/xgodo';
import { isXgodoLogin, xgodoLinkId, xgodoRotateUrl } from './upstream/reset-rules';
import { sendAdminTelegram } from './telegram';
import {
  CRED_COPY, CRED_DONE, CRED_FAILED, CRED_WINDOW_MS, credBusy, credNextAt, credWaitText, credLeft, type CredKind,
} from './credential-rules';

const log = (actorId: string | null, action: string, proxyId: string, detail: string) =>
  prisma.log.create({ data: { actorId, action, objectType: 'PROXY', objectId: proxyId, detail } }).catch(() => undefined);
const why = (e: unknown) => e instanceof X.XgodoError ? e.message.slice(0, 160) : 'provider call failed';
/** Problems only a person can solve reach the operators' chat. No values. */
const tellOps = (text: string) => sendAdminTelegram(text).catch(() => false);

/** True when the password / link of this proxy can be changed at the provider. */
export function credentialChangeAvailable(p: { username: string; status: string; upstreamResetPending: boolean }): boolean {
  return isXgodoLogin(p.username) && X.xgodoConfigured() && p.status === 'ASSIGNED' && !p.upstreamResetPending;
}

/** Counted changes of this client on this proxy in the window, newest first. */
async function doneTimes(db: Pick<typeof prisma, 'log'>, proxyId: string, userId: string, kind: CredKind, now: number): Promise<Date[]> {
  const rows = await db.log.findMany({
    where: { action: CRED_DONE[kind], objectType: 'PROXY', objectId: proxyId, actorId: userId, at: { gt: new Date(now - CRED_WINDOW_MS) } },
    select: { at: true }, orderBy: { at: 'desc' },
  });
  return rows.map(r => r.at);
}

/** What the client's proxy page shows next to each button. */
export async function credentialUsage(proxyId: string, userId: string): Promise<Record<CredKind, { left: number; nextAt: Date | null }>> {
  const now = Date.now();
  const [pw, link] = await Promise.all([doneTimes(prisma, proxyId, userId, 'password', now), doneTimes(prisma, proxyId, userId, 'link', now)]);
  return {
    password: { left: credLeft(pw.length), nextAt: credNextAt(pw, now) },
    link: { left: credLeft(link.length), nextAt: credNextAt(link, now) },
  };
}

type Intent = { connectionId: string; password: string; rotationUrl: string | null; deviceId: string | null; assignmentId: string; startedAt: Date };

/** Checks everything and marks the proxy busy. Throws the text the client sees. */
async function begin(proxyId: string, userId: string, kind: CredKind): Promise<Intent> {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT "id" FROM "proxies" WHERE "id" = ${proxyId} FOR UPDATE`;
    // Ownership first: a stranger learns nothing about the proxy.
    const a = await tx.assignment.findFirst({
      where: { proxyId, releasedAt: null, order: { clientId: userId, status: { not: 'SUSPENDED' } } },
      select: { id: true, proxy: { select: { username: true, password: true, rotationUrl: true, status: true, upstreamResetPending: true, upstreamDeviceId: true, credentialChangeAt: true } } },
    });
    if (!a) throw new Error('Forbidden');
    const p = a.proxy;
    if (!credentialChangeAvailable(p)) throw new Error(CRED_COPY.notAvailable);
    if (kind === 'link') {
      if (!p.rotationUrl) throw new Error(CRED_COPY.noLink);
      if (!xgodoLinkId(p.rotationUrl)) throw new Error(CRED_COPY.notAvailable);
      // Changing a link kills the old one. A link that another proxy also has
      // saved is somebody's mistake: it must not die by a client's click.
      const twin = await tx.proxy.findFirst({ where: { rotationUrl: p.rotationUrl, id: { not: proxyId } }, select: { id: true } });
      if (twin) {
        await log(userId, CRED_FAILED, proxyId, `Rotation link change refused: ${twin.id} has the same link saved · nothing changed`);
        throw new Error(CRED_COPY.linkLost);
      }
    }
    const now = Date.now();
    if (credBusy(p.credentialChangeAt, now)) throw new Error(CRED_COPY.busy);
    const times = await doneTimes(tx, proxyId, userId, kind, now);
    const next = credNextAt(times, now);
    if (next) throw new Error(CRED_COPY.limit(kind, credWaitText(next, now)));
    const startedAt = new Date(now);
    await tx.proxy.update({ where: { id: proxyId }, data: { credentialChangeAt: startedAt } });
    return { connectionId: p.username, password: p.password, rotationUrl: p.rotationUrl, deviceId: p.upstreamDeviceId, assignmentId: a.id, startedAt };
  });
}

/** Frees the proxy: only the mark this change set. */
const end = (proxyId: string, i: Intent) =>
  prisma.proxy.updateMany({ where: { id: proxyId, credentialChangeAt: i.startedAt }, data: { credentialChangeAt: null } }).catch(() => undefined);

/** The client still holds the proxy (the rental did not end during the provider call). */
const stillOwned = async (i: Intent, userId: string) =>
  !!(await prisma.assignment.findFirst({ where: { id: i.assignmentId, releasedAt: null, order: { clientId: userId, status: { not: 'SUSPENDED' } } }, select: { id: true } }));

export async function changeClientPassword(proxyId: string, userId: string): Promise<{ cut: boolean; hadLink: boolean }> {
  const i = await begin(proxyId, userId, 'password');
  try {
    let password: string;
    try { password = await X.rotatePassword(i.connectionId); }
    catch (e) {
      // The call may have been applied without an answer: ask the provider
      // which password it has now.
      let current: string | null | undefined;
      try { current = await X.connectionPassword(i.connectionId); } catch { current = undefined; }
      if (current && current !== i.password) password = current;
      else if (current === i.password) {
        await log(userId, CRED_FAILED, proxyId, `Password change: ${why(e)} · Xgodo still has the old password · nothing changed`);
        throw new Error(CRED_COPY.provider);
      } else {
        await log(userId, CRED_FAILED, proxyId, `Password change: ${why(e)} · Xgodo could not be asked for the result · the saved password may be out of date`);
        void tellOps(`⚠️ ${proxyId}: a client's password change got no answer from Xgodo, and the result could not be read. The saved password may be out of date. Compare it with Xgodo.`);
        throw new Error(CRED_COPY.passwordUnknown);
      }
    }
    const now = new Date();
    // Compare-and-set on the password this change read. A reset that waits
    // (the rental ended meanwhile) changes the password again by itself.
    const saved = await prisma.proxy.updateMany({ where: { id: proxyId, password: i.password, upstreamResetPending: false }, data: { password, passwordRotatedAt: now } });
    if (saved.count === 0) {
      const p = await prisma.proxy.findUnique({ where: { id: proxyId }, select: { upstreamResetPending: true } });
      if (!p?.upstreamResetPending) {
        await log(userId, CRED_FAILED, proxyId, 'Password change: applied at Xgodo, but the saved password was edited meanwhile · the saved password is out of date');
        void tellOps(`⚠️ ${proxyId}: a client's password change was applied at Xgodo, but the saved password was edited at the same time. The saved password is out of date. Compare it with Xgodo.`);
      }
      throw new Error(p?.upstreamResetPending ? 'Forbidden' : CRED_COPY.passwordUnknown);
    }

    // The cut: an IP change of the phone ends every open connection.
    const linkId = xgodoLinkId(i.rotationUrl);
    let cut = false; let cutNote = 'no rotation link: open connections were not closed';
    if (linkId) {
      try {
        await X.triggerRotation(linkId);
        cut = true; cutNote = 'IP changed: open connections closed';
        await prisma.proxy.updateMany({ where: { id: proxyId, password }, data: { ipRotatedAt: new Date() } });
      } catch (e) { cutNote = `the IP change failed (${why(e)}): open connections were NOT closed`; }
    }
    await log(userId, CRED_DONE.password, proxyId, `Client changed the password · applied at Xgodo · ${cutNote}`);
    if (!(await stillOwned(i, userId))) throw new Error('Forbidden');
    return { cut, hadLink: !!linkId };
  } finally { await end(proxyId, i); }
}

export async function changeClientLink(proxyId: string, userId: string): Promise<{ ok: true }> {
  const i = await begin(proxyId, userId, 'link');
  try {
    const oldUrl = i.rotationUrl!; const linkId = xgodoLinkId(oldUrl)!;
    // The phone of this proxy: the new link is kept only when it belongs to it.
    let deviceId = i.deviceId;
    try {
      const conn = (await X.listConnections()).find(c => c.connectionId === i.connectionId);
      if (conn?.deviceId) deviceId = conn.deviceId;
    } catch (e) {
      await log(userId, CRED_FAILED, proxyId, `Rotation link change: ${why(e)} · nothing changed`);
      throw new Error(CRED_COPY.provider);
    }
    if (!deviceId) {
      await log(userId, CRED_FAILED, proxyId, 'Rotation link change refused: the connection is not attached to a phone at Xgodo · nothing changed');
      throw new Error(CRED_COPY.notAvailable);
    }

    let link: { id: string; url: string; deviceId: string | null };
    try { link = await X.rotateLink(linkId); }
    catch (e) {
      if (e instanceof X.XgodoError && e.status === 404) {
        // The saved link does not exist at the provider: only a person can find the right one.
        await log(userId, CRED_FAILED, proxyId, 'Rotation link change: Xgodo does not know the saved link · an admin must save the right link');
        void tellOps(`⚠️ ${proxyId}: a client asked for a new rotation link, and Xgodo does not know the saved one. Save the right link on the proxy.`);
        throw new Error(CRED_COPY.linkLost);
      }
      if (e instanceof X.XgodoError && !e.retryable && e.status >= 400 && e.status < 500) {
        // A clear refusal: nothing was changed.
        await log(userId, CRED_FAILED, proxyId, `Rotation link change: ${why(e)} · nothing changed`);
        throw new Error(CRED_COPY.provider);
      }
      // No answer: the link may be replaced, and the provider cannot be asked for the new one.
      await log(userId, CRED_FAILED, proxyId, `Rotation link change: ${why(e)} · the result is unknown · the saved link may be dead`);
      void tellOps(`⚠️ ${proxyId}: a client's rotation link change got no answer from Xgodo. The saved link may be dead. Check it at Xgodo and save the right one.`);
      throw new Error(CRED_COPY.linkUnknown);
    }
    const url = xgodoRotateUrl(link.id);
    if (xgodoLinkId(url) !== link.id || (link.deviceId && link.deviceId !== deviceId)) {
      // Not usable for this proxy (unknown shape, or another phone's link).
      // The old link is dead, so no link stays saved.
      await prisma.proxy.updateMany({ where: { id: proxyId, rotationUrl: oldUrl }, data: { rotationUrl: null } });
      await log(userId, CRED_FAILED, proxyId, link.deviceId && link.deviceId !== deviceId
        ? `Rotation link change: the saved link belonged to another phone at Xgodo (device ${link.deviceId}); it was replaced there and removed from this proxy`
        : 'Rotation link change: the new link id has an unknown shape; the link was removed from this proxy');
      void tellOps(`⚠️ ${proxyId}: a client's rotation link change ended without a usable link. The proxy has no rotation link now. Save the right one.`);
      throw new Error(CRED_COPY.linkLost);
    }
    const saved = await prisma.proxy.updateMany({ where: { id: proxyId, rotationUrl: oldUrl }, data: { rotationUrl: url } });
    if (saved.count === 0) {
      await log(userId, CRED_FAILED, proxyId, 'Rotation link change: applied at Xgodo, but the saved link was edited meanwhile · the saved link may be dead');
      void tellOps(`⚠️ ${proxyId}: a client's rotation link change was applied at Xgodo, but the saved link was edited at the same time. Check the saved link.`);
      throw new Error(CRED_COPY.linkUnknown);
    }
    await log(userId, CRED_DONE.link, proxyId, `Client changed the rotation link · applied at Xgodo${link.deviceId ? '' : ' · Xgodo did not name the phone of the new link'}`);
    if (!(await stillOwned(i, userId))) throw new Error('Forbidden');
    return { ok: true };
  } finally { await end(proxyId, i); }
}
