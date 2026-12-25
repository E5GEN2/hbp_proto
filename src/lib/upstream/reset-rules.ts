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

/** null = this proxy cannot be reset through the API (not an Xgodo login, or a
 *  rotation link of another provider): an admin resets it by hand. */
export function xgodoRef(p: { username: string; rotationUrl: string | null }): XgodoRef | null {
  if (!CONNECTION_ID.test(p.username)) return null;
  if (p.rotationUrl && !xgodoLinkId(p.rotationUrl)) return null;
  return { connectionId: p.username, linkId: xgodoLinkId(p.rotationUrl) };
}

// Provider calls, in order. `upstreamResetStep` holds how many are DONE, so a
// retry never repeats a call that already changed something at the provider.
export const RESET_STEPS = ['password', 'link', 'detach', 'attach'] as const;
export type ResetStep = (typeof RESET_STEPS)[number];
export const RESET_DONE = RESET_STEPS.length;

export function nextResetStep(done: number): ResetStep | null {
  return done >= 0 && done < RESET_DONE ? RESET_STEPS[done] : null;
}

/** The proxy columns a release writes.
 *  resetOn = false: as before — back to the pool at once, markers stamped.
 *  resetOn = true: parked as RELEASED with the reset pending; `toPool` says
 *  whether the proxy returns to the pool by itself when the reset is done. */
export function releasedProxyData(now: Date, resetOn: boolean, toPool: boolean) {
  if (!resetOn) {
    return toPool
      ? { status: 'AVAILABLE' as const, health: 'HEALTHY' as const, currentOrderId: null, securityResetAt: now, passwordRotatedAt: now, ipRotatedAt: now }
      : null;
  }
  return {
    status: 'RELEASED' as const, currentOrderId: null,
    upstreamResetPending: true, upstreamResetReturn: toPool, upstreamResetStep: 0,
    upstreamResetAttempts: 0, upstreamResetSince: now, upstreamResetClaimedAt: null, upstreamResetError: null,
  };
}

/** The columns that close a reset. */
export function resetDoneData(now: Date, toPool: boolean) {
  return {
    upstreamResetPending: false, upstreamResetReturn: false, upstreamResetStep: 0,
    upstreamResetClaimedAt: null, upstreamResetError: null, securityResetAt: now,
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

export const RESET_COPY = {
  notLinked: 'Not an Xgodo proxy (login or rotation link has another shape). Change the password and the rotation link at the provider by hand, save them here, then confirm the manual reset.',
  noToken: 'XGODO_API_TOKEN is not set on the server. The reset waits; nothing was changed at the provider.',
  refuseReturn: 'The credential reset of this proxy is not finished. Wait for it, retry it, or confirm a manual reset.',
  pendingChip: 'Reset pending',
  failedChip: 'Reset failed',
} as const;

/** Admin-facing state of a pending reset. */
export function resetState(p: { upstreamResetPending: boolean; upstreamResetError: string | null }): 'none' | 'pending' | 'failed' {
  if (!p.upstreamResetPending) return 'none';
  return p.upstreamResetError ? 'failed' : 'pending';
}
