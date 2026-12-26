import { prisma } from './prisma';
import { NOTIFY_KEY, readNotifyState, type EmailKind, type NotifyState, type OpsAlertKind } from './notify-rules';

// Settings → Notifications, read at send time. The row is cached for a few
// seconds: one send must not cost one query, and a switch must still take
// effect almost at once (the save action clears the cache; the app runs as
// one server process). If the row cannot be read the answer is ON — a
// database problem must not silence alerts.
const TTL_MS = 10_000;
let cache: { at: number; state: NotifyState } | null = null;

export async function loadNotifyState(fresh = false): Promise<NotifyState> {
  const now = Date.now();
  if (!fresh && cache && now - cache.at < TTL_MS) return cache.state;
  try {
    const row = await prisma.systemSetting.findUnique({ where: { key: NOTIFY_KEY } });
    cache = { at: now, state: readNotifyState(row?.value) };
    return cache.state;
  } catch {
    return cache?.state ?? readNotifyState(null);
  }
}
export function clearNotifyCache() { cache = null; }

export async function opsAlertOn(kind: OpsAlertKind): Promise<boolean> { return (await loadNotifyState()).ops[kind]; }
export async function emailOn(kind: EmailKind): Promise<boolean> { return (await loadNotifyState()).email[kind]; }
