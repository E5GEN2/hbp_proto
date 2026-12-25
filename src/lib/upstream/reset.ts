// Credential reset at the upstream provider after a rental ends — the engine.
// The release itself only marks the proxy (releasedProxyData); every provider
// call happens here, after that commit, and is retried by the sweep until it
// succeeds. A provider failure can therefore never block or undo a release.
import { prisma } from '../prisma';
import {
  xgodoRef, xgodoRotateUrl, nextResetStep, resetDoneData, resetDue, resetLeased, resetQueueWhere,
  RESET_COPY, RESET_RUN_BUDGET_MS, RESET_BATCH_BUDGET_MS, RESET_DONE, RESET_FAST_ATTEMPTS, xgodoLinkId,
} from './reset-rules';
import * as X from './xgodo';

/** state: done = reset finished · failed = this attempt failed · none = no
 *  reset is waiting · running = another run owns the proxy · skipped = not due.
 *  final = the system stops retrying (an admin must act).
 *  outage = the provider did not answer / 5xx / 429 / bad token: the next
 *  proxies of the same batch would fail the same way. */
export type ResetOutcome = {
  proxyId: string; ok: boolean; done: boolean;
  state: 'done' | 'failed' | 'none' | 'running' | 'skipped';
  message?: string; final?: boolean; outage?: boolean;
};

const FIELDS = {
  id: true, username: true, rotationUrl: true, status: true, health: true,
  upstreamResetPending: true, upstreamResetReturn: true, upstreamResetStep: true, upstreamResetManual: true,
  upstreamResetAttempts: true, upstreamResetClaimedAt: true, upstreamResetError: true, upstreamDeviceId: true,
} as const;

/** The run no longer owns the proxy (an admin closed the reset, a new release
 *  restarted it). It must stop before the next provider call. */
class LostClaim extends Error {}
/** A refusal that a retry cannot change. */
class FinalError extends Error {}
/** A failure of this one proxy that may pass (its phone is offline): retried,
 *  and no reason to stop the other proxies of the batch. */
class RetryLater extends Error {}

function isOutage(e: X.XgodoError): boolean {
  return e.status === 0 || e.status === 401 || e.status === 429 || e.status >= 500;
}

/** One attempt for one proxy. Never throws.
 *  `connections` = the provider's connection list when the caller already has
 *  it (the sweep reads it once per run). */
