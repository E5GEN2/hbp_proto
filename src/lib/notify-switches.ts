import { prisma } from './prisma';
import { NOTIFY_KEY, notifyLocked, readNotifyState, type EmailKind, type NotifyState, type OpsAlertKind } from './notify-rules';

// Settings → Notifications, read at send time. The row is cached for a few
// seconds: one send must not cost one query, and a switch must still take
// effect almost at once (the save action clears the cache). The cache is on
// globalThis so that every server bundle (actions, routes, the background
// job) shares one copy. If the row cannot be read the answer is ON — a
// database problem must not silence alerts.
const TTL_MS = 10_000;
type Store = { cache: { at: number; state: NotifyState } | null; gen: number };
const g = globalThis as { __odataiNotify?: Store };
const store: Store = (g.__odataiNotify ??= { cache: null, gen: 0 });

export async function loadNotifyState(fresh = false): Promise<NotifyState> {
  const now = Date.now();
  if (!fresh && store.cache && now - store.cache.at < TTL_MS) return store.cache.state;
  const gen = store.gen;
  try {
    const row = await prisma.systemSetting.findUnique({ where: { key: NOTIFY_KEY } });
    const state = readNotifyState(row?.value);
    // A save that landed while this read was running wins: its cleared cache
    // must not be filled again with the older row.
    if (gen === store.gen) store.cache = { at: now, state };
    return state;
  } catch {
    const state = store.cache?.state ?? readNotifyState(null);
    // Kept for one more period, so a burst of sends during a database
    // problem does not run one failing query each.
    if (gen === store.gen) store.cache = { at: now, state };
    return state;
  }
}
export function clearNotifyCache() { store.cache = null; store.gen++; }

// A locked kind never waits for the database.
export async function opsAlertOn(kind: OpsAlertKind): Promise<boolean> { return notifyLocked('ops', kind) ? true : (await loadNotifyState()).ops[kind]; }
export async function emailOn(kind: EmailKind): Promise<boolean> { return notifyLocked('email', kind) ? true : (await loadNotifyState()).email[kind]; }
