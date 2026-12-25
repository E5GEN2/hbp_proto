// Bulk actions on the admin Proxies list: one table of rules for the buttons
// (which selected rows an action applies to) and for the server action (which
// kinds exist, how many rows one call may carry). Pure — no database.
//
// The eligibility here is a UI hint only. Every row still goes through the
// same single-proxy function the proxy page uses (transitions.ts), in its own
// transaction, and that function is the authority: a row it refuses comes back
// in `failed` with its message and the other rows are not affected.

export const PROXY_BULK_KINDS = [
  'returnToPool', 'markHealthy', 'maintenanceOn', 'maintenanceOff', 'release', 'markFaulty', 'delete',
] as const;
export type ProxyBulkKind = (typeof PROXY_BULK_KINDS)[number];

/** Rows one bulk call may carry (the list shows at most 100 per page). */
export const PROXY_BULK_MAX = 100;
/** Rows the browser sends per server call. A full page goes as several short
    requests: a dropped request loses the report of one chunk, not of the run. */
export const PROXY_BULK_CHUNK = 20;
export function proxyBulkChunks(ids: string[], size = PROXY_BULK_CHUNK): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}
/** Page sizes the Proxies list offers. */
export const PROXY_PAGE_SIZES = [12, 50, 100] as const;
export function proxyPageSize(raw: string | undefined): number {
  const n = parseInt(raw ?? '', 10);
  return (PROXY_PAGE_SIZES as readonly number[]).includes(n) ? n : PROXY_PAGE_SIZES[0];
}

/** Typed by the admin to confirm a bulk delete. */
export const PROXY_BULK_DELETE_PHRASE = 'DELETE';

export type ProxyBulkRow = { id: string; status: string; currentOrderId: string | null; resetPending?: boolean };

export function proxyBulkEligible(kind: ProxyBulkKind, p: ProxyBulkRow): boolean {
  switch (kind) {
    // Not while the credential reset at the provider still waits.
    case 'returnToPool': return p.status === 'RELEASED' && !p.resetPending;
    case 'markHealthy': return p.status === 'FAULTY';
    case 'maintenanceOn': return p.status === 'AVAILABLE' || p.status === 'ASSIGNED';
    case 'maintenanceOff': return p.status === 'MAINTENANCE';
    case 'release': return p.status === 'ASSIGNED' || p.status === 'FAULTY';
    case 'markFaulty': return p.status !== 'FAULTY';
    // A proxy that serves an order cannot be deleted: Release or Replace first.
    case 'delete': return !p.currentOrderId && p.status !== 'ASSIGNED' && p.status !== 'PROVISIONING' && !p.resetPending;
  }
}

export const PROXY_BULK_NEEDS_REASON: Record<ProxyBulkKind, boolean> = {
  returnToPool: false, markHealthy: false, maintenanceOn: false, maintenanceOff: false,
  release: false, markFaulty: true, delete: true,
};

export const PROXY_BULK_DONE: Record<ProxyBulkKind, string> = {
  returnToPool: 'Returned to pool', markHealthy: 'Marked healthy', maintenanceOn: 'Maintenance started',
  maintenanceOff: 'Maintenance ended', release: 'Released', markFaulty: 'Marked faulty', delete: 'Deleted',
};

// queued = done, but the proxy first waits for the credential reset at the
// provider and enters the pool after it (a subset of ok).
export type ProxyBulkResult = { ok: string[]; failed: { id: string; error: string }[]; queued?: string[] };

/** Validates the input of one bulk call; returns the cleaned id list. */
export function checkProxyBulkInput(kind: unknown, ids: unknown, reason: unknown): { kind: ProxyBulkKind; ids: string[]; reason: string } {
  if (typeof kind !== 'string' || !(PROXY_BULK_KINDS as readonly string[]).includes(kind)) throw new Error('Unknown bulk action');
  if (!Array.isArray(ids) || ids.some(i => typeof i !== 'string' || !i.trim() || i.length > 40)) throw new Error('Bad proxy list');
  const clean = [...new Set((ids as string[]).map(i => i.trim()))];
  if (clean.length === 0) throw new Error('No proxies selected');
  if (clean.length > PROXY_BULK_MAX) throw new Error(`At most ${PROXY_BULK_MAX} proxies per bulk action`);
  const why = typeof reason === 'string' ? reason.trim().slice(0, 500) : '';
  if (PROXY_BULK_NEEDS_REASON[kind as ProxyBulkKind] && !why) throw new Error('A reason is required');
  return { kind: kind as ProxyBulkKind, ids: clean, reason: why };
}

/** One line for the toast / result panel. */
export function proxyBulkSummary(kind: ProxyBulkKind, r: ProxyBulkResult): string {
  const total = r.ok.length + r.failed.length;
  const q = r.queued?.length ?? 0;
  return `${PROXY_BULK_DONE[kind]} · ${r.ok.length}/${total} done${q ? ` · ${q} of them wait for the credential reset first` : ''}${r.failed.length ? ` · ${r.failed.length} not done` : ''}`;
}
