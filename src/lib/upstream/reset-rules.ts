// Credential reset at the upstream provider when a rental ends — the pure
// rules. No database, no HTTP: imported by the transitions, the sweep step,
// the admin pages and the tests.
//
// Owner decisions 2026-12-25:
//  - provider = Xgodo only;
//  - a released proxy stays OUT of sale until its password and rotation link
//    were changed at the provider, or an admin confirmed a manual reset;
//  - after the password change the open sessions are cut (the provider keeps
//    them alive on the old credential otherwise).
// Measured on production 2026-12-26: taking the connection off its phone
// (association/delete) does NOT end a running session, whatever the provider
// docs say. An IP rotation through the rotation link (the phone toggles
// airplane mode) does. So the cut is a rotation through the NEW link, and
// every Xgodo proxy needs a rotation link to be reset by the system.

export const XGODO_ROTATE_HOST = 'xgodo.com';

/** What identifies a proxy at Xgodo, read from the stored credentials:
 *  the login IS the connection id, the link id is the last path segment of
 *  the rotation URL. */
export type XgodoRef = { connectionId: string; linkId: string | null };

const CONNECTION_ID = /^[A-Za-z]{4}\d{8}$/;
const LINK_ID = /^[0-9a-f]{24}$/i;

export function xgodoLinkId(rotationUrl: string | null | undefined): string | null {
  if (!rotationUrl) return null;
  let u: URL;
  try { u = new URL(rotationUrl); } catch { return null; }
  if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== XGODO_ROTATE_HOST) return null;
  const m = /^\/ip-rotate\/([^/]+)\/?$/.exec(u.pathname);
  return m && LINK_ID.test(m[1]) ? m[1] : null;
}

export function xgodoRotateUrl(linkId: string): string {
  return `https://${XGODO_ROTATE_HOST}/ip-rotate/${linkId}`;
}

/** A login of the Xgodo shape: the connection id the whitelist calls need. */
export const isXgodoLogin = (username: string) => CONNECTION_ID.test(username);

/** null = this proxy cannot be reset through the API (not an Xgodo login, or a
 *  rotation link of another provider): an admin resets it by hand. */
export function xgodoRef(p: { username: string; rotationUrl: string | null }): XgodoRef | null {
  if (!CONNECTION_ID.test(p.username)) return null;
  if (p.rotationUrl && !xgodoLinkId(p.rotationUrl)) return null;
  return { connectionId: p.username, linkId: xgodoLinkId(p.rotationUrl) };
}

// Provider calls, in order. `upstreamResetStep` holds how many are DONE, so a
// retry never repeats a call that already changed something at the provider.
export const RESET_STEPS = ['password', 'link', 'cut'] as const;
export type ResetStep = (typeof RESET_STEPS)[number];
export const RESET_DONE = RESET_STEPS.length;

export function nextResetStep(done: number): ResetStep | null {
  return done >= 0 && done < RESET_DONE ? RESET_STEPS[done] : null;
}

/** The proxy columns a release writes.
 *  resetOn = false: as before — back to the pool at once, markers stamped.
 *  resetOn = true: parked as RELEASED with the reset pending; `toPool` says
 *  whether the proxy returns to the pool by itself when the reset is done. */
export function releasedProxyData(now: Date, resetOn: boolean, toPool: boolean, pwHash: string | null = null) {
  if (!resetOn) {
    return toPool
      ? { status: 'AVAILABLE' as const, health: 'HEALTHY' as const, currentOrderId: null, securityResetAt: now, passwordRotatedAt: now, ipRotatedAt: now }
      : null;
  }
  return {
    status: 'RELEASED' as const, currentOrderId: null,
    upstreamResetPending: true, upstreamResetReturn: toPool, upstreamResetStep: 0,
    upstreamResetAttempts: 0, upstreamResetSince: now, upstreamResetClaimedAt: null, upstreamResetError: null,
    upstreamResetManual: false, upstreamResetPwHash: pwHash,
  };
}

