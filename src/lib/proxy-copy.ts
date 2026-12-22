// Operator-facing wording for the manual proxy Release action. One source for
// the single and the bulk dialog so they cannot drift apart again (audit
// OPS-01: both said "returns to the available pool" while releaseProxy parks
// the proxy as RELEASED and only Return to pool makes it AVAILABLE).
//
// Every line states what releaseProxy (src/lib/transitions.ts) does:
//   - open assignments are closed (reason CANCEL, detail "Admin released");
//   - the proxy becomes RELEASED — assign and auto-fill only take AVAILABLE;
//   - no credential / IP rotation marker is stamped (Return to pool stamps them);
//   - the order's provisioning exception is recounted and the client is told.
export const RELEASE_PROXY_COPY: { single: string; bulk: string; impact: string[] } = {
  // Release is also offered for a FAULTY proxy that serves no order, so the
  // order / client lines are conditional.
  single: 'The proxy is parked as Released; if it serves an order, it is detached from that order. It is not sellable until you click Return to pool on it.',
  bulk: 'The selected proxies are parked as Released; any that serve an order are detached from it. They are not sellable until you click Return to pool on them.',
  impact: [
    'Proxy status → RELEASED (not AVAILABLE)',
    'Open assignment, if any, is closed — that client loses the proxy and gets a notice',
    'An active order is flagged as short of proxies until a replacement is assigned — by you, or by auto-fill when that setting is on',
    'Credential / IP reset markers are stamped later, by Return to pool',
  ],
};

// Mark faulty with auto-replace on: when a replacement is found, markProxyFaulty
// moves the assignment and overwrites the status FAULTY with RELEASED (health
// stays OFFLINE). Same parked state as Release — say so (audit OPS-01 review).
export const FAULTY_REPLACED_NOTE = 'old proxy parked as Released — not sellable until Return to pool';