export async function runUpstreamReset(proxyId: string, opts: { force?: boolean; connections?: X.XgodoConnection[] } = {}): Promise<ResetOutcome> {
  const now = new Date();
  const out = (state: ResetOutcome['state'], extra: Partial<ResetOutcome> = {}): ResetOutcome =>
    ({ proxyId, ok: state !== 'failed', done: state === 'done', state, ...extra });
  // Every write of this run carries the claim: it changes nothing once the
  // run lost the proxy.
  const mine = { id: proxyId, upstreamResetPending: true, upstreamResetClaimedAt: now };
  let claimed = false; let attempts = 0;
  const save = async (data: Parameters<typeof prisma.proxy.updateMany>[0]['data']) => {
    const r = await prisma.proxy.updateMany({ where: mine, data });
    if (r.count === 0) throw new LostClaim();
  };
  const fail = async (message: string, final: boolean, outage = false): Promise<ResetOutcome> => {
    if (claimed) {
      await prisma.proxy.updateMany({ where: mine, data: { upstreamResetError: message.slice(0, 400), ...(final ? { upstreamResetManual: true } : {}) } }).catch(() => undefined);
    }
    return out('failed', { message, final, outage });
  };

  try {
    const p = await prisma.proxy.findUnique({ where: { id: proxyId }, select: FIELDS });
    if (!p || !p.upstreamResetPending) return out('none');
    // The lease holds for everybody, an admin's Retry included: two runs must
    // never talk to the provider about the same proxy at the same time.
    if (resetLeased(p, now.getTime())) return out('running');
    if (!opts.force && (p.upstreamResetManual || !resetDue(p, now.getTime()))) return out('skipped');

    const claim = await prisma.proxy.updateMany({
      where: { id: proxyId, upstreamResetPending: true, upstreamResetStep: p.upstreamResetStep, upstreamResetClaimedAt: p.upstreamResetClaimedAt },
      data: { upstreamResetClaimedAt: now, upstreamResetAttempts: { increment: 1 }, upstreamResetManual: false, upstreamResetError: null },
    });
    if (claim.count === 0) return out('running');
    claimed = true;

    attempts = p.upstreamResetAttempts + 1;
    const ref = xgodoRef(p);
    // Every provider step is already saved (a run died on the closing
    // write): nothing to ask the provider, only close.
    const allDone = nextResetStep(p.upstreamResetStep) === null;
    if (!ref && !allDone) return await fail(RESET_COPY.notLinked, true);
    if (!X.xgodoConfigured() && !allDone) return await fail(RESET_COPY.noToken, false, true);

    const deadline = now.getTime() + RESET_RUN_BUDGET_MS;
    const inTime = () => { if (Date.now() > deadline) throw new X.XgodoError('The reset run took too long and was stopped; it continues on the next run.', 0, true); };

    let step = p.upstreamResetStep;
    let deviceId = p.upstreamDeviceId;
    const note = (detail: string) => prisma.log.create({ data: { actorId: null, action: 'PROXY.UPSTREAM_RESET_STEP', objectType: 'PROXY', objectId: proxyId, detail } }).catch(() => undefined);

    // Before anything changes: the proxy must be resettable to the end. The
    // connection must exist and be on a phone (the IP change that cuts the
    // sessions works on the phone), and the proxy must have a rotation link.
    // Then the previous client's allowed IPs at the provider are removed.
    // All of it is safe to repeat.
    let linkId = '';
    if (ref && !allDone) {
      inTime();
      const conn = (opts.connections ?? await X.listConnections()).find(c => c.connectionId === ref.connectionId);
      if (!conn) throw new FinalError(`Xgodo has no connection ${ref.connectionId} on this account.`);
      if (!conn.deviceId) throw new FinalError(`Xgodo connection ${ref.connectionId} is not attached to a phone. Attach it at Xgodo, then press Retry.`);
      if (conn.deviceId !== deviceId) { deviceId = conn.deviceId; await save({ upstreamDeviceId: deviceId }); }
      if (!ref.linkId) throw new FinalError(RESET_COPY.noLink);
      inTime();
      for (const ip of await X.listWhitelist(ref.connectionId)) { inTime(); await X.removeWhitelist(ref.connectionId, ip); }

      linkId = ref.linkId;
      for (let s = nextResetStep(step); s; s = nextResetStep(step)) {
        inTime();
        if (s === 'password') {
          const password = await X.rotatePassword(ref.connectionId);
          await save({ password, passwordRotatedAt: new Date(), upstreamResetStep: step + 1 });
          await note(`Password changed at Xgodo by the credential reset (step 1 of ${RESET_DONE})`);
        } else if (s === 'link') {
          // Changing a link kills the old one at once. A link that another
          // proxy also has saved is somebody's mistake: stop before it dies.
          const twin = await prisma.proxy.findFirst({ where: { rotationUrl: p.rotationUrl, id: { not: proxyId } }, select: { id: true } });
          if (twin) throw new FinalError(`${RESET_COPY.sharedLink} (${twin.id}). A rotation link belongs to one phone; the system did not change it. Save the right link on each proxy with Edit, then press Retry.`);
          let link: { id: string; url: string; deviceId: string | null };
          try { link = await X.rotateLink(linkId); }
          catch (e) {
            // The link id is replaced on every rotation. 404 = it was replaced
            // and the answer never reached us; only a person can find the new one.
            if (e instanceof X.XgodoError && e.status === 404) throw new FinalError(RESET_COPY.linkGone);
            throw e;
          }
          const url = xgodoRotateUrl(link.id);
          if (xgodoLinkId(url) !== link.id) throw new X.XgodoError('Xgodo links/rotate: the new link id has an unknown shape', 200, false);
          // The old link is dead from here. The new one is kept only when the
          // provider says it belongs to THIS proxy's phone: an IP change
          // through a link of another phone would cut nothing here.
          if (link.deviceId && link.deviceId !== deviceId) {
            // Not this proxy's link: it must not stay here (it changes another
            // phone's IP). The step stays open; with no link saved, a Retry
            // changes nothing until an admin saved the right one.
            await save({ rotationUrl: null });
            await note(`The rotation link saved on this proxy belonged to another phone at Xgodo (device ${link.deviceId}); it was replaced there and removed from this proxy`);
            throw new FinalError(RESET_COPY.wrongPhone);
          }
          await save({ rotationUrl: url });
          // No device in the answer = not verified. Fail closed; the step stays open.
          if (!link.deviceId) throw new FinalError(RESET_COPY.unknownPhone);
          await save({ upstreamResetStep: step + 1 });
          linkId = link.id;
          await note(`Rotation link changed at Xgodo by the credential reset (step 2 of ${RESET_DONE})`);
        } else {
          // The cut. Sessions opened with the old password are still alive; an
          // IP change of the phone ends all of them, and the old password
          // cannot open a new one. Repeating it is harmless.
          try { await X.triggerRotation(linkId); }
          catch (e) {
            if (!(e instanceof X.XgodoError)) throw e;
            if (e.status === 404) throw new FinalError(RESET_COPY.linkGone);
            throw new RetryLater(`${e.message}. The password and the link are already new; sessions the previous client holds open are not cut yet.`);
          }
          await save({ ipRotatedAt: new Date(), upstreamResetStep: step + 1 });
        }
        step++;
      }
    }

    // Done. Back to the pool only when the release asked for it AND nobody
    // moved the proxy meanwhile (an admin may have marked it faulty).
    const done = new Date();
    const fresh = await prisma.proxy.findUnique({ where: { id: proxyId }, select: { status: true, health: true, upstreamResetReturn: true } });
    const toPool = !!fresh && fresh.upstreamResetReturn && fresh.status === 'RELEASED' && fresh.health === 'HEALTHY';
    let closed = await prisma.proxy.updateMany({
      where: { ...mine, ...(toPool ? { status: 'RELEASED', health: 'HEALTHY' } : {}) },
      data: resetDoneData(done, toPool),
    });
    let returned = toPool && closed.count === 1;
    if (closed.count === 0 && toPool) {
      // The proxy moved between the read and the write: close without the move.
      closed = await prisma.proxy.updateMany({ where: mine, data: resetDoneData(done, false) });
      returned = false;
    }
    if (closed.count === 0) return out('running');
    // The reset IS done; a lost log line must not turn it into a failure.
    await prisma.log.create({ data: { actorId: null, action: 'PROXY.UPSTREAM_RESET', objectType: 'PROXY', objectId: proxyId,
      detail: `Credential reset finished at Xgodo · new password · new rotation link · IP changed (open sessions cut)${returned ? ' · returned to pool' : ' · stays released'}` } }).catch(() => undefined);
    return out('done');
  } catch (e) {
    if (e instanceof LostClaim) return out('running');
    try {
      if (e instanceof FinalError) return await fail(e.message, true);
      // After the fast retries a person must hear about it: the proxy joins
      // the "waits for an admin" reminder. Retry on its page still works.
      if (e instanceof RetryLater) return await fail(e.message, attempts >= RESET_FAST_ATTEMPTS);
      if (e instanceof X.XgodoError) return await fail(e.message, !e.retryable && e.status !== 401, isOutage(e));
      return await fail(`Reset failed: ${(e as Error)?.message || 'unknown error'}`, false);
    } catch { return out('failed', { message: 'Reset failed' }); }
  }
}