/** The columns that close a reset. */
export function resetDoneData(now: Date, toPool: boolean) {
  return {
    upstreamResetPending: false, upstreamResetReturn: false, upstreamResetStep: 0,
    upstreamResetClaimedAt: null, upstreamResetError: null, securityResetAt: now,
    upstreamResetManual: false, upstreamResetPwHash: null,
    // Both values were replaced: a client change with an unknown result is settled.
    credentialChangeAt: null,
    ...(toPool ? { status: 'AVAILABLE' as const, health: 'HEALTHY' as const } : {}),
  };
}

// Retry pace: every sweep run (5 min) for the first hour, then once an hour.
// `upstreamResetClaimedAt` is the time of the last attempt; it also keeps a
// second run away while the first one is still talking to the provider.
export const RESET_FAST_ATTEMPTS = 12;
export const RESET_FAST_MS = 4 * 60 * 1000;
export const RESET_SLOW_MS = 60 * 60 * 1000;

export function resetDue(p: { upstreamResetAttempts: number; upstreamResetClaimedAt: Date | null }, now: number): boolean {
  if (!p.upstreamResetClaimedAt) return true;
  const age = now - p.upstreamResetClaimedAt.getTime();
  return age >= (p.upstreamResetAttempts >= RESET_FAST_ATTEMPTS ? RESET_SLOW_MS : RESET_FAST_MS);
}

// A run owns its proxy for RESET_LEASE_MS after the claim: nobody else — the
// next sweep, a second replica, an admin's Retry or Confirm — may touch the
// reset meanwhile. One run is cut off at RESET_RUN_BUDGET_MS, well inside the
// lease, and the lease ends before the next retry is due.
export const RESET_LEASE_MS = 3 * 60 * 1000;
export const RESET_RUN_BUDGET_MS = 90 * 1000;
// The whole sweep step. The sweep runs every 5 minutes and must not overrun.
export const RESET_BATCH_BUDGET_MS = 100 * 1000;

// A run clears the stored error when it claims and writes one when it fails:
// "claimed a moment ago and no error" = a run is working (or died without a
// word — then the lease runs out). A run that failed has let go at once.
export function resetLeased(p: { upstreamResetClaimedAt: Date | null; upstreamResetError: string | null }, now: number): boolean {
  return !!p.upstreamResetClaimedAt && !p.upstreamResetError && now - p.upstreamResetClaimedAt.getTime() < RESET_LEASE_MS;
}

// ── After the three provider steps: wait until the proxy answers ───────────
// The IP change takes the phone off the network (measured 2026-12-26: from
// 15 seconds to about 6 minutes). A proxy that returns to the pool must first
// answer one test request sent through it (lib/proxy-probe). This is not a
// provider step: `upstreamResetStep` stays at RESET_DONE while it waits, and
// nothing is stored as an error — a phone that is still coming back is normal.

/** No test request counts before this much time after the IP change: a
 *  session that was open before the change kept answering for about 11
 *  seconds after it in the live test. */
export const RESET_SETTLE_MS = 45 * 1000;
/** No answer for this long = the operators are told (the proxy stays out of
 *  sale and the checks go on). Owner decision 2026-12-26. */
export const RESET_ANSWER_LATE_MS = 15 * 60 * 1000;
/** Pace of the test requests: about every 30 seconds until RESET_ANSWER_LATE_MS,
 *  then once per sweep. */
// The time of a test is stored when it ENDS, and a failed test can take
// PROBE_TIMEOUT_MS (14 s): 12 s keeps a 30-second loop at one test per tick.
export const RESET_ANSWER_FAST_MS = 12 * 1000;
export const RESET_ANSWER_SLOW_MS = 4.5 * 60 * 1000;

type AnswerRow = { upstreamResetPending: boolean; upstreamResetStep: number; upstreamResetReturn: boolean; ipRotatedAt: Date | null; upstreamResetSince: Date | null };

/** A finished reset puts the proxy back on sale only when the release asked
 *  for it and nobody moved the proxy meanwhile (marked faulty, maintenance). */
export function resetReturnsToPool(p: { upstreamResetReturn: boolean; status: string; health: string }): boolean {
  return p.upstreamResetReturn && p.status === 'RELEASED' && p.health === 'HEALTHY';
}

/** Every provider step is saved and the reset is still open. */
export function resetStepsDone(p: { upstreamResetPending: boolean; upstreamResetStep: number }): boolean {
  return p.upstreamResetPending && p.upstreamResetStep >= RESET_DONE;
}

