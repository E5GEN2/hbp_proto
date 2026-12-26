import type { EmailKind } from './notify-rules';
import { opsAlertOn } from './notify-switches';
import { prisma } from './prisma';
import { fmtDate } from './date';
import { attemptAutoRenew } from './auto-renew';
import { sendEmail, autoRenewedEmail, autoRenewFailedGraceEmail, autoRenewFailedExpiredEmail, renewalReminderEmail, incidentEmail } from './email';
import { sendTelegram, sendAdminTelegram } from './telegram';
import { autoBackfillEnabled, autoReleaseEnabled } from './runtime-flags';
import { backfillOrderProxies, refreshProvisionException } from './transitions';
import { failAwaitingPayment } from './settle-payment';
import { reconcileCryptoPayments } from './np-reconcile';
import { loadTierGraceHours, orderGraceHours, loadReminderDefaultHours, effectiveReminderHours } from './grace';
import { planTermMs, isPromoPlan } from './plan-term';
import { applyCustomExpiry } from './new-order-policy';
// The bucket classifier lives beside the display taxonomy (status revision
// phase 3) — one set of window boundaries for the queue and the chips.
import { orderBucket } from './order-signals';
import { DUTY_EXCEPTIONS, dutyDiedWithTerm } from './end-order';
import { heldPastGrace } from './renewal-charge';
import { releaseProxyRow } from './upstream/release';
import { releasedProxyData } from './upstream/reset-rules';
import { runUpstreamResets, runResetAnswerChecks, answerWatch } from './upstream/reset';
import { runTrafficSync } from './proxy-traffic';
import { reconcileWhitelists } from './proxy-whitelist';
import { runProxyProbes, probeAlertLists, markProbeAlerts } from './proxy-health';
import { formatProbeAlert } from './probe-rules';
import { errorMessage, errorSignature, shouldAlert, formatSweepAlert, shouldRemindResets, formatResetReminder, type SweepError } from './sweep-guard';
import { UNVERIFIED_ACCOUNT_TTL_DAYS, UNVERIFIED_PURGE_BATCH, purgeDetail } from './abuse-guard';
import { maskEmail } from './auth-audit';
import { purgeOldTrackEvents } from './track';
import { TRACK_RETENTION_DAYS, TRACK_PURGE_BATCH } from './track-events';

/**
 * The system's only time-driven job (audit B-1). Idempotent — safe to run at any
 * frequency; every step re-checks state and only writes on change.
 *
 *   1. ACTIVE orders past `expiresAt`: auto-renew orders get a charge attempt
 *      first (portal balance only — no card leg, see auto-renew.ts; retried every 24h
 *      inside the plan's grace window, during which the order STAYS ACTIVE) —
 *      only then EXPIRED. Non-auto-renew orders expire immediately as before.
 *      Assignments are PRESERVED through the grace window — the client keeps
 *      using the proxies (LIFECYCLE_CONTRACT l.87).
 *   1b. Once grace is fully over, step 1b RELEASES the proxies back to the
 *      pool (reason ORDER_EXPIRED, security-reset stamps) — credentials
 *      vanish from the client portal at that moment. Renewal of an order
 *      whose proxies were released re-provisions fresh ones
 *      (reprovisionRenewedOrder); while proxies are still bound (in grace)
 *      renewal is a plain term extension. Client grace = 0 → release on
 *      the tick after expiry. Kill-switch: autoReleaseAfterGrace flag.
 *   1b′. Duty exceptions (PAID_NOT_PROVISIONED / REPLACEMENT_PENDING /
 *      RENEWAL_FAULTY_PROXY) on an EXPIRED order past grace holding no proxies
 *      are cleared (ORDER.EXCEPTION_CLEAR) — the same rule "End order now"
 *      applies; nothing could act on them any more.
 *   1c. Pre-renewal reminders: non-auto-renew ACTIVE orders inside their
 *      effective reminder window (client override → plan → global default,
 *      lib/grace.ts) get ONE bell notification + email per term
 *      (lastReminderAt gates; renewals reset it).
 *   2. renewalBucket classifier — drives admin Renewals tabs + dashboard
 *      Expiring-soon: H24 / D3 / D7 for approaching expiry, GRACE while inside
 *      the plan's grace window after expiry, EXPIRED past it. RENEWED is sticky
 *      until the order re-enters the ≤7d window.
 *   3. AWAITING payments older than 72h expire. TOPUP deposits flip to FAILED
 *      (resurrectable — a real deposit paid on day 4–7 still credits when the
 *      finished IPN arrives; NOWPayments addresses live ~7 days, and settle
 *      only resurrects a FAILED charge — a CANCELLED one is swallowed by
 *      idempotency and the money is lost). ORDER payments → CANCELLED, and
 *      their still-NEW orders are cancelled too. Owner crypto-deposit-expiry
 *      policy 2026-08-07 (scope: deposits).
 *
 * A payment in flight for a renewal (lib/renewal-charge.ts) HOLDS steps 1 and
 * 1b: while the client's crypto renewal is being confirmed, or funds are under
 * verification, there is no "auto-renew failed" notice, a given-up auto-renew
 * does not expire the order and the proxies are not released — bounded by
 * HOLD_AFTER_GRACE_MS from grace end (2 h when no transfer has been seen).
 *
 * Every step, and every row inside a step, runs through guard(): a failure is
 * recorded in SweepResult.errors, reported once to the ops Telegram, and the
 * rest of the run carries on (lib/sweep-guard.ts).
 *
 * Auto-renew execution signed off by the owner 2026-07-06; balance-only per
 * owner decision 2026-08-22 (balance →
 * grace/expire waterfall + email on every outcome).
 */

const AWAITING_TIMEOUT_MS = 72 * 3_600_000;
const AUTORENEW_RETRY_MS = 24 * 3_600_000;
const SWEEP_INTERVAL_MS = 5 * 60_000;
const RESET_ANSWER_LOOP_MS = 30_000;

export type SweepResult = {
  ranAt: string;
  expired: number;
  released: number;
  reminders: number;
  bucketUpdates: number;
  timedOutPayments: number;
  cancelledOrders: number;
  autoRenewed: number;
  autoRenewFailed: number;
  backfilled: number;
  reconciled: number;
  dutiesCleared: number;
  purgedAccounts: number;
  upstreamResets: number;
  // Behaviour-tracking rows past TRACK_RETENTION_DAYS deleted (step 7).
  purgedEvents?: number;
  // Steps / rows that threw in this run (LC-05). They were skipped, the rest
  // of the run completed; the next run retries them.
  errors: number;
  errorDetail?: SweepError[];
  skipped?: boolean;
};

