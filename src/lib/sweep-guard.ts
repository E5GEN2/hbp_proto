// Error isolation for the lifecycle sweep (audit 2026-12 LC-05).
//
// The sweep is the system's only time-driven job. Its steps used to await
// their DB writes bare: one order that threw (a lost unique-index race, a bad
// row, a transient connection error) aborted every later step of that tick —
// expiry of other orders, proxy release, reminders, the 72 h payment reaper —
// and nobody was told; the loop only wrote '[sweep] failed' to the console.
//
// Now every step and every per-row iteration runs through a guard that
// records the error and carries on, and one ops Telegram reports them. The
// pure parts live here so they are unit-tested (scripts/test-renewal-charge.ts).

export type SweepError = { step: string; id: string | null; message: string };

export function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/\s+/g, ' ').trim().slice(0, 200) || 'unknown error';
}

/** Stable identity of a set of failures: the same rows failing in the same
    steps on the next tick is the same incident, whatever order they came in. */
export function errorSignature(errors: SweepError[]): string {
  return [...new Set(errors.map(e => `${e.step}|${e.id ?? ''}`))].sort().join(',');
}

/** The sweep runs every 5 minutes; a failure must not page every run.
    - The same set of failures repeats once an hour.
    - A different set alerts sooner, but never less than MIN_ALERT_GAP_MS
      after the last message: a fault that moves between rows (a short pool, a
      flapping database) gives a new set on every run.
    The caller keeps `last` across clean runs, so a failure that comes and
    goes is throttled the same way; the entry simply ages out. */
export const REPEAT_ALERT_MS = 3_600_000;
export const MIN_ALERT_GAP_MS = 15 * 60_000;

export function shouldAlert(
  last: { signature: string; at: number } | null, signature: string, nowMs: number,
): boolean {
  if (!signature) return false;
  if (!last) return true;
  const since = nowMs - last.at;
  if (since < MIN_ALERT_GAP_MS) return false;
  return last.signature !== signature || since >= REPEAT_ALERT_MS;
}

// The ops chat uses parse_mode HTML — an unescaped '<' in a DB error text
// would make Telegram reject the whole message.
function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const MAX_LINES = 8;

export function formatSweepAlert(errors: SweepError[]): string {
  const head = `⚠️ <b>Sweep: ${errors.length} ${errors.length === 1 ? 'error' : 'errors'} this run</b>`;
  const lines = errors.slice(0, MAX_LINES).map(e => `• ${esc(e.step)}${e.id ? ` · ${esc(e.id)}` : ''} — ${esc(e.message)}`);
  const more = errors.length > MAX_LINES ? [`… and ${errors.length - MAX_LINES} more`] : [];
  const tail = 'The other orders and steps of this run were processed. The failing ones are retried on the next run (every 5 minutes). Details are in the server log under [sweep].';
  return [head, ...lines, ...more, tail].join('\n');
}

// Proxies that are out of sale until a PERSON acts (a credential reset the
// system cannot do) are not errors of a run: they get their own reminder,
// outside the error alert and its throttle. Sent at once when the number
// grows, then every RESET_REMINDER_MS while any wait.
export const RESET_REMINDER_MS = 3 * 3_600_000;

export function shouldRemindResets(last: { ids: string[]; at: number } | null, ids: string[], nowMs: number): boolean {
  if (ids.length === 0) return false;
  if (!last) return true;
  // A proxy that was not in the last delivered message → tell at once.
  const known = new Set(last.ids);
  return ids.some(id => !known.has(id)) || nowMs - last.at >= RESET_REMINDER_MS;
}

export function formatResetReminder(manualIds: string[], noTokenIds: string[], noAnswerIds: string[] = []): string {
  const list = (ids: string[]) => `${ids.slice(0, 10).map(esc).join(', ')}${ids.length > 10 ? '…' : ''}`;
  const lines: string[] = [manualIds.length || noTokenIds.length ? '🔑 <b>Proxies out of sale: credential reset needs a person</b>' : '🔑 <b>Proxies out of sale after the credential reset</b>'];
  if (manualIds.length) {
    lines.push(`• ${manualIds.length} ${manualIds.length === 1 ? 'proxy waits' : 'proxies wait'} for an admin (the system does not retry these): ${list(manualIds)}`);
  }
  if (noTokenIds.length) {
    lines.push(`• ${noTokenIds.length} Xgodo ${noTokenIds.length === 1 ? 'proxy waits' : 'proxies wait'} because XGODO_API_TOKEN is not set on the server: ${list(noTokenIds)}`);
  }
  if (noAnswerIds.length) {
    lines.push(`• ${noAnswerIds.length} ${noAnswerIds.length === 1 ? 'proxy has' : 'proxies have'} new credentials but ${noAnswerIds.length === 1 ? 'does' : 'do'} not answer a test request for 15 minutes or more (the system keeps testing; check the phone): ${list(noAnswerIds)}`);
  }
  lines.push('Admin → Proxies → Reset queue. This reminder repeats every 3 hours while any wait.');
  return lines.join('\n');
}

/** `take` consecutive items of `xs`, starting at `turn` and wrapping round. */
export function rotate<T>(xs: T[], take: number, turn: number): T[] {
  if (xs.length <= take) return xs;
  const start = ((turn % xs.length) + xs.length) % xs.length;
  return Array.from({ length: take }, (_, i) => xs[(start + i) % xs.length]);
}