/** The moment the wait started: the IP change (the last provider step). */
export function answerWaitStart(p: { ipRotatedAt: Date | null; upstreamResetSince: Date | null }): number {
  return (p.ipRotatedAt ?? p.upstreamResetSince ?? new Date(0)).getTime();
}

/** none = not waiting for an answer · settling = too early for a test ·
 *  waiting = being tested · late = no answer for RESET_ANSWER_LATE_MS. */
export function answerWait(p: AnswerRow, now: number): 'none' | 'settling' | 'waiting' | 'late' {
  if (!resetStepsDone(p)) return 'none';
  const age = now - answerWaitStart(p);
  return age < RESET_SETTLE_MS ? 'settling' : age < RESET_ANSWER_LATE_MS ? 'waiting' : 'late';
}

/** The wait as the operators are told about it: 'late' ("does not answer")
 *  only when a test of THIS wait was really sent — after a restart or a long
 *  queue a proxy can be 15 minutes in with no test yet; that is 'waiting'. */
export function answerShown(p: AnswerRow & { probeAt: Date | null }, now: number): 'none' | 'settling' | 'waiting' | 'late' {
  const state = answerWait(p, now);
  if (state !== 'late') return state;
  return p.probeAt && p.probeAt.getTime() >= answerWaitStart(p) + RESET_SETTLE_MS ? 'late' : 'waiting';
}

/** Is a test request due now? `probeAt` = the last test of this proxy, of any
 *  kind; one from before the wait does not count. */
export function answerCheckDue(p: AnswerRow & { probeAt: Date | null }, now: number): boolean {
  const state = answerWait(p, now);
  if (state === 'none' || state === 'settling') return false;
  const from = answerWaitStart(p) + RESET_SETTLE_MS;
  if (!p.probeAt || p.probeAt.getTime() < from) return true;
  return now - p.probeAt.getTime() >= (state === 'waiting' ? RESET_ANSWER_FAST_MS : RESET_ANSWER_SLOW_MS);
}

/** The resets the sweep may attempt now, as a database filter — the limit of
 *  one run must count only rows that are really attempted, else rows that
 *  wait for an admin or for the hourly retry would block all newer ones. */
export function resetQueueWhere(now: number) {
  return {
    // Rows whose provider steps are all saved only wait for a test answer:
    // they are not provider work (runResetAnswerChecks handles them).
    upstreamResetPending: true, upstreamResetManual: false, upstreamResetStep: { lt: RESET_DONE },
    OR: [
      { upstreamResetClaimedAt: null },
      { upstreamResetAttempts: { lt: RESET_FAST_ATTEMPTS }, upstreamResetClaimedAt: { lte: new Date(now - RESET_FAST_MS) } },
      { upstreamResetAttempts: { gte: RESET_FAST_ATTEMPTS }, upstreamResetClaimedAt: { lte: new Date(now - RESET_SLOW_MS) } },
    ],
  };
}

/** Does this proxy need a reset before it may return to the pool?
 *  Yes when a client left it at or after its last finished reset. */
export function needsResetBeforePool(lastReleasedAt: Date | null, securityResetAt: Date | null): boolean {
  if (!lastReleasedAt) return false;
  return !securityResetAt || securityResetAt.getTime() <= lastReleasedAt.getTime();
}

/** What an admin may do by hand with a waiting reset. Decided from the proxy
 *  itself (is it an Xgodo proxy, how far did the system get), never from what
 *  is convenient: a proxy whose sessions the system did not cut never goes
 *  back to the pool on an admin's click alone.
 *  - close: not an Xgodo proxy. The admin changed the credentials at its
 *    provider; their word closes the reset, and the proxy returns to the pool
 *    if the release asked for that.
 *  - handover: an Xgodo proxy on which the system changed nothing yet. The
 *    admin changed the password by hand; the system does the rest.
 *  - override: any Xgodo proxy — "close without the system". The reset is
 *    closed, the proxy STAYS released; the admin checks it before a return to
 *    the pool. The way out when the provider never recovers or the line is
 *    retired. */
