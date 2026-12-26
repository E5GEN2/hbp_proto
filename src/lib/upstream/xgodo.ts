// Xgodo v2 Client API — the calls the portal needs. Server only.
// Docs: https://xgodo.com/docs (text mirror /docs/llm.txt), read 2026-12-25.
// One Bearer token per Xgodo account, with full account rights: it lives only
// in the XGODO_API_TOKEN env variable. Nothing here logs a password, a token
// or a rotation link.

const LIVE_BASE = 'https://xgodo.com/api/v2';
// A local stand may point the driver at a mock server. Never in production:
// the account token must not go anywhere but Xgodo.
function base(): string {
  const o = process.env.XGODO_API_BASE;
  return o && process.env.NODE_ENV !== 'production' ? o : LIVE_BASE;
}
const TIMEOUT_MS = 15_000;
const ROTATE_TIMEOUT_MS = 30_000;

export class XgodoError extends Error {
  constructor(message: string, readonly status: number, readonly retryable: boolean) { super(message); }
}

export function xgodoConfigured(): boolean {
  return !!process.env.XGODO_API_TOKEN;
}

async function call<T>(path: string, body: Record<string, unknown>, opts: { voidAnswer?: boolean; timeoutMs?: number } = {}): Promise<T> {
  const token = process.env.XGODO_API_TOKEN;
  if (!token) throw new XgodoError('XGODO_API_TOKEN is not set', 0, true);
  let res: Response;
  try {
    res = await fetch(`${base()}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS),
      cache: 'no-store',
    });
  } catch (e) {
    throw new XgodoError(`Xgodo ${path}: no answer (${(e as Error)?.name || 'network error'})`, 0, true);
  }
  let json: Record<string, unknown> | null = null;
  let empty = false;
  try {
    const text = await res.text();
    empty = text.trim() === '';
    if (!empty) json = JSON.parse(text);
  } catch { /* not JSON */ }
  if (!res.ok || json?.success === false) {
    // The provider's own message is short text; keep it, bounded.
    const msg = String(json?.message ?? json?.msg ?? json?.error ?? '').slice(0, 160);
    throw new XgodoError(`Xgodo ${path}: HTTP ${res.status}${msg ? ` — ${msg}` : ''}`, res.status, res.status >= 500 || res.status === 429);
  }
  // A 2xx answer that is not a JSON object (an interstitial or maintenance
  // page served with 200) is NOT a success: nothing proves the call happened.
  // The docs show no answer body for the calls that return nothing
  // (whitelist remove): an EMPTY 2xx is their success.
  if (empty && opts.voidAnswer) return {} as T;
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new XgodoError(`Xgodo ${path}: HTTP ${res.status} without a JSON answer`, 0, true);
  }
  return json as T;
}

export type XgodoConnection = {
  connectionId: string; deviceId: string | null;
  authMode?: string; whitelistCount?: number;
};

/** Every proxy connection of the account. The answer also carries each
 *  password; it is dropped here on purpose. */
export async function listConnections(): Promise<XgodoConnection[]> {
  const j = await call<{ connections?: Record<string, unknown>[] }>('/devices/connections/list', {});
  return (j.connections ?? []).map(c => ({
    connectionId: String(c.connectionId), deviceId: c.deviceId ? String(c.deviceId) : null,
    authMode: typeof c.authMode === 'string' ? c.authMode : undefined, whitelistCount: typeof c.whitelistCount === 'number' ? c.whitelistCount : undefined,
  }));
}

/** The password Xgodo has for one connection NOW. Used only to settle a
 *  password change whose answer was lost. null = no such connection. */
export async function connectionPassword(connectionId: string): Promise<string | null> {
  const j = await call<{ connections?: Record<string, unknown>[] }>('/devices/connections/list', {});
  const c = (j.connections ?? []).find(x => String(x.connectionId) === connectionId);
  return c && typeof c.password === 'string' && c.password ? c.password : null;
}

/** What Xgodo last heard from a phone. `online` is the phone's app talking
 *  to Xgodo — it does NOT prove that the proxy through the phone works (only
 *  a request through the proxy does). null = the account has no such phone. */
export async function deviceStatus(deviceId: string): Promise<{ name: string | null; online: boolean; agentConnected: boolean } | null> {
  const token = process.env.XGODO_API_TOKEN;
  if (!token) throw new XgodoError('XGODO_API_TOKEN is not set', 0, true);
  let res: Response;
  try {
    res = await fetch(`${base()}/devices/status?remote_device_id=${encodeURIComponent(deviceId)}`, {
      headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS), cache: 'no-store',
    });
  } catch (e) {
    throw new XgodoError(`Xgodo /devices/status: no answer (${(e as Error)?.name || 'network error'})`, 0, true);
  }
  let json: { success?: unknown; devices?: unknown } | null = null;
  try { json = await res.json(); } catch { /* not JSON */ }
  if (!res.ok || !json || json.success !== true || !Array.isArray(json.devices)) {
    throw new XgodoError(`Xgodo /devices/status: HTTP ${res.status}${res.ok ? ' without a device list' : ''}`, res.ok ? 0 : res.status, res.ok || res.status >= 500 || res.status === 429);
  }
  // The filter is the provider's; the id is matched here again all the same.
  const d = (json.devices as Record<string, unknown>[]).find(x => x && x.remote_device_id === deviceId);
  if (!d) return null;
  return { name: typeof d.name === 'string' ? d.name.slice(0, 60) : null, online: d.online === true, agentConnected: d.agent_connected === true };
}

/** Traffic of ONE phone, one row per UTC day (the raw rows; parsed by
 *  parseTrafficRows). Always for one phone: without `deviceId` the provider
 *  runs one query per phone of the account, which took minutes and ended in
 *  HTTP 502 (measured 2026-12-26). 30 days of one phone take about 17 s, two
 *  days under 1 s — so the caller chooses the time limit. The rows are the
 *  phone's total: the provider does not split them by connection. */
export async function deviceBandwidth(deviceId: string, from: Date, to: Date, timeoutMs: number): Promise<unknown> {
  const j = await call<{ rows?: unknown }>('/devices/proxy-bandwidth', { deviceId, from: from.toISOString(), to: to.toISOString(), groupBy: 'day' }, { timeoutMs });
  return j.rows;
}

/** New password, chosen by Xgodo. Open sessions keep the old one until they
 *  close — see triggerRotation. */
export async function rotatePassword(connectionId: string): Promise<string> {
  const j = await call<{ password?: unknown }>('/devices/connections/password/rotate', { connection_id: connectionId });
  if (typeof j.password !== 'string' || !j.password) throw new XgodoError('Xgodo password/rotate: no password in the answer', 200, false);
  return j.password;
}

/** New rotation link; the old URL stops working at once. */
export async function rotateLink(linkId: string): Promise<{ id: string; url: string; deviceId: string | null }> {
  const j = await call<{ link?: { id?: unknown; url?: unknown; device_id?: unknown } }>('/devices/ip-rotation/links/rotate', { link_id: linkId });
  const id = j.link?.id, url = j.link?.url;
  if (typeof id !== 'string' || typeof url !== 'string') throw new XgodoError('Xgodo links/rotate: no link in the answer', 200, false);
  return { id, url, deviceId: typeof j.link?.device_id === 'string' ? j.link.device_id : null };
}

/** Changes the IP of the phone behind a rotation link (the phone toggles
 *  airplane mode). Every session that runs through the phone ends — the only
 *  provider action that does that (measured 2026-12-26). The link itself is
 *  the credential: no token is sent. Always the canonical Xgodo address, never
 *  a stored URL as it is. */
export async function triggerRotation(linkId: string): Promise<void> {
  const o = process.env.XGODO_API_BASE;
  const origin = o && process.env.NODE_ENV !== 'production' ? new URL(o).origin : 'https://xgodo.com';
  let res: Response;
  try {
    res = await fetch(`${origin}/ip-rotate/${encodeURIComponent(linkId)}`, { signal: AbortSignal.timeout(ROTATE_TIMEOUT_MS), cache: 'no-store', redirect: 'manual' });
  } catch (e) {
    throw new XgodoError(`Xgodo IP change: no answer (${(e as Error)?.name || 'network error'})`, 0, true);
  }
  let json: Record<string, unknown> | null = null;
  try { json = JSON.parse(await res.text()); } catch { /* not JSON */ }
  const ok = res.ok && !!json && typeof json === 'object' && json.success === true;
  if (ok) return;
  // A redirect is never followed: the link is a credential and goes to Xgodo only.
  if (res.status >= 300 && res.status < 400) throw new XgodoError(`Xgodo IP change: HTTP ${res.status} — the link address answers with a redirect; the portal does not follow it`, res.status, true);
  const msg = String(json?.message ?? json?.msg ?? json?.error ?? '').slice(0, 160);
  // 404 = the link does not exist (any more). Everything else — the phone is
  // offline, a cool-down, a server error — may pass: keep trying.
  throw new XgodoError(`Xgodo IP change: HTTP ${res.status}${msg ? ` — ${msg}` : ' without a success answer'}`, res.status === 404 ? 404 : res.ok ? 0 : res.status, res.status !== 404);
}

export async function listWhitelist(connectionId: string): Promise<string[]> {
  const j = await call<{ ips?: unknown[] }>('/devices/connections/whitelist/list', { connection_id: connectionId });
  return (j.ips ?? []).filter((x): x is string => typeof x === 'string');
}

/** Adds one address to the connection's list. Repeating it is safe (the
 *  provider only updates the label). On a login+password connection the
 *  first entry makes the proxy refuse every address that is not listed. */
export async function addWhitelist(connectionId: string, pattern: string, label: string): Promise<void> {
  await call('/devices/connections/whitelist/add', { connection_id: connectionId, pattern, label }, { voidAnswer: true });
}

export async function removeWhitelist(connectionId: string, pattern: string): Promise<void> {
  await call('/devices/connections/whitelist/remove', { connection_id: connectionId, pattern }, { voidAnswer: true });
}
