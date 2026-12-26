// Client IP whitelist of a proxy: the pure rules. No database, no network —
// tested in scripts/test-whitelist.ts.
//
// How the provider (Xgodo) treats the list of a login+password connection
// (docs read 2026-12-25, measured live on 2026-12-26): while the list is empty the proxy accepts any
// address with its login and password. From the first entry on, ONLY the
// listed addresses can connect, and their password is not checked. A change
// takes effect in 2 to 4 seconds. The provider itself also accepts ranges,
// IPv6 and private addresses; the portal does not.
// The portal shows exactly that and promises nothing else.
import { normalizeIpOrCidr } from './ip';

/** Entries per proxy (owner decision 2026-12-26). */
export const WHITELIST_MAX = 25;
/** The label the entries carry at the provider. Never a client name. */
export const WHITELIST_PROVIDER_LABEL = 'odatai portal';

export type WhitelistEntry = { ok: true; value: string } | { ok: false; error: string };

const v4 = (s: string): number[] | null => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  return m ? m.slice(1).map(Number) : null;
};

/** True for an address that can be the source of a connection from the
 *  internet. Private, loopback, link-local, carrier NAT, documentation,
 *  multicast and reserved ranges cannot: listing one would only lock the
 *  client out. */
export function publicV4(ip: string): boolean {
  const o = v4(ip);
  if (!o || o.some(n => n > 255)) return false;
  const [a, b, c] = o;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

/** One entry as the client typed it → the stored form, or why not.
 *  Single public IPv4 addresses only (owner decision 2026-12-26: no ranges). */
export function whitelistEntry(raw: unknown): WhitelistEntry {
  const s = String(raw ?? '').trim();
  const n = normalizeIpOrCidr(s);
  if (!n.ok) return { ok: false, error: n.error === 'Not a valid IPv4 or IPv6 address' ? 'Not a valid IP address' : n.error };
  if (n.value.includes('/')) return { ok: false, error: 'Enter one IP address, not a range' };
  if (n.value.includes(':')) return { ok: false, error: 'IPv6 addresses are not supported. Enter an IPv4 address' };
  if (!publicV4(n.value)) return { ok: false, error: 'This is a private or reserved address. Enter the public IP your requests come from' };
  return { ok: true, value: n.value };
}

/** The visitor's own address, when it is one the whitelist can hold. */
export function suggestedIp(header: string | null | undefined): string | null {
  const first = String(header ?? '').split(',')[0].trim();
  const e = whitelistEntry(first);
  return e.ok ? e.value : null;
}

/** What to change at the provider so that its list equals the portal's. */
export function whitelistDiff(portal: string[], provider: string[]): { add: string[]; remove: string[] } {
  const want = new Set(portal), have = new Set(provider);
  return { add: [...want].filter(x => !have.has(x)).sort(), remove: [...have].filter(x => !want.has(x)).sort() };
}

export const WHITELIST_COPY = {
  off: 'The list is empty: this proxy accepts any IP address with its login and password.',
  on: 'Only the listed IP addresses can use this proxy. They connect without the password. Every other address is refused, with the password too.',
  first: 'After you add the first address, this proxy works ONLY from the listed addresses, and they connect without the password. Programs that connect from another address stop working at once.',
  shared: 'Everybody who connects from a listed address can use this proxy without the password. Do not list an address you share with others (a public VPN, an office or a mobile network).',
  unsure: 'Xgodo did not confirm the change. The address is on your list and is applied within a few minutes. Remove it if you do not want it.',
  notAvailable: 'The IP whitelist is not available for this proxy. Contact support.',
  busy: 'The whitelist could not be changed right now. Nothing was changed. Try again in a minute.',
  checkOff: 'Not available while the IP whitelist is on: our servers are not on your list, so they cannot send a test request through this proxy.',
} as const;