export type ManualOptions = { close: boolean; handover: boolean; override: boolean };
export function manualOptions(p: { xgodo: boolean; canRun: boolean; step: number; hasLink: boolean }): ManualOptions {
  // step > 0 = the system already worked on it as an Xgodo proxy; whatever
  // its fields say now (an Edit can change them), it is not a plain close.
  const touched = p.step > 0;
  if (!p.xgodo && !touched) return { close: true, handover: false, override: false };
  // No handover without a rotation link: the system could not do "the rest".
  return { close: false, handover: p.xgodo && p.canRun && !touched && p.hasLink, override: true };
}

/** A rotation URL that points at Xgodo but not in the one shape the API can
 *  use (https://xgodo.com/ip-rotate/<24 hex>). Saved like that, the proxy
 *  would silently stop being resettable. */
export function xgodoLinkShapeError(rotationUrl: string | null | undefined): string | null {
  if (!rotationUrl) return null;
  let host = '';
  try { host = new URL(rotationUrl).hostname.toLowerCase(); } catch { return null; }
  if (host !== XGODO_ROTATE_HOST && !host.endsWith(`.${XGODO_ROTATE_HOST}`)) return null;
  return xgodoLinkId(rotationUrl) ? null : `An Xgodo rotation link must look like https://${XGODO_ROTATE_HOST}/ip-rotate/<link id> — copy it from the Xgodo device page as it is.`;
}

export const RESET_COPY = {
  noLink: 'This Xgodo proxy has no rotation link. The system needs one: it cuts the sessions of the previous client by an IP change through that link. Copy the link from the Xgodo device page with Edit, then press Retry.',
  wrongPhone: 'The rotation link that was saved on this proxy belongs to another phone at Xgodo. The system replaced that link there (that is how it found out) and removed it from this proxy; no IP was changed. Copy the link of THIS proxy\'s phone from the Xgodo device page with Edit, then press Retry. If the other phone\'s link was in use somewhere, take its new one from the Xgodo device page.',
  sharedLink: 'Another proxy has the same rotation link saved',
  unknownPhone: 'Xgodo changed the rotation link but did not say which phone the new link belongs to, so the system cannot be sure an IP change through it cuts the sessions of this proxy. Check the link on the Xgodo device page, save it with Edit, then press Retry.',
  linkGone: 'Xgodo does not know the stored rotation link any more (it was changed there, and the new one was not saved here). Copy the new link from the Xgodo device page with Edit, then press Retry.',
  samePassword: 'The password saved on this proxy is still the one the previous client had. Change it at the provider, save the new one here with Edit, then confirm.',
  running: 'A reset run is working on this proxy right now. Try again in a few minutes.',
  waitForSystem: 'The system already started this reset and finishes it by itself — use Retry. If the provider cannot finish it, use "Close without the system".',
  editWhileRunning: 'A reset run is working on this proxy right now and may change these values. Try again in a few minutes.',
  editStale: 'The password or the rotation link of this proxy changed after you opened this form (the credential reset saved new values). Reload the page and edit again.',
  resetOpen: 'has a credential reset waiting — finish it first',
  refuseDelete: 'The credential reset of this proxy is not finished — finish or confirm it first, then delete.',
  notLinked: 'Not an Xgodo proxy (login or rotation link has another shape). Change the password and the rotation link at the provider by hand, save them here, then confirm the manual reset.',
  noToken: 'XGODO_API_TOKEN is not set on the server, so the system cannot work on this reset. It waits.',
  refuseReturn: 'The credential reset of this proxy is not finished. Wait for it, retry it, or confirm a manual reset.',
  noAnswer: 'The password, the rotation link and the IP are changed, but the proxy does not answer a test request sent through it. The system keeps testing and returns the proxy to the pool by itself when it answers. Check the phone if this lasts.',
  answerChip: 'Waits for answer',
  // Not NO_ANSWER_LABEL: that name belongs to the background health check
  // (its own tab and counter); this proxy is in the reset queue.
  lateChip: 'Reset: no answer',
  pendingChip: 'Reset queued',
  failedChip: 'Reset failed',
} as const;

/** Admin-facing state of a pending reset. */
export function resetState(p: { upstreamResetPending: boolean; upstreamResetError: string | null }): 'none' | 'pending' | 'failed' {
  if (!p.upstreamResetPending) return 'none';
  return p.upstreamResetError ? 'failed' : 'pending';
}
