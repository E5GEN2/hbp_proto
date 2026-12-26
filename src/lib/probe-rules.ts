// Proxy health check — the pure rules (no network, no database).
// A check is one real request sent THROUGH the proxy. Its result is stored on
// the proxy next to, never instead of, `Proxy.health`: health stays the
// operator's decision (Mark faulty), a check only measures.

/** Where a check stopped.
 *  relay   — the proxy server did not accept the TCP connection
 *  auth    — the proxy server refused the login or password
 *  tunnel  — login accepted, but no connection through the phone
 *  timeout — no result in time
 *  target  — the tunnel opened, but no valid answer came back through it */
export type ProbeFail = 'relay' | 'auth' | 'tunnel' | 'timeout' | 'target';
export type ProbeResult =
  | { ok: true; ms: number; ip: string }
  | { ok: false; ms: number; fail: ProbeFail };

/** The whole check, both targets included. */
export const PROBE_TIMEOUT_MS = 14_000;
/** A check result matters to the operators only for proxies in service. */
export const PROBE_ALERT_STATUSES = ['ASSIGNED', 'AVAILABLE'] as const;
/** "No answer" as a database filter. The chip, the tab, its counter, the
 *  dashboard row and the operator message all mean exactly this set. */
export const NO_ANSWER_WHERE = { upstreamResetPending: false, probeFails: { gte: 3 }, status: { in: ['ASSIGNED', 'AVAILABLE'] as ('ASSIGNED' | 'AVAILABLE')[] } };

/** This many failed BACKGROUND checks in a row = the proxy "does not answer"
 *  (about 15 minutes at one check per 5-minute sweep): chip, filter, one alert. */
export const PROBE_ALERT_FAILS = 3;
export const NO_ANSWER_LABEL = 'No answer';

export function noAnswer(p: { probeFails: number; status: string; upstreamResetPending?: boolean }): boolean {
  return !p.upstreamResetPending && p.probeFails >= PROBE_ALERT_FAILS && (PROBE_ALERT_STATUSES as readonly string[]).includes(p.status);
}

/** Admin wording of a failed check. */
export function probeFailText(fail: ProbeFail): string {
  switch (fail) {
    case 'relay': return 'the proxy server did not accept the connection';
    case 'auth': return 'the proxy server refused the login or password';
    case 'tunnel': return 'the login was accepted, but the proxy server could not open a connection through the phone (phone offline, or its IP is changing)';
    case 'timeout': return 'no answer in time';
    case 'target': return 'the connection opened, but no answer came back through it';
  }
}

/** Client wording: what it means for them, no internals. */
export function probeClientText(fail: ProbeFail): string {
  return fail === 'auth'
    ? 'The proxy refused the login and password. Copy the credentials again from this page.'
    : 'The proxy did not answer a test request. If you changed the IP a moment ago, wait a minute and check again.';
}

const FAILS: readonly string[] = ['relay', 'auth', 'tunnel', 'timeout', 'target'];
export function asProbeFail(v: string | null | undefined): ProbeFail | null {
  return v && FAILS.includes(v) ? (v as ProbeFail) : null;
}

/** One line for a log or a toast. `withMs` = false for client-facing text. */
export function probeSummary(r: ProbeResult, withMs = true): string {
  if (r.ok) return `answers${withMs ? ` in ${r.ms} ms` : ''} · exit IP ${r.ip}`;
  return `no answer — ${probeFailText(r.fail)}`;
}

export type ProbeSource = 'background' | 'manual';

/** How one result moves the run of failed checks.
 *  Only background checks lengthen the run, so "N in a row" keeps one meaning
 *  (N sweeps). Any success ends it — a manual one too.
 *  becameDown: this result is the one that reaches the alert threshold.
 *  recovered: the proxy was past the threshold and answers again. */
export function nextProbeRun(prevFails: number, ok: boolean, source: ProbeSource): { fails: number; becameDown: boolean; recovered: boolean } {
  if (ok) return { fails: 0, becameDown: false, recovered: prevFails >= PROBE_ALERT_FAILS };
  if (source !== 'background') return { fails: prevFails, becameDown: false, recovered: false };
  const fails = prevFails + 1;
  return { fails, becameDown: fails === PROBE_ALERT_FAILS, recovered: false };
}

/** The proxy columns one result writes. */
export function probeColumns(r: ProbeResult, at: Date, prevFails: number, source: ProbeSource) {
  const run = nextProbeRun(prevFails, r.ok, source);
  return {
    probeAt: at, probeOk: r.ok, probeMs: r.ms, probeFails: run.fails,
    ...(r.ok ? { probeIp: r.ip, probeError: null, probeOkAt: at } : { probeError: r.fail }),
  };
}

/** Statuses in which a proxy that does not answer is news for the operators:
 *  it is sold (a client waits) or about to be sold. A faulty, released or
 *  maintenance proxy is expected to be silent. */


const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The operators' message: proxies that stopped answering, and proxies from
 *  an earlier message that answer again. */
export function formatProbeAlert(down: { id: string; status: string; orderId: string | null }[], back: string[]): string {
  const lines: string[] = [];
  if (down.length) {
    lines.push(`📡 <b>${down.length === 1 ? 'A proxy does' : `${down.length} proxies do`} not answer</b> (${PROBE_ALERT_FAILS} background checks in a row)`);
    for (const d of down.slice(0, 15)) {
      lines.push(`• ${esc(d.id)} — ${d.status === 'ASSIGNED' ? `rented${d.orderId ? ` (${esc(d.orderId)})` : ''}` : 'free, in the pool'}`);
    }
    if (down.length > 15) lines.push(`…and ${down.length - 15} more`);
    lines.push('Nothing was changed: status and replacement are your decision. Admin → Proxies → No answer.');
  }
  if (back.length) {
    lines.push(`✅ ${back.length === 1 ? 'Answers' : 'Answer'} again: ${back.slice(0, 15).map(esc).join(', ')}${back.length > 15 ? '…' : ''}`);
  }
  return lines.join('\n');
}

/** Run `fn` over `items`, at most `n` at a time. Never rejects: a thrown item
 *  gives null. */
export async function mapPool<T, R>(items: T[], n: number, fn: (item: T) => Promise<R>): Promise<(R | null)[]> {
  const out: (R | null)[] = new Array(items.length).fill(null);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) {
      try { out[i] = await fn(items[i]); } catch { out[i] = null; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
  return out;
}
