// Pure rules of the client checkout shared by the page and the place route.

// ── Plans a client may buy as a NEW order (audit PUR-03) ───────────────────
// The checkout page lists only these; the place route must refuse the rest,
// or a client can buy a hidden plan by posting its id. Renewals are exempt:
// they keep the terms of the order they extend.
export function planOpenToClients(
  plan: { active: boolean; deletedAt: Date | null; visibility: string; region: string } | null | undefined,
  liveRegions: ReadonlySet<string>,
): boolean {
  return !!plan && plan.active && !plan.deletedAt && plan.visibility === 'PUBLIC' && liveRegions.has(plan.region);
}

// ── Checkout auto-renew preset (audit PUR-02) ──────────────────────────────
// An explicit ?autoExtend=1|0 in the URL is the client's own choice (it is
// written there only after the client touched the switch). Without it the
// plan's "Auto-renew default" applies.
export function autoExtendChoiceFromUrl(raw: string | undefined): boolean | null {
  return raw === '1' ? true : raw === '0' ? false : null;
}
