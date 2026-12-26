// Credential reset at the upstream provider after a rental ends — the engine.
// The release itself only marks the proxy (releasedProxyData); every provider
// call happens here, after that commit, and is retried by the sweep until it
// succeeds. A provider failure can therefore never block or undo a release.
import { prisma } from '../prisma';
import {
  xgodoRef, xgodoRotateUrl, nextResetStep, resetDoneData, resetDue, resetLeased, resetQueueWhere,
  RESET_COPY, RESET_RUN_BUDGET_MS, RESET_BATCH_BUDGET_MS, RESET_DONE, RESET_FAST_ATTEMPTS, xgodoLinkId,
  resetStepsDone, answerWait, answerCheckDue, resetReturnsToPool, answerShown } from './reset-rules';
import { probeProxy } from '../proxy-probe';
import { probeColumns, probeFailText, mapPool } from '../probe-rules';
import * as X from './xgodo';
import { credBusy } from '../credential-rules';

/** state: done = reset finished · waiting = the provider steps are done, the
 *  proxy has not answered a test request yet · failed = this attempt failed · none = no
 *  reset is waiting · running = another run owns the proxy · skipped = not due.
 *  final = the system stops retrying (an admin must act).
 *  outage = the provider did not answer / 5xx / 429 / bad token: the next
 *  proxies of the same batch would fail the same way. */
export type ResetOutcome = {
  proxyId: string; ok: boolean; done: boolean;
  state: 'done' | 'failed' | 'none' | 'running' | 'skipped' | 'waiting';
  message?: string; final?: boolean; outage?: boolean;
  /** 'waiting' because it is too early for a test: none was sent. */
  settling?: boolean;
};