async function notify(userId: string, title: string, kind: 'INFO' | 'WARNING' | 'SUCCESS', link: string) {
  await prisma.notification.create({
    data: { id: `n${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, userId, title, kind, link },
  });
}

// actorId null renders as "System" in the admin log table
async function log(action: string, objectType: 'ORDER' | 'PAYMENT', objectId: string, detail: string) {
  await prisma.log.create({ data: { actorId: null, action, objectType, objectId, detail } });
}

let running = false;
// Last ops alert about sweep errors — throttles a persistent failure to one
// message per hour, and any failure to one per 15 minutes, instead of one per
// 5-minute run. In-memory: a restart
// re-alerts once, which is the right bias.
let lastErrorAlert: { signature: string; at: number } | null = null;
let lastResetReminder: { ids: string[]; at: number } | null = null;
let lastProbeAlert: { key: string; at: number } | null = null;

export async function runSweep(): Promise<SweepResult> {
  const ranAt = new Date().toISOString();
  if (running) return { ranAt, expired: 0, released: 0, reminders: 0, bucketUpdates: 0, timedOutPayments: 0, cancelledOrders: 0, autoRenewed: 0, autoRenewFailed: 0, backfilled: 0, reconciled: 0, dutiesCleared: 0, purgedAccounts: 0, upstreamResets: 0, errors: 0, skipped: true };
  running = true;
  const telegramOutbox: { chatId: string | null; text: string }[] = [];
  const emailOutbox: { to: string; subject: string; html: string; text?: string; kind?: EmailKind }[] = [];
  // Error isolation (LC-05). `id` null = the step's own query or setup failed;
  // otherwise the row it was working on. The catch sits OUTSIDE every
  // transaction, so a failing iteration still rolls back as a whole.
  const errors: SweepError[] = [];
  const guard = async (step: string, id: string | null, fn: () => Promise<void>) => {
    try { await fn(); } catch (err) {
      errors.push({ step, id, message: errorMessage(err) });
      console.error(`[sweep] step "${step}"${id ? ` · ${id}` : ''} failed`, err);
    }
  };
  try {
    const now = Date.now();
    let expired = 0, released = 0, reminders = 0, bucketUpdates = 0, timedOutPayments = 0, cancelledOrders = 0;
    let autoRenewed = 0, autoRenewFailed = 0, backfilled = 0, reconciled = 0, dutiesCleared = 0, purgedAccounts = 0, upstreamResets = 0;

    // Per-tier grace hours, read once per sweep (client override applied
    // per-order below). Grace is a client attribute now (lib/grace.ts).
    const tierGrace = await loadTierGraceHours();

    // ── 0. Reconcile crypto payments against NOWPayments (IPN-independent) ───
    //   Authoritative settlement safety net: polls the NP API for open crypto
    //   payments and settles `finished` charges even when IPNs never arrive or
    //   fail signature verification (the PAY-57160 incident). Guarded so a NP
    //   outage can never abort the rest of the sweep.
    try {
      const rc = await reconcileCryptoPayments(now);
      reconciled = rc.settled;
      // The reconciler catches each payment's failure itself. Those are the
      // failures that cost money (a paid charge that cannot settle), so they
      // go into the same error report as every other step.
      for (const id of rc.failedIds) {
        errors.push({ step: '0 np-reconcile', id, message: 'failed to reconcile with NOWPayments — see [np-reconcile] in the server log' });
      }
      if (rc.settled || rc.manualReview || rc.underpaid || rc.errors || rc.lateRemainders) {
        console.log('[sweep] np-reconcile', JSON.stringify(rc));
      }
    } catch (err) {
      errors.push({ step: '0 np-reconcile', id: null, message: errorMessage(err) });
      console.error('[sweep] np-reconcile failed', err);
    }

    // ── 1. Past-due ACTIVE orders: auto-renew attempt first, then expire ────
    await guard('1 expire / auto-renew', null, async () => {
    // A SUSPENDED trial is taken too: a suspension (admin Suspend, or a client
    // block) keeps the proxy reserved and does not stop the clock, and resume
    // adds no time — so a suspended trial past its term would otherwise keep
    // its proxy out of the pool for good. Normal plans keep the old rule
    // (a suspended order waits for the admin). The same holds for a trial
    // that was resumed without its proxy: PROVISIONING with a running clock
    // (a paid, never-activated order has no expiresAt and is not selected).
    const dueOrders = await prisma.order.findMany({
      where: { expiresAt: { lte: new Date(now) }, OR: [{ status: 'ACTIVE' }, { status: { in: ['SUSPENDED', 'PROVISIONING'] }, plan: { promo: true } }] },
      include: { plan: true, client: true },
    });
    for (const o of dueOrders) await guard('1 expire / auto-renew', o.id, async () => {
      // A promo plan (Trial) has no grace and is never renewed: it expires
      // here at its due instant and step 1b releases its proxy in this same
      // run (lib/promo.ts). orderGraceHours returns 0 for it.
      const promo = isPromoPlan(o.plan);
      const graceMs = orderGraceHours(o.plan, o.client, tierGrace) * 3_600_000;
      const graceEnd = (o.expiresAt?.getTime() ?? now) + graceMs;
      const inGrace = graceMs > 0 && now < graceEnd;
      let autoRenewGaveUp = false;

      // `!promo`: a trial order never carries autoRenew (the place route and
      // the client toggle refuse it) — belt and braces for a row written any
      // other way, so a trial is never charged for a second term.
      if (o.autoRenew && !promo) {
        const lastAttempt = o.autoRenewLastAttemptAt?.getTime() ?? 0;
        if (now - lastAttempt >= AUTORENEW_RETRY_MS) {
          const outcome = await attemptAutoRenew(o);
          if (outcome.renewed) {
            autoRenewed++;
            // Receipt for money actually charged — transactional, NEVER gated
            // by emailRenewal (P1-4): that pref covers pre-expiry reminders,
            // not proof that a charge happened.
            await sendEmail({ to: o.client.email, ...autoRenewedEmail(o.id, fmtDate(outcome.newExpiry), outcome.via) });
            return; // extended — stays ACTIVE
          }
          if (outcome.alreadyRenewed) {
            // Renewed concurrently (e.g. by a balance top-up trigger) since the
            // snapshot — a no-op, not a failure: don't count it, stomp the
            // bucket/timestamp, or email the client a "top up" warning.
            return;
          }
          if (outcome.notActive) {
            // Left ACTIVE since the snapshot (admin cancel / suspend / "End
            // order now") — nothing to charge and nothing to announce: a
            // "top up and we'll retry" notice about an order that just ended
            // would be false, and the bucket/timestamp stomp below would
            // write onto a row the admin has already settled.
            return;
          }
          // A renewal payment is in flight (audit LC-04): the client's crypto
          // is visibly arriving, funds are under verification, or the client
          // opened the charge within the last 2 h and the transfer has not
          // shown yet (lib/renewal-charge.ts holdsPastGrace). That is not a
          // payment failure, whatever reason the attempt returned ("payment
          // being confirmed", or plain "insufficient balance" because they
          // chose to pay by crypto): no attempt stamp — the next run looks
          // again —, no GRACE-bucket stomp, no failure count or log, and no
          // "auto-renew failed, top up and we'll retry" notice about money
          // that is on its way. Bounded, so an unpaid charge delays the real
          // failure notice by 2 h at most.
          if (await heldPastGrace(prisma, o.id, graceEnd, now)) return;
          const firstFail = !o.autoRenewLastAttemptAt;
          // Guarded on status AND the snapshot expiry: the attempt above ran
          // (and failed) under its own lock, so an admin cancel / suspend /
          // "End order now" — or a client renewal, which keeps ACTIVE and only
          // moves expiresAt — can land between its return and this write.
          // Never stamp a settled or renewed row, and never tell the client to
          // top up for an order that just ended or was just paid for.
          const stamped = await prisma.order.updateMany({
            where: { id: o.id, status: 'ACTIVE', expiresAt: o.expiresAt! },
            data: { autoRenewLastAttemptAt: new Date(now), ...(inGrace ? { renewalBucket: 'GRACE' as const } : {}) },
          });
          if (stamped.count === 0) return;
          autoRenewFailed++;
          await log('ORDER.AUTORENEW_FAIL', 'ORDER', o.id,
            `Auto-renew failed · ${outcome.reason}${inGrace ? ` · in grace until ${new Date(graceEnd).toISOString()}` : ''}`);
          if (inGrace) {
            // First failure announces the grace window; daily retries stay
            // silent (log only) to avoid mail spam.
            if (firstFail) {
              await notify(o.clientId,
                `Auto-renew failed for ${o.id} — proxies keep working until ${fmtDate(new Date(graceEnd))}. Top up your balance and we'll retry.`,
                'WARNING', `/orders/${o.id}`);
              // Action-needed payment failure ("your service will stop") —
              // transactional (P1-4). The emailRenewal caption promises only
              // reminders; opting out must not silence a service-loss notice.
              await sendEmail({ to: o.client.email, ...autoRenewFailedGraceEmail(o.id, fmtDate(new Date(graceEnd)), outcome.reason) });
            }
            return; // keep ACTIVE through the grace window
          }
          autoRenewGaveUp = true; // no grace (or grace over) → expire below
        } else if (inGrace) {
          return; // between retries inside grace — keep ACTIVE
        } else {
          autoRenewGaveUp = true; // grace over, retry not due — expire below
        }
      }

      // About to expire an order whose grace is over while a renewal payment
      // is in flight (LC-04): the client who is paying by crypto must not read
      // "Order expired — auto-renew could not complete. Renew to get fresh
      // proxies." minutes before that payment extends the order. Hold while
      // the payment holds (bounded — renewal-charge.ts); the order stays
      // ACTIVE and is looked at again on the next run.
      //   The second arm covers every other ACTIVE order whose grace is over:
      //   one that was held as an auto-renew order and had auto-renew switched
      //   off meanwhile, and a ZERO-grace order at its due instant (for it the
      //   expiry notice says "renew to get fresh proxies", which is just as
      //   false while the payment is confirming).
      //   A non-auto-renew order INSIDE its grace is not held: it expires at
      //   its due instant by design and keeps its proxies through grace.
      const pastGrace = now >= graceEnd;
      //   A trial is never held: it has no renewal, so no payment of it can be
      //   "a renewal in flight" — a stray under-review charge of the purchase
      //   (a retired crypto address that received dust) must not keep its
      //   proxy up to 72 h past the term.
      if (!promo && (autoRenewGaveUp || pastGrace) && await heldPastGrace(prisma, o.id, graceEnd, now)) return;

      // A trial belongs to no renewal queue (there is nothing to renew).
      const bucket = orderBucket(o.plan, { expiresAt: o.expiresAt, renewalBucket: o.renewalBucket, graceHours: orderGraceHours(o.plan, o.client, tierGrace) }, now);
      // Guarded flip (no plain re-read) on status AND the snapshot expiry: an
      // admin cancel / suspend / "End order now" that landed between the
      // snapshot and here must not be overwritten, and a renewal — which keeps
      // the order ACTIVE and only moves expiresAt — must not be expired with a
      // stale-clock bucket. Neither may be followed by an "expired" notice +
      // email + log for an order that did not expire HERE (the old re-read
      // returned early from its tx but still notified and logged below).
      const flipped = await prisma.order.updateMany({
        where: { id: o.id, status: o.status, expiresAt: o.expiresAt! },
        data: { status: 'EXPIRED', renewalBucket: bucket },
      });
      if (flipped.count === 0) return; // renewed / cancelled / ended since the read
      expired++;
      // Honest next-step per grace: with a window the proxies keep working
      // until graceEnd (renew keeps THEM); without one they release on the
      // next tick and a later renewal assigns fresh ones.
      if (promo) {
        // No invitation to buy a plan for a trial that ended while suspended
        // (the client may be blocked) — the log line below is the record.
        if (o.status === 'ACTIVE') await notify(o.clientId, `Your trial ${o.id} has ended. Choose a plan to keep using a mobile proxy.`, 'INFO', '/catalog');
        await log('ORDER.EXPIRE', 'ORDER', o.id, `Trial ended · expired by sweep · was due ${o.expiresAt?.toISOString() ?? '—'} · no grace (promo plan)${o.status !== 'ACTIVE' ? ` · was ${o.status.toLowerCase()}` : ''}`);
        return;
      }
      await notify(o.clientId,
        autoRenewGaveUp
          ? `Order ${o.id} expired — auto-renew could not complete. Renew to get fresh proxies.`
          : graceMs > 0 && now < graceEnd // never print an "until" date that has passed
            ? `Order ${o.id} expired — proxies keep working until ${fmtDate(new Date(graceEnd))}; renew before then to keep them`
            : `Order ${o.id} expired on ${fmtDate(o.expiresAt)} — renew to get fresh proxies`,
        'WARNING', `/orders/${o.id}`);
      // Service-loss notice (order actually expired) — transactional, ungated
      // for the same reason as the grace-failure email above (P1-4).
      if (autoRenewGaveUp) {
        await sendEmail({ to: o.client.email, ...autoRenewFailedExpiredEmail(o.id) });
      }
      await log('ORDER.EXPIRE', 'ORDER', o.id,
        `Expired by sweep · was due ${o.expiresAt?.toISOString() ?? '—'} · bucket=${bucket ?? '—'}${autoRenewGaveUp ? ' · auto-renew exhausted' : ''}`);
    });
    });

    // ── 1b. Auto-release proxies once the grace window is fully over ────────
    //   Expiry (step 1) intentionally KEEPS assignments through grace
    //   (LIFECYCLE_CONTRACT). This returns them to the pool afterwards:
    //   assignments closed with reason ORDER_EXPIRED, proxies → AVAILABLE
    //   with the same security-reset stamps cancelOrder/returnProxyToPool
    //   use (password + IP rotation markers — the next client never inherits
    //   live credentials). Gated by the autoReleaseAfterGrace flag; until now
    //   this was a daily manual admin chore (report finding #5).
    await guard('1b release', null, async () => {
    // The autoReleaseAfterGrace switch ("custom contracts" keep their proxies)
    // does not cover a promo plan: a trial is always released at its end
    // (owner decision 2026-12-25 — "disconnect at once"). With the switch off
    // this step therefore still runs, for trial orders only.
    const releaseAll = await autoReleaseEnabled();
    {
      const stranded = await prisma.order.findMany({
        where: {
          status: 'EXPIRED', expiresAt: { not: null }, assignments: { some: { releasedAt: null } },
          ...(releaseAll ? {} : { plan: { promo: true } }),
        },
        include: { client: { select: { tier: true, graceHoursOverride: true } }, plan: { select: { promo: true } }, assignments: { where: { releasedAt: null } } },
      });
      for (const o of stranded) await guard('1b release', o.id, async () => {
        const promo = isPromoPlan(o.plan);
        const graceEnd = o.expiresAt!.getTime() + orderGraceHours(o.plan, o.client, tierGrace) * 3_600_000;
        if (now < graceEnd) return; // still inside grace — proxies stay bound
        const releasedAt = new Date(now);
        // Guarded on releasedAt: an admin "End order now" / Cancel / per-proxy
        // Release can close the same assignment between the snapshot and here
        // — never re-stamp its reason, never re-pool a proxy the admin left
        // RELEASED, and never announce a release that did not happen here.
        let n = 0;
        let resetHeld = false; let heldN = 0; // per proxy: one that had an IP whitelist is held even with the switch off
        await prisma.$transaction(async tx => {
          // Order row FIRST (the lock every renewal path takes): a contiguous
          // renewal committed since the snapshot keeps the assignments OPEN
          // and only moves the expiry — the releasedAt guard below cannot see
          // it. Re-check the committed row under the lock and leave a renewed
          // (or otherwise changed) order alone; an in-flight renewal holding
          // the lock finishes first and is then seen.
          const held = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM orders WHERE id = ${o.id} AND status = 'EXPIRED' AND "expiresAt" = ${o.expiresAt} FOR UPDATE`;
          if (held.length === 0) return;
          // A renewal payment in flight keeps these proxies (LC-04): a crypto
          // renewal can be opened until the last second of grace and takes
          // minutes to confirm — releasing now would hand the client DIFFERENT
          // proxies (or none, if the pool is short) for the term they are
          // paying to keep. Read under the order lock: every renewal writer
          // takes that lock before it inserts its charge, so a charge created
          // since the snapshot is seen here. Bounded from the END OF GRACE
          // (renewal-charge.ts): grace end + 2 h with no transfer seen, grace
          // end + 72 h with funds seen — re-opening a charge moves neither.
          // Not for a trial — it has no renewal to wait for (see step 1).
          if (!promo && await heldPastGrace(tx, o.id, graceEnd, now)) return;
          for (const a of o.assignments) {
            const r = await tx.assignment.updateMany({
              where: { id: a.id, releasedAt: null },
              data: { releasedAt, reason: 'ORDER_EXPIRED', reasonDetail: promo ? 'Trial ended — released at the end of the term' : 'Auto-released after grace window' },
            });
            if (r.count === 0) continue;
            n++;
            if ((await releaseProxyRow(tx, a.proxyId, releasedAt, { toPool: true, health: 'HEALTHY', offData: releasedProxyData(releasedAt, false, true)! })).resetPending) { resetHeld = true; heldN++; }
          }
        });
        if (n === 0) return; // all closed concurrently — nothing happened here
        released += n;
        // A trial already got its one "trial ended" notice from step 1 in this
        // same run — a second line about a grace period it never had would be
        // noise, and "Renew" is not on offer for it.
        if (!promo) await notify(o.clientId,
          `Order ${o.id}: the grace period ended and its proxies were released. Renew to get fresh proxies.`,
          'INFO', `/orders/${o.id}`);
        await log('ORDER.RELEASE', 'ORDER', o.id,
          (promo
            ? `Trial ended · released ${n} ${n === 1 ? 'proxy' : 'proxies'} at the end of the term`
            : `Auto-released ${n} ${n === 1 ? 'proxy' : 'proxies'} after grace`)
          + (resetHeld && heldN < n ? ` · ${heldN} held out of the pool until the credential reset at the provider, ${n - heldN} returned to the pool`
            : resetHeld ? ' · held out of the pool until the credential reset at the provider' : ' · pool restored, credentials/IP rotation markers stamped'));
      });
    }
    });

    // ── 1b′. Duty exceptions die with the term ──────────────────────────────
    //   PAID_NOT_PROVISIONED / REPLACEMENT_PENDING / RENEWAL_FAULTY_PROXY on an
    //   EXPIRED order past its grace window that holds no proxies: nothing can
    //   act on them any more (Assign / Replace gate on ACTIVE / PROVISIONING;
    //   a renewal re-provisions and recomputes the exception), yet they kept
    //   counting on the dashboard and the Exceptions board and reading as a
    //   Blocked step on the order page. "End order now" clears them at the end
    //   (endOrderPlan.clearDuty); the sweep now does the same at grace end.
    //   Runs AFTER 1b so the orders it just released are covered in the same
    //   tick; an order still holding proxies (auto-release off) keeps its duty
    //   — a contiguous renewal can revive it. Guarded on status + the value.
    await guard('1b-prime duty clear', null, async () => {
    const orphaned = await prisma.order.findMany({
      where: { status: 'EXPIRED', exception: { in: DUTY_EXCEPTIONS }, assignments: { none: { releasedAt: null } } },
      include: { client: { select: { tier: true, graceHoursOverride: true } }, plan: { select: { promo: true } } },
    });
    for (const o of orphaned) await guard('1b-prime duty clear', o.id, async () => {
      if (!dutyDiedWithTerm({ status: o.status, exception: o.exception, liveAssignments: 0, expiresAt: o.expiresAt, graceHours: orderGraceHours(o.plan, o.client, tierGrace) }, now)) return;
      // One transaction for the clear and its audit line (End order now parity):
      // never a cleared duty without the log, never a log without the clear.
      const cleared = await prisma.$transaction(async tx => {
        const r = await tx.order.updateMany({
          where: { id: o.id, status: 'EXPIRED', exception: o.exception },
          data: { exception: null, excInfo: null },
        });
        if (r.count === 0) return false; // renewed / ended / resolved concurrently
        await tx.log.create({ data: { actorId: null, action: 'ORDER.EXCEPTION_CLEAR', objectType: 'ORDER', objectId: o.id,
          detail: `${o.exception} cleared by sweep · term ended, grace over, no proxies held — the provisioning duty died with the term` } });
        return true;
      });
      if (!cleared) return;
      dutiesCleared++;
    });
    });

    // ── 1c. Pre-renewal reminders ────────────────────────────────────────────
    //   plan.preRenewalReminderHours was written by the plan form but never
    //   read — clients learned about expiry only after the fact. One reminder
    //   per term, for orders WITHOUT auto-renew (auto-renew orders charge
    //   automatically; their failures get dedicated grace emails).
    //   lastReminderAt gates repeats; every renewal path resets it to null,
    //   so each new term reminds once.
    await guard('1c reminder', null, async () => {
    const reminderDefault = await loadReminderDefaultHours();
    const reminderDue = await prisma.order.findMany({
      // Not a promo plan: a trial cannot be renewed, so a "renew soon" reminder
      // would point at an action that is refused.
      where: { status: 'ACTIVE', autoRenew: false, lastReminderAt: null, expiresAt: { gt: new Date(now) }, plan: { promo: false } },
      include: { plan: { select: { preRenewalReminderHours: true } }, client: { select: { email: true, emailRenewal: true, preRenewalReminderHours: true } } },
    });
    for (const o of reminderDue) await guard('1c reminder', o.id, async () => {
      // Cascade (2026-08-22): client override → plan → global Settings default.
      const hours = effectiveReminderHours(o.client.preRenewalReminderHours, o.plan.preRenewalReminderHours, reminderDefault);
      if (hours <= 0) return; // reminders explicitly off at the winning level
      if (o.expiresAt!.getTime() - now > hours * 3_600_000) return; // not in the window yet
      await prisma.order.update({ where: { id: o.id }, data: { lastReminderAt: new Date(now) } });
      reminders++;
      await notify(o.clientId,
        `Order ${o.id} expires ${fmtDate(o.expiresAt)} — renew to keep your proxies`,
        'WARNING', `/orders/${o.id}`);
      if (o.client.emailRenewal) {
        await sendEmail({ to: o.client.email, ...renewalReminderEmail(o.id, fmtDate(o.expiresAt!)) });
      }
      await log('ORDER.REMINDER', 'ORDER', o.id,
        `Pre-renewal reminder sent · expires ${o.expiresAt!.toISOString()} · window ${hours}h`);
    });
    });

    // ── 1d. Auto-fill under-provisioned orders from the pool ───────────────
    //   An ACTIVE paid order can run below its bought quantity after a proxy
    //   was marked faulty / released mid-term (report finding: released proxies
    //   never came back to deficit orders on their own). When the master switch
    //   is ON, top each such order back up from AVAILABLE proxies — respecting
    //   the order's own autoProvision snapshot (from its plan). OFF by default.
    await guard('1d backfill', null, async () => {
    if (await autoBackfillEnabled()) {
      // PROVISIONING included (Phase B finding B-3): a paid-not-provisioned
      // order — the client paid and holds NOTHING — is the deficit this flag
      // most owes a fix to, not just mid-term ACTIVE gaps.
      const deficits = await prisma.order.findMany({
        where: { status: { in: ['ACTIVE', 'PROVISIONING'] }, paymentStatus: { in: ['PAID', 'CONFIRMED', 'FREE'] }, autoProvision: true },
        include: {
          plan: { select: { carrier: true, pool: true, durationDays: true, promo: true, termHours: true } },
          client: { select: { id: true, telegramChatId: true, telegramAll: true, email: true, emailIncidents: true } },
          assignments: { where: { releasedAt: null }, select: { id: true } },
        },
        orderBy: { createdAt: 'asc' },
      });
      // Zero-proxy orders first (B-2): topping 4/5 up must not starve a client
      // who has nothing at all; ties break oldest-first via the query order.
      deficits.sort((a, b) => Number(a.assignments.length > 0) - Number(b.assignments.length > 0));
      for (const o of deficits) await guard('1d backfill', o.id, async () => {
        if (o.assignments.length >= o.qty) return; // fully provisioned
        const nowD = new Date(now);
        const outcome = await prisma.$transaction(async tx => {
          // Same TOCTOU guard as the expiry step (line ~156): the admin may
          // have cancelled/suspended this order since the findMany snapshot —
          // backfilling or activating a dead order would resurrect it to
          // ACTIVE while its refund is pending. Re-read inside the tx and use
          // ONLY the fresh row's state.
          const fresh = await tx.order.findUnique({
            where: { id: o.id },
            select: { status: true, activatedAt: true, expiresAt: true, credentialsSentAt: true, customExpiresAt: true },
          });
          if (!fresh || (fresh.status !== 'ACTIVE' && fresh.status !== 'PROVISIONING')) return null;
          const r = await backfillOrderProxies(tx, { id: o.id, qty: o.qty, region: o.region, plan: o.plan }, 'SYSTEM', nowD);
          // A PROVISIONING order that just reached full quota ACTIVATES — same
          // contract as manual Assign: term clock starts now, not at pay time.
          // A pending admin custom expiry (recreation flow) is consumed here;
          // if it passed while the order waited, fall back to the full term
          // and log (an unattended sweep must not park or kill a paid order).
          const activating = fresh.status === 'PROVISIONING' && r.fully;
          if (activating) {
            const custom = applyCustomExpiry(fresh.customExpiresAt, planTermMs(o.plan), nowD);
            // Status-guarded like the expiry step: a concurrent cancel/settle
            // between the fresh read and here must not be overwritten (R1).
            // Count checked (R2): a lost race must ROLL BACK the whole tx —
            // otherwise the just-created assignments stick to a cancelled
            // order and the client gets a false "activated" notify below.
            const flip = await tx.order.updateMany({
              where: { id: o.id, status: 'PROVISIONING' },
              data: {
                status: 'ACTIVE',
                activatedAt: fresh.activatedAt ?? nowD,
                expiresAt: fresh.expiresAt ?? custom.expiresAt,
                customExpiresAt: null,
                credentialsSentAt: fresh.credentialsSentAt ?? nowD,
              },
            });
            if (flip.count === 0) throw new Error('BACKFILL_RACE_LOST');
            if (custom.stale && fresh.expiresAt === null) {
              await tx.log.create({
                data: { actorId: 'ADM-SYS', action: 'ORDER.UPDATE', objectType: 'ORDER', objectId: o.id, detail: 'Custom expiry passed before backfill activation — full plan term applied' },
              });
            }
          }
          await refreshProvisionException(tx, o.id);
          return { ...r, activated: activating, firstFill: fresh.status === 'PROVISIONING' };
        }).catch((e: unknown) => {
          // Race-lost activation: tx rolled back (assignments included) — the
          // next tick re-reads the true state. Anything else still throws.
          if (e instanceof Error && e.message === 'BACKFILL_RACE_LOST') return null;
          throw e;
        });
        if (outcome && outcome.added > 0) {
          backfilled += outcome.added;
          const msg = outcome.activated
            ? `Order ${o.id} activated — ${o.qty} ${o.qty === 1 ? 'proxy' : 'proxies'} ready`
            : outcome.fully
              ? `Order ${o.id}: ${outcome.added} replacement ${outcome.added === 1 ? 'proxy' : 'proxies'} assigned — back to full ${o.qty}.`
              : outcome.firstFill
                ? `Order ${o.id}: ${outcome.live}/${o.qty} proxies assigned; the rest will follow as the pool refills.`
                : `Order ${o.id}: ${outcome.added} replacement ${outcome.added === 1 ? 'proxy' : 'proxies'} assigned (${outcome.live}/${o.qty}); the rest will follow as the pool refills.`;
          await notify(o.clientId, msg, outcome.activated ? 'SUCCESS' : 'INFO', `/orders/${o.id}`);
          telegramOutbox.push({ chatId: o.client.telegramAll ? o.client.telegramChatId : null, text: `✅ ${msg}` });
          // The faulty/release incident emails promise "we'll notify you when
          // it's ready" — this backfill IS that resolution, so it must close
          // the thread on the email channel too (review find). Only on the
          // thread-closing event (full again / activated): partial refills can
          // repeat every sweep tick as the pool trickles in — that would spam.
          if (o.client.emailIncidents && (outcome.fully || outcome.activated)) {
            emailOutbox.push({ to: o.client.email, ...incidentEmail(
              outcome.activated ? `Order ${o.id} activated` : `Proxies restored on order ${o.id}`,
              [`${msg}.`], `/orders/${o.id}`, 'View order'),
              // The same event as a delivery by an admin: one switch for both.
              kind: 'proxiesReady' });
          }
          await log('ORDER.BACKFILL', 'ORDER', o.id,
            `Auto-filled ${outcome.added} ${outcome.added === 1 ? 'proxy' : 'proxies'} from pool · now ${outcome.live}/${o.qty}`);
        }
      });
    }
    });

    // ── 2. Re-classify renewal buckets (ACTIVE approaching + EXPIRED aging) ─
    await guard('2 bucket', null, async () => {
    const classifiable = await prisma.order.findMany({
      where: { status: { in: ['ACTIVE', 'EXPIRED'] }, expiresAt: { not: null } },
      select: { id: true, expiresAt: true, renewalBucket: true, client: { select: { tier: true, graceHoursOverride: true } }, plan: { select: { promo: true } } },
    });
    for (const o of classifiable) await guard('2 bucket', o.id, async () => {
      // A trial belongs to no renewal queue — its bucket stays null.
      const bucket = orderBucket(o.plan, { expiresAt: o.expiresAt, renewalBucket: o.renewalBucket, graceHours: orderGraceHours(o.plan, o.client, tierGrace) }, now);
      if (bucket !== o.renewalBucket) {
        await prisma.order.update({ where: { id: o.id }, data: { renewalBucket: bucket } });
        bucketUpdates++;
      }
    });
    });

    // ── 3. Time out stale AWAITING payments after 72h ──────────────────────
    //   Scope: NOWPayments charges only. Admin-arranged out-of-band payments
    //   (Bank transfer, Comp, off-portal crypto) are a different provider and
    //   routinely take longer than 72h — the sweep must not cancel an order
    //   whose wire is simply in transit (audit C7); an admin settles or cancels
    //   those. Dev-only mock charges ('CoinPayments', created only when NP is
    //   unconfigured) are likewise left alone — they never occur in prod.
    //   Since the webhook no longer fails expired-no-funds charges (10-min
    //   window = open cart), this sweep is the ONE place an abandoned crypto
    //   charge dies.
    //   BOTH kinds now flip to FAILED (via failAwaitingPayment for deposits;
    //   inline for orders, which ALSO cancel their still-NEW order): FAILED is
    //   resurrectable, so a genuinely-late payment (NP addresses live ~7d)
    //   still credits when a finished IPN / reconcile lands — CANCELLED was a
    //   money black hole (settle refuses it, the reconciler never re-polls it;
    //   audit C1/C8/C13). A late finished on a FAILED charge whose order is
    //   CANCELLED is parked for manual review by settle, not silently renewed.
    //   A charge carrying a funds signal (npStatus partially_paid) is parked
    //   in MANUAL_REVIEW instead of dying — failing it would tell the client
    //   "nothing was received" about money that partially arrived (audit C9/C12).
    await guard('3 payment timeout', null, async () => {
    const stale = await prisma.payment.findMany({
      where: {
        status: 'AWAITING', provider: 'NOWPayments',
        createdAt: { lte: new Date(now - AWAITING_TIMEOUT_MS) },
      },
      include: { order: { select: { id: true, status: true, clientId: true } } },
    });
    for (const p of stale) await guard('3 payment timeout', p.id, async () => {
      if (p.npStatus === 'partially_paid') {
        const upd = await prisma.payment.updateMany({ where: { id: p.id, status: 'AWAITING' }, data: { status: 'MANUAL_REVIEW' } });
        if (upd.count > 0) {
          timedOutPayments++;
          await prisma.log.create({
            data: { actorId: null, action: 'PAYMENT.PARTIAL', objectType: 'PAYMENT', objectId: p.id, detail: 'Sweep: 72h window closed on a partially-paid charge — parked for manual review' },
          });
        }
        return;
      }
      if (p.kind === 'TOPUP') {
        // Deposit: fail (resurrectable), don't cancel. No external HTTP inside
        // — failAwaitingPayment only writes the bell + log in its own tx.
        const r = await failAwaitingPayment(p.id, 'expired — no payment within 3 days');
        if (r.changed) timedOutPayments++;
        return;
      }
      // ── ORDER payment: FAIL the charge (resurrectable) AND cancel the still-
      //   NEW order, both writes guarded. Optimistic concurrency: a late
      //   `finished` IPN can settle THIS payment and activate its NEW order
      //   between the snapshot and here. The payment flip is a status-guarded
      //   updateMany that ALSO excludes a since-arrived partial signal (audit
      //   C12 — re-checked in-tx, not from the stale snapshot); the order is
      //   re-read IN-tx so a since-activated order is never cancelled. Both in
      //   one tx so a failed payment never orphans a still-NEW order.
      const done = await prisma.$transaction(async tx => {
        const res = await tx.payment.updateMany({
          // ⚠️ NULL-SAFETY: a bare `NOT { npStatus: 'partially_paid' }` (and
          // equally `not:`) is SQL `npStatus <> '…'`, which is NULL — i.e. not
          // true — for a NULL npStatus. Since a never-polled charge has NULL
          // there, the whole reaper would silently no-op on exactly the rows
          // it exists for. Spell the null arm out (re-review C4/C9).
          where: {
            id: p.id, status: 'AWAITING',
            OR: [{ npStatus: null }, { npStatus: { not: 'partially_paid' } }],
          },
          data: { status: 'FAILED' },
        });
        if (res.count === 0) return null; // settled / partial arrived / moved out of AWAITING — leave it
        await tx.log.create({ data: { actorId: null, action: 'PAYMENT.FAIL', objectType: 'PAYMENT', objectId: p.id, detail: 'Sweep: no confirmation within 72h — failed (resurrectable if paid late)' } });
        if (!p.orderId) return { orderCancelled: false };
        const ord = await tx.order.findUnique({ where: { id: p.orderId }, select: { status: true, clientId: true } });
        if (ord?.status !== 'NEW') return { orderCancelled: false }; // activated since the snapshot — keep it
        await tx.order.update({
          where: { id: p.orderId },
          data: { status: 'CANCELLED', paymentStatus: 'CANCELLED', cancelledAt: new Date(now), cancelledReason: 'Payment window expired (72h)', autoRenew: false, renewalBucket: null },
        });
        await tx.notification.create({
          data: { id: `n${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, userId: ord.clientId, title: `Order ${p.orderId} was cancelled — payment wasn't received within 72 hours`, kind: 'INFO', link: `/orders/${p.orderId}` },
        });
        await tx.log.create({ data: { actorId: null, action: 'ORDER.CANCEL', objectType: 'ORDER', objectId: p.orderId, detail: 'Cancelled by sweep — payment window expired' } });
        return { orderCancelled: true };
      });
      if (done) {
        timedOutPayments++;
        if (done.orderCancelled) cancelledOrders++;
      }
    });
    });

    // ── 3b. Reap abandoned NEW orders whose charge already died ────────────
    //   A NEW order whose payment went FAILED (a real 'failed' IPN) has no
    //   AWAITING charge for step 3 to find, so it lingers NEW (audit: ORD-36349).
    //   Reap only after the LATEST charge has been dead for 72h — NOT the order
    //   age (a 4-day-old order whose fresh retry just failed still has its
    //   Retry surfaces up; cancelling it minutes later contradicts the bell's
    //   "you can retry" promise, audit C4). The updateMany is guarded on
    //   status NEW AND paymentStatus FAILED so a concurrent repay (which
    //   re-arms paymentStatus to AWAITING) makes the reap no-op (audit C16).
    await guard('3b dead new order', null, async () => {
    const deadNew = await prisma.order.findMany({
      where: { status: 'NEW', paymentStatus: 'FAILED' },
      select: { id: true, clientId: true },
    });
    for (const o of deadNew) await guard('3b dead new order', o.id, async () => {
      const done = await prisma.$transaction(async tx => {
        const live = await tx.payment.findFirst({
          // Refund states are "live" too: an order whose payment is being
          // refunded must not be auto-cancelled with a "window expired" bell
          // while the money is still going back to the client (review C).
          where: { orderId: o.id, status: { in: ['AWAITING', 'MANUAL_REVIEW', 'CONFIRMED', 'REFUND_REQUESTED', 'REFUND_IN_PROGRESS'] } }, select: { id: true },
        });
        if (live) return false; // being paid / under review / settled — leave it
        // Age off the newest charge, not the order: a just-failed retry keeps
        // the order alive until ITS 72h elapses.
        const latest = await tx.payment.findFirst({
          where: { orderId: o.id }, orderBy: { createdAt: 'desc' }, select: { status: true, createdAt: true },
        });
        if (!latest || latest.status !== 'FAILED' || latest.createdAt.getTime() > now - AWAITING_TIMEOUT_MS) return false;
        const res = await tx.order.updateMany({
          where: { id: o.id, status: 'NEW', paymentStatus: 'FAILED' },
          data: { status: 'CANCELLED', paymentStatus: 'CANCELLED', cancelledAt: new Date(now), cancelledReason: 'Payment window expired (72h)', autoRenew: false, renewalBucket: null },
        });
        if (res.count === 0) return false;
        await tx.notification.create({
          data: { id: `n${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, userId: o.clientId, title: `Order ${o.id} was cancelled — payment wasn't received within 72 hours`, kind: 'INFO', link: `/orders/${o.id}` },
        });
        await tx.log.create({ data: { actorId: null, action: 'ORDER.CANCEL', objectType: 'ORDER', objectId: o.id, detail: 'Cancelled by sweep — payment window expired (dead charge)' } });
        return true;
      });
      if (done) cancelledOrders++;
    });
    });

    // ── 4. Purge expired email-verification rows ───────────────────────────
    //   issueVerification is create-only (the durable resend cap counts rows),
    //   so abandoned/expired challenges never self-delete — they only go inert.
    //   Reap them here to bound table growth (already-verified users' rows are
    //   deleted at completeVerification time).
    await guard('4 purge verification tokens', null, async () => {
    await prisma.emailVerificationToken.deleteMany({ where: { expiresAt: { lt: new Date(now) } } });
    });

    // ── 5. Client-bell retention (owner rule): notifications live 7 days ────
    //   The Notification table only feeds the client bell (/api/notifications);
    //   the admin ops-bell derives from live queues and stores nothing, so this
    //   purge cannot touch admin signals.
    await guard('5 purge notifications', null, async () => {
    await prisma.notification.deleteMany({ where: { createdAt: { lt: new Date(now - 7 * 86_400_000) } } });
    });

    // ── 6. Remove accounts whose email was never confirmed ─────────────────
    //   Such an account cannot open the portal, order or pay; it only fills
    //   the Clients list (probe of 2026-12-13 left 19 of them). Left alone:
    //     • anything an admin touched — blocked, risk-flagged, given a tier,
    //       discount or grace override, edited (any CLIENT log row written by
    //       somebody else) or noted. A purge must not undo a block: the same
    //       email could then simply register again;
    //     • an account whose owner is doing something right now — a valid
    //       verification code or reset link, or a sign-in / reset request in
    //       the last 24 hours;
    //     • an account with a linked Telegram chat.
    //   The column filter is repeated inside the DELETE and the log / note
    //   checks inside its transaction, so an account that confirms its email
    //   or gains a row between the read and the delete is left alone — and
    //   the RESTRICT foreign keys on orders, payments, invoices and the ledger
    //   would refuse the delete anyway. The account's AUTH log rows stay
    //   (actor set NULL); one CLIENT.DELETE row per account is written in the
    //   same transaction as its delete.
    await guard('6 purge unverified accounts', null, async () => {
      const stale = {
        role: 'CLIENT' as const, emailVerifiedAt: null, balance: 0,
        status: 'ACTIVE' as const, risk: 'NONE' as const, riskNote: null, blockedAt: null,
        tier: 'STANDARD' as const, clientDiscountPct: null, graceHoursOverride: null, telegramChatId: null,
        createdAt: { lt: new Date(now - UNVERIFIED_ACCOUNT_TTL_DAYS * 86_400_000) },
        emailVerificationTokens: { none: { expiresAt: { gt: new Date(now) } } },
        passwordResetTokens: { none: { usedAt: null, expiresAt: { gt: new Date(now) } } },
        orders: { none: {} }, payments: { none: {} }, invoices: { none: {} }, balanceLedger: { none: {} },
        tickets: { none: {} }, ticketReplies: { none: {} }, proxyWhitelistEntries: { none: {} },
      };
      // Ids of `ids` that an admin edited or noted, or whose owner was active
      // in the last 24 h. These live in tables with a plain objectId (no
      // relation), so they cannot be part of `stale`.
      const dayAgo = new Date(now - 86_400_000);
      const protectedAmong = async (db: Pick<typeof prisma, 'log' | 'entityNote'>, ids: string[]) => {
        const [notes, logs] = await Promise.all([
          db.entityNote.findMany({ where: { objectType: 'CLIENT', objectId: { in: ids } }, select: { objectId: true } }),
          db.log.findMany({
            where: {
              objectId: { in: ids },
              OR: [
                { objectType: 'CLIENT', actorId: { not: null } },
                { objectType: 'AUTH', action: { in: ['AUTH.LOGIN', 'AUTH.RESET_REQUEST'] }, at: { gte: dayAgo } },
              ],
            },
            select: { objectId: true, actorId: true, objectType: true },
          }),
        ]);
        const out = new Set(notes.map(n => n.objectId));
        // A CLIENT row the client wrote about itself (profile, prefs) is not an admin change.
        for (const l of logs) if (l.objectId && (l.objectType === 'AUTH' || l.actorId !== l.objectId)) out.add(l.objectId);
        return out;
      };
      // Every candidate id first, the batch cut AFTER the protected ones are
      // taken out — otherwise 50 noted accounts at the head of the list would
      // fill every batch and stop the purge for good.
      const all = await prisma.user.findMany({ where: stale, select: { id: true, email: true, createdAt: true }, orderBy: { createdAt: 'asc' }, take: 5_000 });
      if (!all.length) return;
      const keep = await protectedAmong(prisma, all.map(u => u.id));
      const batch = all.filter(u => !keep.has(u.id)).slice(0, UNVERIFIED_PURGE_BATCH);
      // Row by row under its own guard: one refused delete must not stop the rest.
      for (const u of batch) {
        await guard('6 purge unverified accounts', u.id, async () => {
          const done = await prisma.$transaction(async tx => {
            if ((await protectedAmong(tx, [u.id])).size) return false;
            const res = await tx.user.deleteMany({ where: { ...stale, id: u.id } });
            if (!res.count) return false;
            await tx.log.create({
              data: { actorId: null, action: 'CLIENT.DELETE', objectType: 'CLIENT', objectId: u.id, detail: purgeDetail({ maskedEmail: maskEmail(u.email), createdAt: u.createdAt }) },
            });
            return true;
          });
          if (done) purgedAccounts++;
        });
      }
    });

    // ── 7. Behaviour tracking retention ────────────────────────────────────
    //   Analytics events (track_events) are kept TRACK_RETENTION_DAYS, then
    //   deleted oldest-first in bounded batches so one run never holds a long
    //   lock; a backlog drains over the following runs.
    let purgedEvents = 0;
    await guard('7 purge tracking events', null, async () => {
      purgedEvents = await purgeOldTrackEvents(now, TRACK_RETENTION_DAYS, TRACK_PURGE_BATCH);
    });

    // ── 8. Credential reset of released proxies at the provider ─────────────
    //   A released proxy waits as RELEASED (no picker sells it) until its
    //   password and rotation link were changed at Xgodo and its sessions cut
    //   (lib/upstream/reset.ts). External HTTP, outside every transaction; a
    //   provider outage only leaves the proxies waiting and is reported here.
    //   Runs whether or not the switch is on: the switch gates NEW releases,
    //   resets already pending must still finish.
    await guard('8 upstream reset', null, async () => {
      const r = await runUpstreamResets();
      upstreamResets = r.done;
      for (const f of r.failed) errors.push({ step: '8 upstream reset', id: f.proxyId, message: (f.final ? 'NOT retried, needs an admin — ' : '') + (f.message ?? 'reset failed') });
      if (r.blocked) errors.push({ step: '8 upstream reset', id: null, message: r.blocked });
      // Proxies that wait for a person are a standing state, not an error of
      // this run: own reminder, own pace (sweep-guard.ts). The marker is set
      // only by a delivered message.
      // Resets whose provider steps are done wait for the proxy to answer a
      // test request; the ones that are late join the same reminder.
      const a = await runResetAnswerChecks();
      upstreamResets += a.returned;
      const waiting = [...r.manual, ...r.noToken, ...a.late];
      if (waiting.length === 0) lastResetReminder = null;
      else if (shouldRemindResets(lastResetReminder, waiting, Date.now()) && await sendAdminTelegram(formatResetReminder(r.manual, r.noToken, a.late), 'resetWaiting')) {
        lastResetReminder = { ids: waiting, at: Date.now() };
      }
    });

    // ── 9. Health check of every proxy ──────────────────────────────────────
    //   One real request through each proxy (lib/proxy-probe), outside every
    //   transaction. The result is stored and shown; status and health are
    //   NOT changed by it (owner decision 2026-12-26). Three failed checks in
    //   a row → one message to the operators, and one when it answers again.
    //   The marker is set only by a delivered message.
    await guard('9 proxy health check', null, async () => {
      await runProxyProbes('background');
      const lists = await probeAlertLists();
      if (lists.down.length || lists.back.length) {
        // Telegram can deliver a message and still time out on our side: the
        // same list is not sent again for 15 minutes.
        const key = JSON.stringify([lists.down.map(d => [d.id, d.status, d.orderId]), lists.back]);
        const now = Date.now();
        if (lastProbeAlert && lastProbeAlert.key === key && now - lastProbeAlert.at < 15 * 60_000) { if (lists.stale.length) await markProbeAlerts([], lists.stale); return; }
        // Alert switched off in Settings: nothing is sent. Recoveries are
        // closed without a message, so switching the alert on later does not
        // report an old recovery; proxies that are down then are reported.
        if (!(await opsAlertOn('proxyHealth'))) { if (lists.back.length || lists.stale.length) await markProbeAlerts([], [...lists.back, ...lists.stale]); return; }
        lastProbeAlert = { key, at: now };
        if (await sendAdminTelegram(formatProbeAlert(lists.down, lists.back), 'proxyHealth')) await markProbeAlerts(lists.down.map(d => d.id), [...lists.back, ...lists.stale]);
        else if (lists.stale.length) await markProbeAlerts([], lists.stale);
      } else if (lists.stale.length) await markProbeAlerts([], lists.stale);
    });

    // ── 10. Traffic per proxy and day ("Data 30D") ──────────────────────────
    //   Read from the provider, one phone at a time, about once an hour per
    //   proxy (lib/proxy-traffic). A statistic only: a failed read is kept on
    //   the proxy and shown next to the number; it is not an error of the
    //   run and sends no alert.
    await guard('10 proxy traffic', null, async () => { await runTrafficSync(); });

    // ── 11. Client IP whitelists at the provider ────────────────────────────
    //   The provider's list of a rented proxy must equal the portal's, and a
    //   proxy that is not rented must have none (lib/proxy-whitelist). One cheap read per
    //   run; a list is touched only where its size differs. A proxy whose
    //   list could not be corrected is an error of the run: until it is
    //   corrected a client is less protected than the portal says, or a free
    //   proxy refuses its next client.
    await guard('11 whitelist sync', null, async () => {
      const w = await reconcileWhitelists();
      for (const id of w.failed) errors.push({ step: '11 whitelist sync', id, message: 'the whitelist at Xgodo differs from the portal and could not be corrected' });
    });

    return {
      ranAt, expired, released, reminders, bucketUpdates, timedOutPayments, cancelledOrders, autoRenewed, autoRenewFailed, backfilled, reconciled, dutiesCleared, purgedAccounts, upstreamResets,
      ...(purgedEvents ? { purgedEvents } : {}),
      errors: errors.length, ...(errors.length ? { errorDetail: errors.slice(0, 20) } : {}),
    };
  } catch (err) {
    // Something outside every guard threw (the per-tier grace read, for one).
    // The run is lost, but it is reported like any other error, then rethrown
    // for the caller (the loop logs it, the cron route returns 500).
    errors.push({ step: 'run', id: null, message: errorMessage(err) });
    throw err;
  } finally {
    running = false;
    // One ops message per run, throttled while the same rows keep failing.
    if (errors.length) {
      const signature = errorSignature(errors);
      // The throttle is armed only by a DELIVERED message (sendAdminTelegram
      // never throws; it returns false on a timeout / 4xx / missing chat id):
      // a lost send must not silence the alert for the next hour.
      if (shouldAlert(lastErrorAlert, signature, Date.now()) && await sendAdminTelegram(formatSweepAlert(errors), 'sweepErrors')) {
        lastErrorAlert = { signature, at: Date.now() };
      }
    }
    // lastErrorAlert is NOT cleared by a clean run: a failure that comes and
    // goes would otherwise alert every other run. It ages out (sweep-guard).
    // External HTTP after the DB work — never inside a transaction.
    for (const m of telegramOutbox) await sendTelegram(m.chatId, m.text);
    for (const e of emailOutbox) await sendEmail(e);
  }
}

