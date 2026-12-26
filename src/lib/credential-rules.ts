// A client changes the password or the rotation link of a rented proxy:
// the rules and the texts. Pure (no database, no network) — shared by the
// server actions, the client portal and the tests.

/** Changes of one kind per proxy per client in CRED_WINDOW_MS (owner decision 2026-12-26). */
export const CRED_DAILY_MAX = 3;
export const CRED_WINDOW_MS = 24 * 60 * 60 * 1000;
/** One change at a time per proxy. A change that died (deploy, crash) frees
 *  the proxy after this time; the credential reset waits the same time. */
export const CRED_BUSY_MS = 90 * 1000;

export type CredKind = 'password' | 'link';

/** Log actions. A row of CRED_DONE[kind] by the client = one counted change. */
export const CRED_DONE: Record<CredKind, string> = { password: 'PROXY.CLIENT_PASSWORD_CHANGE', link: 'PROXY.CLIENT_LINK_CHANGE' };
export const CRED_FAILED = 'PROXY.CLIENT_CREDENTIAL_FAILED';

export function credLeft(used: number): number {
  return Math.max(0, CRED_DAILY_MAX - Math.max(0, Math.floor(used)));
}

/** True while a change that started at `at` still holds the proxy. */
export function credBusy(at: Date | null | undefined, now: number): boolean {
  return !!at && now - at.getTime() < CRED_BUSY_MS;
}

/** When the oldest counted change leaves the window: the next free slot. */
export function credNextAt(times: Date[], now: number): Date | null {
  const inWindow = times.map(t => t.getTime()).filter(t => now - t < CRED_WINDOW_MS).sort((a, b) => a - b);
  if (inWindow.length < CRED_DAILY_MAX) return null;
  return new Date(inWindow[inWindow.length - CRED_DAILY_MAX] + CRED_WINDOW_MS);
}

export function credWaitText(next: Date, now: number): string {
  const min = Math.max(1, Math.ceil((next.getTime() - now) / 60_000));
  return min >= 90 ? `${Math.round(min / 60)} hours` : `${min} min`;
}

export const CRED_COPY = {
  limit: (kind: CredKind, wait: string) =>
    `You changed the ${kind === 'password' ? 'password' : 'rotation URL'} of this proxy ${CRED_DAILY_MAX} times in the last 24 hours. The next change is possible in ${wait}.`,
  notAvailable: 'This cannot be changed for this proxy right now. Contact support if you need new credentials.',
  busy: 'Another change is running on this proxy. Try again in a minute.',
  failedTooOften: 'This change failed several times for this proxy. Try again in an hour, or contact support.',
  provider: 'The proxy provider did not answer. Nothing was changed. Try again in a few minutes.',
  // The provider call may have been applied, and the portal could not find out.
  // No answer, and the provider still had the old password when asked twice.
  passwordUncertain: 'The proxy provider did not answer. The password is probably unchanged. If the proxy stops accepting it, press "Reset password" again.',
  passwordUnknown: 'We could not confirm the new password. If the proxy stops accepting the password shown here, press "Reset password" again or contact support.',
  linkUnknown: 'We could not confirm the new rotation URL. If the URL shown here stopped working, contact support.',
  linkLost: 'The rotation URL of this proxy needs a fix on our side. Support was told; contact us if you need it soon.',
  noLink: 'This proxy has no rotation URL.',
  // Confirm dialogs. Every sentence is true for the provider (measured 2026-12-26).
  passwordConfirm: (hasLink: boolean) => hasLink
    ? 'The proxy gets a new password. The portal then changes the IP of the proxy, and that closes every open connection.'
    : 'The proxy gets a new password. Open connections are not closed.',
  passwordImpact: (hasLink: boolean, whitelistOn: boolean): string[] => [
    'The current password stops working. Update it in every tool that uses this proxy.',
    hasLink
      ? 'The proxy gets a new IP and does not answer for about one minute.'
      : 'This proxy has no rotation URL, so the portal cannot close open connections: they run on the old password until they close.',
    ...(whitelistOn ? ['Your IP whitelist is on: listed addresses connect without the password, before and after the change.'] : []),
    `Limit: ${CRED_DAILY_MAX} changes per proxy in 24 hours.`,
  ],
  linkConfirm: 'The proxy gets a new rotation URL.',
  linkImpact: (): string[] => [
    'The current URL stops working at once. Update it in every tool that calls it.',
    'The password, the IP and open connections do not change.',
    `Limit: ${CRED_DAILY_MAX} changes per proxy in 24 hours.`,
  ],
} as const;