const FIELDS = {
  id: true, username: true, rotationUrl: true, status: true, health: true,
  upstreamResetPending: true, upstreamResetReturn: true, upstreamResetStep: true, upstreamResetManual: true,
  upstreamResetAttempts: true, upstreamResetClaimedAt: true, upstreamResetError: true, upstreamDeviceId: true,
  credentialChangeAt: true,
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
    // The client's own password or link change is still talking to the
    // provider (it started before the rental ended). Its result must be
    // saved first, or this run would change a value that is about to be
    // replaced. It ends or expires within CRED_BUSY_MS; the next run goes on.
    if (credBusy(p.credentialChangeAt, now.getTime())) return out('skipped', { message: "The client's own password or link change is still finishing. Try again in a minute." });
    if (!opts.force && (p.upstreamResetManual || !resetDue(p, now.getTime()))) return out('skipped');

    const claim = await prisma.proxy.updateMany({
      where: { id: proxyId, upstreamResetPending: true, upstreamResetStep: p.upstreamResetStep, upstreamResetClaimedAt: p.upstreamResetClaimedAt },
      data: { upstreamResetClaimedAt: now, upstreamResetAttempts: { increment: 1 }, upstreamResetManual: false, upstreamResetError: null },
    });
    if (claim.count === 0) return out('running');
    claimed = true;

    attempts = p.upstreamResetAttempts + 1;
    const ref = xgodoRef(p);
    // Every provider step is already saved: nothing to ask the provider.
    // What is left is the test request and the closing write (finishReset).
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
    // All of it is safe to repeat.
    let linkId = '';
    if (ref && !allDone) {
      inTime();
      const conn = (opts.connections ?? await X.listConnections()).find(c => c.connectionId === ref.connectionId);
      if (!conn) throw new FinalError(`Xgodo has no connection ${ref.connectionId} on this account.`);
      // First of all the previous client's allowed IPs go: a listed address
      // connects without the password, so nothing below cuts it. This needs
      // only the connection, so it also runs when the reset stops right after.
      inTime();
      for (const ip of await X.listWhitelist(ref.connectionId)) { inTime(); await X.removeWhitelist(ref.connectionId, ip); }
      if (!conn.deviceId) throw new FinalError(`Xgodo connection ${ref.connectionId} is not attached to a phone. Attach it at Xgodo, then press Retry.`);
      if (conn.deviceId !== deviceId) { deviceId = conn.deviceId; await save({ upstreamDeviceId: deviceId }); }
      if (!ref.linkId) throw new FinalError(RESET_COPY.noLink);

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
          // By link id: the same link may be saved in another spelling.
          const twin = await prisma.proxy.findFirst({ where: { rotationUrl: { contains: linkId, mode: 'insensitive' }, id: { not: proxyId } }, select: { id: true } });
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

    // The provider steps are saved. This run lets go of the proxy here: what
    // is left is the closing write and, for a proxy that returns to the pool,
    // the wait for a test answer — neither needs the lease (finishReset).
    const freed = await prisma.proxy.updateMany({ where: mine, data: { upstreamResetClaimedAt: null } });
    if (freed.count === 0) return out('running');
    claimed = false;
    const fin = await finishReset(proxyId);
    return out(fin.state, { message: fin.message, settling: fin.settling });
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

const FINISH_FIELDS = {
  id: true, ip: true, port: true, username: true, password: true, status: true, health: true,
  upstreamResetPending: true, upstreamResetReturn: true, upstreamResetStep: true, upstreamResetClaimedAt: true,
  upstreamResetError: true, upstreamResetSince: true, ipRotatedAt: true, probeAt: true, rotationUrl: true,
} as const;

/** Closes a reset whose provider steps are all saved. A proxy that returns
 *  to the pool is closed only after it answered a test request sent through
 *  it, and no test counts before RESET_SETTLE_MS after the IP change. Until
 *  then the reset stays open ('waiting') and the proxy stays out of sale.
 *  Holds no lease: every write is one compare-and-set on what was read. */
export async function finishReset(proxyId: string): Promise<{ state: 'done' | 'waiting' | 'running' | 'none'; message?: string; settling?: boolean }> {
  const p = await prisma.proxy.findUnique({ where: { id: proxyId }, select: FINISH_FIELDS });
  if (!p || !resetStepsDone(p)) return { state: 'none' };
  const now = Date.now();
  if (resetLeased(p, now)) return { state: 'running' };
  const same = { id: proxyId, upstreamResetPending: true, upstreamResetStep: p.upstreamResetStep, upstreamResetClaimedAt: p.upstreamResetClaimedAt };
  const log = (detail: string) => prisma.log.create({ data: { actorId: null, action: 'PROXY.UPSTREAM_RESET', objectType: 'PROXY', objectId: proxyId, detail } }).catch(() => undefined);
  const did = 'Credential reset finished at Xgodo · new password · new rotation link · IP changed (open sessions cut)';

  // Back to the pool only when the release asked for it AND nobody moved the
  // proxy meanwhile (an admin may have marked it faulty).
  const toPool = resetReturnsToPool(p);
  if (!toPool) {
    const closed = await prisma.proxy.updateMany({ where: same, data: resetDoneData(new Date(), false) });
    if (closed.count === 0) return { state: 'running' };
    await log(`${did} · stays ${p.status === 'RELEASED' ? 'released' : p.status.toLowerCase()}`);
    return { state: 'done' };
  }

  if (answerWait(p, now) === 'settling') {
    answerWatch.on = true;
    return { state: 'waiting', settling: true, message: 'The IP of the phone was changed a moment ago. The first test request goes out 45 seconds after it.' };
  }
  const r = await probeProxy(p);
  const at = new Date();
  // The result is about the credentials it was sent with: an Edit meanwhile
  // makes it worthless, and the proxy may have been moved meanwhile.
  // A new IP change or a new link meanwhile starts a new wait: this answer
  // is from before it.
  const tested = { ...same, password: p.password, username: p.username, ip: p.ip, port: p.port, ipRotatedAt: p.ipRotatedAt, rotationUrl: p.rotationUrl };
  if (r.ok) {
    const closed = await prisma.proxy.updateMany({
      where: { ...tested, status: 'RELEASED', health: 'HEALTHY', upstreamResetReturn: true },
      data: { ...resetDoneData(at, true), ...probeColumns(r, at, 0, 'manual'), probeAlertedAt: null },
    });
    if (closed.count === 0) return { state: 'running' };
    await log(`${did} · the proxy answers a test request (exit IP ${r.ip}) · returned to pool`);
    return { state: 'done' };
  }
  // Not an error of the reset, and no run of failed checks either: the
  // background checks do not look at a proxy with an open reset.
  await prisma.proxy.updateMany({ where: tested, data: { probeAt: at, probeOk: false, probeMs: r.ms, probeError: r.fail } });
  answerWatch.on = true;
  return { state: 'waiting', message: `The password, the rotation link and the IP are changed, but the proxy does not answer a test request yet: ${probeFailText(r.fail)}. The system keeps testing and returns it to the pool when it answers.` };
}

/** While true, the 30-second loop (sweep.ts) looks for resets that wait for
 *  an answer. Starts true so a restart looks once. */
// On globalThis: the loop (instrumentation bundle) and the admin actions
// (server-action bundle) may hold separate copies of this module.
const shared = globalThis as { __hbpAnswerWatch?: { on: boolean } };
export const answerWatch = (shared.__hbpAnswerWatch ??= { on: true });

/** Test request for every reset that waits for an answer and is due.
 *  `late` = the ones without an answer for RESET_ANSWER_LATE_MS: the
 *  operators are reminded, the tests go on. */
export async function runResetAnswerChecks(budgetMs = 60_000): Promise<{ returned: number; waiting: string[]; late: string[] }> {
  const started = Date.now();
  const where = { upstreamResetPending: true, upstreamResetStep: { gte: RESET_DONE } };
  const sel = { id: true, status: true, health: true, upstreamResetPending: true, upstreamResetStep: true, upstreamResetReturn: true, ipRotatedAt: true, upstreamResetSince: true, probeAt: true } as const;
  // The longest-untested first: what one run has no time for goes first in the next.
  const rows = await prisma.proxy.findMany({ where, select: sel, orderBy: [{ probeAt: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }], take: 200 });
  const now = Date.now();
  // A row that does not return to the pool has nothing to wait for (a run
  // died before its closing write, or an admin moved the proxy): close it.
  // The rest when a test is due. A test that would start after the time
  // budget waits for the next run: a failed test can take 14 seconds, and
  // the sweep must not be held up by many silent phones.
  const due = rows.filter(r => !resetReturnsToPool(r) || answerCheckDue(r, now));
  const res = await mapPool(due, 4, async r => (!resetReturnsToPool(r) || Date.now() - started <= budgetMs ? finishReset(r.id) : null));
  const returned = res.filter(o => o?.state === 'done').length;
  const left = (due.length ? await prisma.proxy.findMany({ where, select: sel, orderBy: { id: 'asc' }, take: 200 }) : rows).filter(resetReturnsToPool);
  const t = Date.now();
  const late = left.filter(r => answerShown(r, t) === 'late').map(r => r.id).sort();
  const waiting = left.filter(r => answerShown(r, t) !== 'late').map(r => r.id).sort();
  answerWatch.on = waiting.length > 0;
  return { returned, waiting, late };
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
        else if (o.state === 'waiting') answerWatch.on = true;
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
    const all = await prisma.proxy.findMany({ where: { upstreamResetPending: true, upstreamResetManual: false, upstreamResetStep: { lt: RESET_DONE } }, select: sel, orderBy: { upstreamResetSince: 'asc' } });
    noToken = all.filter(r => xgodoRef(r)).map(r => r.id);
  }
  const manual = (await prisma.proxy.findMany({ where: { upstreamResetPending: true, upstreamResetManual: true, upstreamResetStep: { lt: RESET_DONE } }, select: { id: true }, orderBy: { upstreamResetSince: 'asc' } })).map(r => r.id);
  return { done, failed, manual, blocked, noToken };
}