declare global {
  var __sweepLoopStarted: boolean | undefined;
}

export function startSweepLoop() {
  if (global.__sweepLoopStarted) return;
  global.__sweepLoopStarted = true;
  const tick = () => {
    runSweep()
      .then(r => {
        if (r.expired || r.released || r.reminders || r.bucketUpdates || r.timedOutPayments || r.cancelledOrders || r.autoRenewed || r.autoRenewFailed || r.backfilled || r.reconciled || r.dutiesCleared || r.purgedAccounts || r.upstreamResets || r.purgedEvents || r.errors) {
          console.log('[sweep]', JSON.stringify(r));
        }
      })
      .catch(err => console.error('[sweep] failed', err));
  };
  setTimeout(tick, 15_000);
  setInterval(tick, SWEEP_INTERVAL_MS);
  // A proxy that waits for its first answer after a credential reset is
  // tested about every 30 seconds, not once per sweep: the phone is usually
  // back within a minute. Idle (one flag read) while nothing waits.
  let answering = false;
  setInterval(() => {
    if (answering || !answerWatch.on) return;
    answering = true;
    runResetAnswerChecks(12_000)
      .catch(err => console.error('[sweep] answer check failed', err))
      .finally(() => { answering = false; });
  }, RESET_ANSWER_LOOP_MS);
}