export type ResetBatch = {
  done: number;
  failed: ResetOutcome[];
  /** Proxies the system cannot reset by itself; they wait for an admin. */
  manual: string[];
  /** One line when the provider could not be reached in this run. */
  blocked: string | null;
  /** Xgodo proxies that wait only because the server has no API token. */
  noToken: string[];
};

/** Sweep step: every pending reset that is due. One proxy at a time — the
 *  provider documents no rate limit, so the portal stays gentle. */
export async function runUpstreamResets(limit = 25): Promise<ResetBatch> {
  const started = Date.now();
  let done = 0; const failed: ResetOutcome[] = []; let blocked: string | null = null; let noToken: string[] = [];
  const sel = { id: true, username: true, rotationUrl: true } as const;
  const order = [{ upstreamResetClaimedAt: { sort: 'asc', nulls: 'first' } }, { upstreamResetSince: 'asc' }, { id: 'asc' }] as const;

  if (!X.xgodoConfigured()) {
    // No token: nothing can be sent. Proxies the API could never reset are
    // still told apart (they need an admin either way); the rest just wait.
    const rows = await prisma.proxy.findMany({ where: resetQueueWhere(started), select: sel });
    for (const r of rows) {
      if (xgodoRef(r)) continue;
      const o = await runUpstreamReset(r.id);
      if (o.state === 'failed') failed.push(o);
    }
  } else {
    const rows = await prisma.proxy.findMany({ where: resetQueueWhere(started), orderBy: [...order], take: limit, select: sel });
    let connections: X.XgodoConnection[] | undefined;
    if (rows.some(r => xgodoRef(r))) {
      try { connections = await X.listConnections(); }
      catch (e) { blocked = `Xgodo did not answer; ${rows.length} credential ${rows.length === 1 ? 'reset waits' : 'resets wait'}: ${e instanceof Error ? e.message : 'error'}`; }
    }
    if (!blocked) {
      for (const [i, r] of rows.entries()) {
        if (Date.now() - started > RESET_BATCH_BUDGET_MS) { blocked = `Time budget of the reset step used up; ${rows.length - i} more wait for the next run.`; break; }
        const o = await runUpstreamReset(r.id, { connections });
        if (o.state === 'done') done++;
        else if (o.state === 'failed') {
          failed.push(o);
          // The provider is down or refuses the token: the next rows would
          // only wait for the same time-out. Stop; the next run tries again.
          if (o.outage) { if (i < rows.length - 1) { const left = rows.length - 1 - i; blocked = `Xgodo is not reachable; ${left} more credential ${left === 1 ? 'reset waits' : 'resets wait'} for the next run.`; } break; }
        }
      }
    }
  }
  if (!X.xgodoConfigured()) {
    // Every Xgodo proxy that waits only for the token — due or not.
    const all = await prisma.proxy.findMany({ where: { upstreamResetPending: true, upstreamResetManual: false }, select: sel, orderBy: { upstreamResetSince: 'asc' } });
    noToken = all.filter(r => xgodoRef(r)).map(r => r.id);
  }
  const manual = (await prisma.proxy.findMany({ where: { upstreamResetPending: true, upstreamResetManual: true }, select: { id: true }, orderBy: { upstreamResetSince: 'asc' } })).map(r => r.id);
  return { done, failed, manual, blocked, noToken };
}
