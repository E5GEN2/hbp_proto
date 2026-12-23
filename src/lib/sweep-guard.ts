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

/** `take` consecutive items of `xs`, starting at `turn` and wrapping round. */
export function rotate<T>(xs: T[], take: number, turn: number): T[] {
  if (xs.length <= take) return xs;
  const start = ((turn % xs.length) + xs.length) % xs.length;
  return Array.from({ length: take }, (_, i) => xs[(start + i) % xs.length]);
}
