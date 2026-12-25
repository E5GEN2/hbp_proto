import Link from 'next/link';
import { autoExtendChoiceFromUrl } from '@/lib/checkout-policy';
import { planTitle, termLabel, isPromoPlan } from '@/lib/plan-term';
import { planOpenToClients } from '@/lib/checkout-policy';
import { promoUsedWhere } from '@/lib/promo';
import { notFound, redirect } from 'next/navigation';
import { getServerSession } from 'next-auth';
import type { Prisma } from '@/generated/prisma/client';
import { authOptions } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { ClientTopbar } from '@/components/client/Topbar';
import { money } from '@/lib/money';
import { mockPaymentsAllowed, enabledProviders } from '@/lib/runtime-flags';
import { renewalPricing, purchaseUnitPrice } from '@/lib/renewal';
import { safeReturn } from '@/lib/safe-return';
import { npInvoiceUrl } from '@/lib/nowpayments';
import { allocatedByPlan } from '@/lib/plan-availability';
import { loadTierGraceHours, renewalClosed } from '@/lib/grace';
import { TELEGRAM_SUPPORT_URL, SOLD_OUT_COPY } from '@/lib/support';
import { CheckoutFlow } from './CheckoutFlow';
import { CheckoutSuccess } from './CheckoutSuccess';
import { DepositFlow } from './DepositFlow';
import { CompletePaymentActions } from './CompletePaymentActions';
import { ResumePayPanel, DepositResumePanel } from './ResumePayPanel';
import { DepositSuccess } from './DepositSuccess';
import type { PayPanelData } from '@/components/client/CryptoPayPanel';
import { renewalChargeSuperseded } from '@/lib/renewal-charge';
import { parseExpectedExpiry, renewalStale } from '@/lib/expiry';
import { fmtDate } from '@/lib/date';

// Payment row → the client pay panel's props (direct in-portal payments only).
function toPanelData(p: { id: string; payCurrency: string | null; payAmount: any; payAddress: string | null; payinExtraId: string | null; payExpiresAt: Date | null }): PayPanelData {
  return {
    paymentId: p.id,
    payCurrency: p.payCurrency!,
    payAmount: String(p.payAmount),
    payAddress: p.payAddress!,
    payinExtraId: p.payinExtraId,
    payExpiresAt: p.payExpiresAt ? p.payExpiresAt.getTime() : null,
  };
}

type OrderWithPlan = Prisma.OrderGetPayload<{ include: { plan: true } }>;

export default async function CheckoutPage(
  props: {
    searchParams: Promise<{
      duration?: string; qty?: string; autoExtend?: string; location?: string; step?: string;
      kind?: string; amount?: string; returnTo?: string;
      resume?: string; renewOf?: string; ref?: string; exp?: string; plan?: string;
      success?: string; renewed?: string;
    }>;
  }
) {
  const searchParams = await props.searchParams;
  const session = await getServerSession(authOptions);
  const me = await prisma.user.findUnique({ where: { id: session!.user.id } });
  if (!me) return null;

  // Admin provider toggles gate which methods are OFFERED (the place/deposit
  // server paths enforce the same rule); balance is internal, always on.
  const providers = await enabledProviders();
  const allowCard = mockPaymentsAllowed() && providers.stripe;
  const allowCrypto = providers.crypto;

  // Success branch (trace find #3/#8) — an addressable order-confirmation URL
  // the wizard router.replace()s to after an instant or settled-crypto payment,
  // so a reload/Back lands on the confirmation (not a blank buy form).
  if (searchParams.success) {
    const order = await prisma.order.findUnique({ where: { id: searchParams.success }, include: { plan: true } });
    if (!order || order.clientId !== session!.user.id) notFound();
    // Positive allowlist (review find): the confirmation is truthful ONLY for a
    // freshly-paid order (ACTIVE or PROVISIONING). Any other state — unpaid
    // (NEW), or a since-EXPIRED/CANCELLED/SUSPENDED order revisited via a stale
    // ?success= bookmark — would fake a confirmation, so send it to the real
    // order page which shows the true status + next action.
    if (order.status !== 'ACTIVE' && order.status !== 'PROVISIONING') redirect(`/orders/${order.id}`);
    const renewed = searchParams.renewed === '1';
    // For a renewal show what was ACTUALLY charged (the payment row) — the
    // renewal may have consumed a one-time per-order discount cycle, so a
    // recompute could disagree with the money that just moved.
    let total = Number(order.amount);
    if (renewed) {
      const lastPay = await prisma.payment.findFirst({
        where: { orderId: order.id, status: 'CONFIRMED' },
        orderBy: { confirmedAt: 'desc' }, select: { gross: true },
      });
      total = lastPay ? Number(lastPay.gross) : renewalPricing(order.plan, order, me).total;
    }
    return (
      <>
        <ClientTopbar breadcrumb={[{ label: 'Orders', href: '/orders' }, { label: `Order ${order.id}` }]} balance={Number(me.balance)} />
        <main style={{ padding: '24px 32px 32px', overflowY: 'auto' }}>
          <CheckoutSuccess
            orderId={order.id}
            planLabel={planTitle(order.plan)}
            region={order.region}
            qty={order.qty}
            total={total}
            activated={order.status === 'ACTIVE'}
            renewed={renewed}
          />
        </main>
      </>
    );
  }

  // Deposit branch
  if (searchParams.kind === 'deposit') {
    // Deposit resume (billing "Pay now" on an AWAITING direct top-up): re-open
    // the in-portal pay panel from the stored payment row.
    if (searchParams.resume?.startsWith('PAY-')) {
      const pay = await prisma.payment.findUnique({ where: { id: searchParams.resume } });
      if (!pay || pay.clientId !== session!.user.id || pay.orderId) notFound();
      // Carry a safe returnTo so a deposit started from a checkout returns there
      // after it settles (else falls back to Billing).
      const resumeReturn = searchParams.returnTo ? (safeReturn(decodeURIComponent(searchParams.returnTo)) ?? undefined) : undefined;
      if (pay.status === 'AWAITING' && pay.payAddress) {
        return (
          <>
            <ClientTopbar breadcrumb={[{ label: 'Billing', href: '/billing' }, { label: 'Complete deposit' }]} balance={Number(me.balance)} />
            <main style={{ padding: '24px 32px 32px', overflowY: 'auto' }}>
              <DepositResumePanel amountUsd={Number(pay.gross)} initial={toPanelData(pay)} returnTo={resumeReturn} />
            </main>
          </>
        );
      }
      // Legacy hosted-invoice deposit still awaiting → the stored invoice URL
      // is the only pay surface it ever had; link out.
      if (pay.status === 'AWAITING' && pay.provider === 'NOWPayments' && pay.externalRef) {
        return (
          <>
            <ClientTopbar breadcrumb={[{ label: 'Billing', href: '/billing' }, { label: 'Complete deposit' }]} balance={Number(me.balance)} />
            <main style={{ padding: 24, maxWidth: 720, margin: '0 auto' }}>
              <div className="panel" style={{ padding: 24 }}>
                <h2 style={{ marginTop: 0, color: 'var(--text)' }}>Complete your deposit</h2>
                <p style={{ color: 'var(--muted)' }}>Finish on the NOWPayments page — your balance updates automatically once the transaction is confirmed.</p>
                <a className="btn primary" href={npInvoiceUrl(pay.externalRef)}>Pay now on NOWPayments →</a>
              </div>
            </main>
          </>
        );
      }
      // Settled — the deposit twin of /checkout?success=… (owner 2026-08-10:
      // a settled top-up shows a confirmation window, never a silent redirect
      // to Billing). DepositResumePanel reloads THIS url on settle, so the
      // screen is addressable + idempotent; me.balance is read fresh this
      // request and already includes the credit. returnTo (safeReturn'd
      // above) keeps the continue-checkout conversion path alive.
      if (pay.status === 'CONFIRMED') {
        return (
          <>
            <ClientTopbar breadcrumb={[{ label: 'Billing', href: '/billing' }, { label: 'Deposit' }]} balance={Number(me.balance)} />
            <main style={{ padding: '24px 32px 32px', overflowY: 'auto' }}>
              <DepositSuccess paymentId={pay.id} amount={Number(pay.gross)} balance={Number(me.balance)} returnTo={resumeReturn} />
            </main>
          </>
        );
      }
      // Funds under verification — money was detected on a dead charge and a
      // human is queued (MANUAL_REVIEW). Honest holding screen, no pay/regen
      // affordances: the client's money is attached to THIS charge.
      if (pay.status === 'MANUAL_REVIEW') {
        return (
          <>
            <ClientTopbar breadcrumb={[{ label: 'Billing', href: '/billing' }, { label: 'Deposit' }]} balance={Number(me.balance)} />
            <main style={{ padding: 24, maxWidth: 720, margin: '0 auto' }}>
              <div className="panel" style={{ padding: 24 }}>
                <h2 style={{ marginTop: 0, color: 'var(--text)' }}>Payment received — being verified</h2>
                <p style={{ color: 'var(--muted)' }}>
                  We&rsquo;ve detected your payment on deposit <span className="mono">{pay.id}</span> and it&rsquo;s being verified.
                  Your balance updates automatically once it&rsquo;s confirmed — nothing else is needed from you.
                  Questions? Message <a href={TELEGRAM_SUPPORT_URL} target="_blank" rel="noreferrer" style={{ color: 'var(--accent-text)' }}>support on Telegram</a>.
                </p>
                <Link href="/billing" className="btn primary">Back to billing</Link>
              </div>
            </main>
          </>
        );
      }
      // FAILED direct charge — same one-click recovery orders get: the panel
      // opens straight in its window-closed view with "Get a fresh address"
      // (repay's TOPUP branch). Crypto disabled → honest notice instead.
      // Bounded to the 7-day window billing uses to hide dead deposits (audit
      // C17) so the recovery surface and the ledger row appear/disappear
      // together — an ancient bookmarked charge is treated as done.
      const failedRecent = pay.createdAt.getTime() > Date.now() - 7 * 86_400_000;
      if (pay.status === 'FAILED' && pay.payAddress && allowCrypto && failedRecent) {
        return (
          <>
            <ClientTopbar breadcrumb={[{ label: 'Billing', href: '/billing' }, { label: 'Complete deposit' }]} balance={Number(me.balance)} />
            <main style={{ padding: '24px 32px 32px', overflowY: 'auto' }}>
              <DepositResumePanel amountUsd={Number(pay.gross)} initial={toPanelData(pay)} returnTo={resumeReturn} />
            </main>
          </>
        );
      }
      // Being refunded / refunded — a deposit parked for review whose funds the
      // admin sends back (MON-01). The generic "it was not completed" screen
      // below would be false: the client's money did arrive.
      if (pay.status === 'REFUND_IN_PROGRESS' || pay.status === 'REFUND_REQUESTED' || pay.status === 'REFUNDED') {
        const done = pay.status === 'REFUNDED';
        const back = money(Number(pay.refundedAmount ?? pay.gross));
        return (
          <>
            <ClientTopbar breadcrumb={[{ label: 'Billing', href: '/billing' }, { label: 'Deposit' }]} balance={Number(me.balance)} />
            <main style={{ padding: 24, maxWidth: 720, margin: '0 auto' }}>
              <div className="panel" style={{ padding: 24 }}>
                <h2 style={{ marginTop: 0, color: 'var(--text)' }}>{done ? 'This deposit was refunded' : 'This deposit is being returned to you'}</h2>
                <p style={{ color: 'var(--muted)' }}>
                  {done
                    ? <>{back} from deposit <span className="mono">{pay.id}</span> was sent back to you. It was not added to your balance.</>
                    : <>{back} from deposit <span className="mono">{pay.id}</span> is being sent back to you — you&rsquo;ll be notified when it&rsquo;s sent. It is not added to your balance.</>}
                  {' '}Questions? Message <a href={TELEGRAM_SUPPORT_URL} target="_blank" rel="noreferrer" style={{ color: 'var(--accent-text)' }}>support on Telegram</a>.
                </p>
                <Link href="/billing" className="btn primary">Back to billing</Link>
              </div>
            </main>
          </>
        );
      }
      // Cancelled (or crypto off) — nothing to resume in-portal.
      return (
        <>
          <ClientTopbar breadcrumb={[{ label: 'Billing', href: '/billing' }, { label: 'Deposit' }]} balance={Number(me.balance)} />
          <main style={{ padding: 24, maxWidth: 720, margin: '0 auto' }}>
            <div className="panel" style={{ padding: 24 }}>
              <h2 style={{ marginTop: 0, color: 'var(--text)' }}>This deposit is no longer pending</h2>
              <p style={{ color: 'var(--muted)' }}>It was not completed — you can start a fresh deposit any time.</p>
              <div style={{ display: 'flex', gap: 8 }}>
                <Link href="/checkout?kind=deposit" className="btn primary">Start a new deposit</Link>
                <Link href="/billing" className="btn">Back to billing</Link>
              </div>
            </div>
          </main>
        </>
      );
    }

    const parsedAmount = searchParams.amount ? parseFloat(searchParams.amount) : NaN;
    const presetAmount = Number.isFinite(parsedAmount) && parsedAmount >= 1 && parsedAmount <= 10000 ? parsedAmount : undefined; // garbage/out-of-range ?amount= must not leak NaN or "$-50" (P1-5)
    // safeReturn rejects off-site / bypass targets (//evil, /\evil, absolute
     // URLs) so the breadcrumb link AND DepositFlow's "Back" can't be an
     // open redirect; unsafe → treated as absent (falls back to Billing).
    const decodedReturn = searchParams.returnTo ? (safeReturn(decodeURIComponent(searchParams.returnTo)) ?? undefined) : undefined;
    // Origin-aware breadcrumb (trace finds #7/#11/#17): when funding an
    // in-progress checkout the "Billing" crumb was a trap — its structural jump
    // dumped the buyer on /billing, losing the order. Point the crumb back to
    // checkout so top-nav agrees with the in-panel "← Back". Only honor a
    // same-origin checkout returnTo (leading "/checkout"), never an arbitrary URL.
    const returnToCheckout = decodedReturn && decodedReturn.startsWith('/checkout');
    const depositCrumb = returnToCheckout
      ? [{ label: 'Checkout', href: decodedReturn! }, { label: 'Add funds' }]
      : [{ label: 'Billing', href: '/billing' }, { label: 'Deposit' }];
    return (
      <>
        <ClientTopbar breadcrumb={depositCrumb} balance={Number(me.balance)} />
        <main style={{ padding: '24px 32px 32px', overflowY: 'auto' }}>
          <DepositFlow presetAmount={presetAmount} returnTo={decodedReturn} allowCard={allowCard} allowCrypto={allowCrypto} />
        </main>
      </>
    );
  }

  // Resume branch — the order and its payment ALREADY EXIST, so this must
  // never re-enter the wizard (that placed a duplicate order). It is PAYMENT-
  // aware, not order-status-aware (review find): a crypto RENEWAL charge lives
  // on an ACTIVE/EXPIRED order, and bouncing on status!=='NEW' made such a
  // charge unreachable after the client left the page.
  if (searchParams.resume) {
    const resumeOrder: OrderWithPlan | null = await prisma.order.findUnique({
      where: { id: searchParams.resume }, include: { plan: true },
    });
    if (!resumeOrder || resumeOrder.clientId !== session!.user.id) {
      notFound();
    }

    const isNewOrder = resumeOrder.status === 'NEW';

    // Funds under verification take precedence over ANY pay surface: money is
    // already attached to a charge on this order (MANUAL_REVIEW) — offering an
    // address here would invite paying twice. Honest holding screen instead.
    const reviewPay = await prisma.payment.findFirst({
      where: { orderId: resumeOrder.id, status: 'MANUAL_REVIEW' },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    if (reviewPay) {
      return (
        <>
          <ClientTopbar breadcrumb={[{ label: 'Orders', href: '/orders' }, { label: `Order ${resumeOrder.id}`, href: `/orders/${resumeOrder.id}` }, { label: 'Payment' }]} balance={Number(me.balance)} />
          <main style={{ padding: 24, maxWidth: 720, margin: '0 auto' }}>
            <div className="panel" style={{ padding: 24 }}>
              <h2 style={{ marginTop: 0, color: 'var(--text)' }}>Payment received — being verified</h2>
              <p style={{ color: 'var(--muted)' }}>
                We&rsquo;ve detected your payment on <span className="mono">{reviewPay.id}</span> for this order and it&rsquo;s being verified.
                The order updates automatically once it&rsquo;s confirmed — nothing else is needed from you.
                Questions? Message <a href={TELEGRAM_SUPPORT_URL} target="_blank" rel="noreferrer" style={{ color: 'var(--accent-text)' }}>support on Telegram</a>.
              </p>
              <Link href={`/orders/${resumeOrder.id}`} className="btn primary">View order</Link>
            </div>
          </main>
        </>
      );
    }

    // A settled order fully past grace (proxies released) can no longer be
    // renewed contiguously — show "buy again" rather than a pay panel that would
    // re-issue a policy-dead renewal charge via /api/checkout/repay
    // (renewal-policy PR; repay enforces the same rule server-side). New orders
    // are exempt (never activated). reviewPay above takes precedence.
    // A trial is not renewed and cannot be bought again: no "Buy again" (it
    // would point at a 0-day duration) — same panel as the renewOf branch.
    if (!isNewOrder && isPromoPlan(resumeOrder.plan)) {
      return (
        <>
          <ClientTopbar breadcrumb={[{ label: 'Orders', href: '/orders' }, { label: `Order ${resumeOrder.id}`, href: `/orders/${resumeOrder.id}` }, { label: 'Trial' }]} balance={Number(me.balance)} />
          <main style={{ padding: 24, maxWidth: 720, margin: '0 auto' }}>
            <div className="panel" style={{ padding: 24 }}>
              <h2 style={{ marginTop: 0, color: 'var(--text)' }}>This order cannot be renewed</h2>
              <p style={{ color: 'var(--muted)' }}>A trial is not renewed. Choose a regular plan to keep using a mobile proxy.</p>
              <div style={{ display: 'flex', gap: 8 }}>
                <Link href="/catalog" className="btn primary">Browse plans</Link>
                <Link href={`/orders/${resumeOrder.id}`} className="btn ghost">View order</Link>
              </div>
            </div>
          </main>
        </>
      );
    }
    if (!isNewOrder) {
      const resumeTierGrace = await loadTierGraceHours();
      const resumeLive = await prisma.assignment.count({ where: { orderId: resumeOrder.id, releasedAt: null } });
      if (renewalClosed(resumeOrder.expiresAt, resumeLive, me, resumeTierGrace, Date.now())) {
        const buyAgainHref = `/checkout?duration=${resumeOrder.plan.durationDays}&qty=${resumeOrder.qty}&location=${encodeURIComponent(resumeOrder.region)}`;
        return (
          <>
            <ClientTopbar breadcrumb={[{ label: 'Orders', href: '/orders' }, { label: `Order ${resumeOrder.id}`, href: `/orders/${resumeOrder.id}` }, { label: 'Renew' }]} balance={Number(me.balance)} />
            <main style={{ padding: 24, maxWidth: 720, margin: '0 auto' }}>
              <div className="panel" style={{ padding: 24 }}>
                <h2 style={{ marginTop: 0, color: 'var(--text)' }}>This order cannot be renewed</h2>
                <p style={{ color: 'var(--muted)' }}>This order has fully expired and its proxies were released. Buy a new order to get fresh proxies.</p>
                <div style={{ display: 'flex', gap: 8 }}>
                  <Link href={buyAgainHref} className="btn primary">Buy again</Link>
                  <Link href={`/orders/${resumeOrder.id}`} className="btn ghost">View order</Link>
                </div>
              </div>
            </main>
          </>
        );
      }
    }

    const awaiting = resumeOrder.status === 'CANCELLED' || resumeOrder.status === 'PENDING_RENEWAL'
      ? null
      : await prisma.payment.findFirst({
          where: { orderId: resumeOrder.id, status: 'AWAITING' },
          orderBy: { createdAt: 'desc' },
        });
    const direct = awaiting?.provider === 'NOWPayments' && awaiting.payAddress ? awaiting : null;
    // Dead direct charge (fixed-rate window expired) → recovery surface with a
    // fresh address via /api/checkout/repay. Gated on the same provider
    // toggles as new charges — otherwise the picker is a dead end.
    // …but not for a renewal charge that was superseded: the order was renewed
    // another way after it (usually from the balance, which retires the
    // charge — MON-02). "Get a fresh address" there would sell a second term.
    const superseded = !awaiting && !isNewOrder && await renewalChargeSuperseded(prisma, resumeOrder.id);
    const hadDirect = !awaiting && !superseded && (isNewOrder || resumeOrder.plan.renewalAllowed) && resumeOrder.status !== 'CANCELLED' && resumeOrder.status !== 'PENDING_RENEWAL'
      ? await prisma.payment.findFirst({
          where: { orderId: resumeOrder.id, provider: 'NOWPayments', status: 'FAILED', payAddress: { not: null } },
          select: { id: true },
        })
      : null;
    const canRepay = allowCrypto; // enabledProviders().crypto; npEnabled implied by payAddress existing

    const crumbs = [{ label: 'Orders', href: '/orders' }, { label: `Order ${resumeOrder.id}`, href: `/orders/${resumeOrder.id}` }, { label: isNewOrder ? 'Complete payment' : 'Complete renewal' }];
    const orderSummary = (
      <div style={{ width: '100%', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', background: 'var(--surface)', padding: '4px 0' }}>
        <div className="kv-row"><span className="kv-label">{isNewOrder ? 'Order' : 'Renews order'}</span><span className="kv-val mono">{resumeOrder.id}</span></div>
        <div className="kv-row"><span className="kv-label">Plan</span><span className="kv-val">{planTitle(resumeOrder.plan)}</span></div>
        <div className="kv-row"><span className="kv-label">Location</span><span className="kv-val">{resumeOrder.region}</span></div>
        <div className="kv-row"><span className="kv-label">Quantity</span><span className="kv-val">{resumeOrder.qty}</span></div>
      </div>
    );
    // Cancel-order actions only make sense for an unpaid NEW order — a renewal
    // charge must never offer to cancel the (already paid) original order.
    // No in-card "← Back to order" here: the breadcrumb "Order X" and the
    // universal NavBacklink already cover going back — a third control just
    // contradicted them (trace finds #12/#18).
    const cardActions = isNewOrder ? <CompletePaymentActions orderId={resumeOrder.id} payUrl={null} /> : null;

    if (direct || (hadDirect && canRepay)) {
      return (
        <>
          <ClientTopbar breadcrumb={crumbs} balance={Number(me.balance)} />
          <main style={{ padding: '24px 32px 32px', overflowY: 'auto' }}>
            <ResumePayPanel
              orderId={resumeOrder.id}
              /* direct → the charge's own amount; expired recovery → what
                 repay will actually charge (renewals carry their discount). */
              amountUsd={direct
                ? Number(direct.gross)
                : isNewOrder
                ? Number(resumeOrder.amount)
                : renewalPricing(resumeOrder.plan, resumeOrder, me).total}
              initial={direct ? toPanelData(direct) : null}
              expiredMode={!direct}
              renewal={!isNewOrder}
              trial={isNewOrder && isPromoPlan(resumeOrder.plan)}
            >
              {orderSummary}
              {cardActions}
            </ResumePayPanel>
          </main>
        </>
      );
    }

    // Legacy hosted invoice (payments created before the in-portal flow) —
    // keep the external "Pay now" link; the stored invoice URL is still live.
    const payUrl = awaiting?.provider === 'NOWPayments' && awaiting.externalRef
      ? npInvoiceUrl(awaiting.externalRef)
      : null;

    if (awaiting || (isNewOrder && !hadDirect)) {
      return (
        <>
          <ClientTopbar breadcrumb={crumbs} balance={Number(me.balance)} />
          <main style={{ padding: '24px 32px 32px', overflowY: 'auto' }}>
            <div className="checkout-processing">
              <div className="panel checkout-processing-card">
                <div className="processing-title">{isNewOrder ? 'Complete your payment' : 'Complete your renewal payment'}</div>
                <div className="processing-amount">{money(Number(awaiting ? awaiting.gross : resumeOrder.amount))}</div>
                {orderSummary}
                <div className="t-note" style={{ maxWidth: 420 }}>
                  {payUrl
                    ? 'Awaiting crypto payment. Finish on the NOWPayments page — it confirms automatically once the transaction is received.'
                    : <>This {isNewOrder ? 'order' : 'renewal'} is awaiting a payment arranged outside the portal. If you&rsquo;re unsure how to pay, message <a href={TELEGRAM_SUPPORT_URL} target="_blank" rel="noreferrer" style={{ color: 'var(--accent-text)' }}>support on Telegram</a>.</>}
                </div>
                <CompletePaymentActions orderId={resumeOrder.id} payUrl={payUrl} />
              </div>
            </div>
          </main>
        </>
      );
    }

    // Dead charge but repay unavailable (crypto provider off) — honest notice
    // instead of a dead-end picker.
    if (hadDirect && !canRepay) {
      return (
        <>
          <ClientTopbar breadcrumb={crumbs} balance={Number(me.balance)} />
          <main style={{ padding: 24, maxWidth: 720, margin: '0 auto' }}>
            <div className="panel" style={{ padding: 24 }}>
              <h2 style={{ marginTop: 0, color: 'var(--text)' }}>Payment window expired</h2>
              <p style={{ color: 'var(--muted)' }}>
                Crypto payments are temporarily unavailable, so a new payment address can&rsquo;t be issued right now.
                Message <a href={TELEGRAM_SUPPORT_URL} target="_blank" rel="noreferrer" style={{ color: 'var(--accent-text)' }}>support on Telegram</a> to complete this {isNewOrder ? 'order' : 'renewal'}.
              </p>
              <Link href={`/orders/${resumeOrder.id}`} className="btn primary">View order</Link>
            </div>
          </main>
        </>
      );
    }

    // Nothing payable — settled, cancelled, or never had a resumable charge.
    return (
      <>
        <ClientTopbar title="Checkout" balance={Number(me.balance)} />
        <main style={{ padding: 24, maxWidth: 720, margin: '0 auto' }}>
          <div className="panel" style={{ padding: 24 }}>
            <h2 style={{ marginTop: 0, color: 'var(--text)' }}>This order has no pending payment</h2>
            <p style={{ color: 'var(--muted)' }}>Status is <strong>{resumeOrder.status}</strong>. No need to resume.</p>
            <Link href={`/orders/${resumeOrder.id}`} className="btn primary">View order</Link>
          </div>
        </main>
      </>
    );
  }

  // Renewal branch — terms come from the ORIGINAL order (its plan may even be
  // retired from the public catalog); the server enforces the same rule.
  let renewalOrder: OrderWithPlan | null = null;
  // Open assignments on the renewed order: 0 once they were released (grace
  // ended, or an admin ended the order early) — the renewal then re-provisions
  // fresh proxies with a new term instead of extending the current ones.
  let renewalLive = 0;
  if (searchParams.renewOf) {
    renewalOrder = await prisma.order.findUnique({ where: { id: searchParams.renewOf }, include: { plan: true } });
    if (!renewalOrder || renewalOrder.clientId !== session!.user.id) {
      notFound();
    }
    // "Already renewed" guard. `exp` is the end date this renewal was started
    // for. It rides in the URL so it survives the deposit round-trip ("Add
    // funds" → "Continue checkout"): a top-up re-runs auto-renew, and coming
    // back to pay here would then buy a SECOND term. A link without `exp` gets
    // the current end date pinned first; the place route checks it again.
    const expParam = parseExpectedExpiry(searchParams.exp);
    if (expParam === undefined && renewalOrder.expiresAt) {
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(searchParams)) if (typeof v === 'string' && k !== 'exp') q.set(k, v);
      q.set('exp', String(renewalOrder.expiresAt.getTime()));
      redirect(`/checkout?${q.toString()}`);
    }
    if (renewalStale(expParam, renewalOrder.expiresAt)) {
      return (
        <>
          <ClientTopbar title="Checkout" balance={Number(me.balance)} />
          <main style={{ padding: 24, maxWidth: 720, margin: '0 auto' }}>
            <div className="panel" style={{ padding: 24 }}>
              <h2 style={{ marginTop: 0, color: 'var(--text)' }}>This order has changed</h2>
              <p style={{ color: 'var(--muted)' }}>
                Order {renewalOrder.id} {renewalOrder.expiresAt ? <>now ends on <strong>{fmtDate(renewalOrder.expiresAt)}</strong></> : 'no longer has the end date this page was opened for'}.
                {' '}It has already been renewed or changed — by a payment you made earlier, or by auto-renew after a top-up. No new payment was started on this page.
              </p>
              <div style={{ display: 'flex', gap: 8 }}>
                <Link href={`/orders/${renewalOrder.id}`} className="btn primary">View order</Link>
                <Link href="/billing" className="btn ghost">Billing</Link>
              </div>
            </div>
          </main>
        </>
      );
    }
    // Once past grace AND its proxies are released a renewal is no longer
    // contiguous, so the client buys a fresh order (renewal-policy PR). The
    // renewal client is the signed-in user, so `me` carries the tier + grace
    // override. renewalClosed = clock + live-assignment count (not order.status,
    // which is EXPIRED throughout grace).
    const tierGrace = await loadTierGraceHours();
    const renewLive = await prisma.assignment.count({ where: { orderId: renewalOrder.id, releasedAt: null } });
    renewalLive = renewLive;
    const renewPastGrace = renewalClosed(renewalOrder.expiresAt, renewLive, me, tierGrace, Date.now());
    if (renewalOrder.status === 'CANCELLED' || renewalOrder.status === 'PENDING_RENEWAL' || !renewalOrder.plan.renewalAllowed || renewPastGrace) {
      // "Buy again" points at a NEW checkout of the same plan terms (no
      // renewOf) — a fresh order with fresh proxies, since the old one is done.
      const buyAgainHref = `/checkout?duration=${renewalOrder.plan.durationDays}&qty=${renewalOrder.qty}&location=${encodeURIComponent(renewalOrder.region)}`;
      // A trial is not renewed and cannot be bought a second time — the way
      // forward is a regular plan (no "Buy again" of the trial itself).
      const trialOrder = isPromoPlan(renewalOrder.plan);
      return (
        <>
          <ClientTopbar title="Checkout" balance={Number(me.balance)} />
          <main style={{ padding: 24, maxWidth: 720, margin: '0 auto' }}>
            <div className="panel" style={{ padding: 24 }}>
              <h2 style={{ marginTop: 0, color: 'var(--text)' }}>This order cannot be renewed</h2>
              <p style={{ color: 'var(--muted)' }}>
                {renewalOrder.status === 'CANCELLED'
                  ? 'The order was cancelled.'
                  : trialOrder
                    ? 'A trial is not renewed. Choose a regular plan to keep using a mobile proxy.'
                  : renewPastGrace
                    ? 'This order has fully expired and its proxies were released. Buy a new order to get fresh proxies.'
                    : 'Renewals are not available for this plan.'}
              </p>
              <div style={{ display: 'flex', gap: 8 }}>
                {/* Buy again = a NEW order of the same terms (no renewOf); it's a
                    fresh purchase, so it doesn't depend on the plan's renewal
                    flag. Offered whenever the order is past grace, matching the
                    OrdersList / order-detail affordance. */}
                {trialOrder
                  ? <Link href="/catalog" className="btn primary">Browse plans</Link>
                  : renewPastGrace && <Link href={buyAgainHref} className="btn primary">Buy again</Link>}
                <Link href={`/orders/${renewalOrder.id}`} className={renewPastGrace || trialOrder ? 'btn ghost' : 'btn primary'}>View order</Link>
              </div>
            </div>
          </main>
        </>
      );
    }
  }

  const duration = renewalOrder ? renewalOrder.plan.durationDays : parseInt(searchParams.duration ?? '30', 10);
  const presetQty = renewalOrder ? renewalOrder.qty : parseInt(searchParams.qty ?? '1', 10);
  const presetLocation = renewalOrder ? renewalOrder.region : searchParams.location;
  // New order: an explicit ?autoExtend= is the client's own choice; without
  // it the plan's "Auto-renew default" applies (audit PUR-02 — the switch was
  // always pre-set ON, so that plan setting had no effect on checkout).
  const urlAutoExtend = renewalOrder ? null : autoExtendChoiceFromUrl(searchParams.autoExtend);

  // NB: plan.description is deliberately NOT surfaced here — it's an internal
  // admin-notes field and must never reach the client bundle.
  let planSummaries: { id: string; name: string; region: string; carrier: string; price: number; autoProvision: boolean; available: number; autoRenewDefault: boolean }[];
  // ── Promo plan (Trial): /checkout?plan=<id> ──────────────────────────────
  // A trial has no duration card, so it is addressed by its plan id (the site
  // banner links here). One per account: an account that already used it sees
  // a clear panel instead of a form the server would refuse.
  let trial: { termLabel: string } | null = null;
  const promoPlanId = !renewalOrder && searchParams.plan ? searchParams.plan : null;
  if (promoPlanId) {
    const [promoPlan, liveRegionItems] = await Promise.all([
      prisma.plan.findUnique({ where: { id: promoPlanId } }),
      prisma.catalogItem.findMany({ where: { kind: 'REGION', enabled: true }, select: { value: true } }),
    ]);
    const open = !!promoPlan && isPromoPlan(promoPlan) && planOpenToClients(promoPlan, new Set(liveRegionItems.map(r => r.value)));
    const used = open ? await prisma.order.findFirst({ where: promoUsedWhere(me.id, promoPlan!.id), orderBy: { createdAt: 'desc' }, select: { id: true, status: true } }) : null;
    // An unpaid trial order is still open: finish or cancel it on its own page.
    if (used && used.status === 'NEW') redirect(`/checkout?resume=${used.id}`);
    if (!open || used) {
      return (
        <>
          <ClientTopbar title="Checkout" balance={Number(me.balance)} />
          <main style={{ padding: 24 }}>
            <div className="panel" style={{ padding: 24, maxWidth: 640 }}>
              <h2 style={{ marginTop: 0, color: 'var(--text)' }}>{used ? 'Trial already used' : 'This offer is not available'}</h2>
              <p style={{ color: 'var(--muted)' }}>
                {used
                  ? <>The trial is limited to one per account, and it was used on this account (order {used.id}). Choose a regular plan to continue.</>
                  : <>This trial is not on sale right now. Our regular plans are available in the catalog.</>}
              </p>
              <div style={{ display: 'flex', gap: 8 }}>
                <Link href="/catalog" className="btn primary">Browse plans</Link>
                {used && <Link href={`/orders/${used.id}`} className="btn">View order</Link>}
              </div>
            </div>
          </main>
        </>
      );
    }
    const p = promoPlan!;
    const allocation = await allocatedByPlan([p.id]);
    trial = { termLabel: termLabel(p) };
    planSummaries = [{
      id: p.id,
      name: p.name,
      region: p.region,
      carrier: p.carrier,
      price: purchaseUnitPrice(Number(p.price), me.clientDiscountPct),
      autoProvision: p.autoProvision,
      available: Math.max(0, p.availableQuota - (allocation.get(p.id) ?? 0)),
      autoRenewDefault: false,
    }];
  } else if (renewalOrder) {
    // Single "plan" = the original order's terms; the seats are already held.
    // Price carries the plan's renewal discount (audit B-6) — the same helper
    // the server charge paths use, so the summary matches the charge.
    const p = renewalOrder.plan;
    planSummaries = [{
      id: p.id,
      name: p.name,
      region: renewalOrder.region,
      carrier: p.carrier,
      price: renewalPricing(p, renewalOrder, me).unit,
      autoProvision: p.autoProvision,
      available: renewalOrder.qty,
      autoRenewDefault: renewalOrder.autoRenew,
    }];
  } else {
    const [allPlans, liveRegionItems] = await Promise.all([
      prisma.plan.findMany({
        // Never a promo plan: a trial is reached by ?plan=<id> only.
        where: { durationDays: duration, active: true, visibility: 'PUBLIC', deletedAt: null, promo: false },
        orderBy: { price: 'asc' },
      }),
      prisma.catalogItem.findMany({ where: { kind: 'REGION', enabled: true }, select: { value: true } }),
    ]);
    // The Location select must offer ONLY current admin locations. Plan.region
    // is a denormalized string, not an FK — after a location is removed in
    // admin, plans keep the dead string; drop those plans here so checkout
    // never shows a location that no longer exists. (The renewal branch above
    // deliberately bypasses this: renewals keep the original order's terms.)
    const liveRegions = new Set(liveRegionItems.map(r => r.value));
    const plans = allPlans.filter(p => liveRegions.has(p.region));
    if (plans.length === 0) {
      return (
        <>
          <ClientTopbar title="Checkout" balance={Number(me.balance)} />
          <main style={{ padding: 24 }}>
            <div className="panel" style={{ padding: 24 }}>
              <h2 style={{ marginTop: 0, color: 'var(--text)' }}>No plans available</h2>
              <p style={{ color: 'var(--muted)' }}>This duration is currently sold out. {SOLD_OUT_COPY.body}</p>
              <div style={{ display: 'flex', gap: 8 }}>
                <a className="btn primary" href={TELEGRAM_SUPPORT_URL} target="_blank" rel="noopener noreferrer">{SOLD_OUT_COPY.cta}</a>
                <Link href="/catalog" className="btn">Back to catalog</Link>
              </div>
            </div>
          </main>
        </>
      );
    }

    // Shared seat math (lib/plan-availability) — the same query the plan-card
    // sold-out marking uses, so checkout and the cards can never disagree.
    // Price carries the client-level discount (owner decision 2026-08-22) via
    // the same helper the place route charges with, so the summary matches the
    // charge to the cent; the discount line itself renders in CheckoutFlow.
    const allocationByPlan = await allocatedByPlan(plans.map(p => p.id));
    planSummaries = plans.map(p => ({
      id: p.id,
      name: p.name,
      region: p.region,
      carrier: p.carrier,
      price: purchaseUnitPrice(Number(p.price), me.clientDiscountPct),
      autoProvision: p.autoProvision,
      available: Math.max(0, p.availableQuota - (allocationByPlan.get(p.id) ?? 0)),
      autoRenewDefault: p.autoRenewDefault,
    }));
    // Sold-out locations sink to the bottom of the Location list (owner) — a
    // stable sort keeps the price order within each group, and makes the
    // DEFAULT selection (planSummaries[0]) an AVAILABLE location instead of a
    // sold-out one (e.g. 7 Days defaulted to Texas · sold out over free NY).
    planSummaries.sort((a, b) => (a.available === 0 ? 1 : 0) - (b.available === 0 ? 1 : 0));
  }

  // Every location at capacity → CheckoutFlow opens the sold-out → Telegram
  // dialog on arrival (deep links / stale card clicks land here with nothing
  // sellable — Continue is disabled but the client needs a way forward).
  // Renewals are exempt: their seats are already held.
  const allSoldOut = !renewalOrder && planSummaries.every(p => p.available === 0);

  // Hint banner copy
  // Honest about what the payment buys (review find): with the proxies still
  // bound (in grace) it extends the current term; after a release it
  // re-provisions fresh proxies on a new term — the same rule the order page,
  // the bell and the admin's End-order dialog state.
  // Re-provisioning happens only for an EXPIRED order (the server's rule at
  // every renewal entry point); an ACTIVE order that lost its proxies gets the
  // plain contiguous extension, so it must promise neither.
  const headerHint = renewalOrder
    ? renewalOrder.status === 'EXPIRED' && renewalLive === 0
      ? `Renewing ${renewalOrder.id} — its proxies were released; paying provisions fresh proxies and starts a new term from now.`
      : renewalLive > 0
        ? `Renewing ${renewalOrder.id} — paying extends this order's term; your proxies stay the same.`
        : `Renewing ${renewalOrder.id} — paying extends this order's term.`
    : null;

  const crumbs = renewalOrder
    ? [{ label: 'Orders', href: '/orders' }, { label: `Order ${renewalOrder.id}`, href: `/orders/${renewalOrder.id}` }, { label: 'Renew' }]
    : [{ label: 'Catalog', href: '/catalog' }, { label: 'Checkout' }];
  // The catalog plan cards are hard <a> links (they reset the runtime nav
  // stack), so the backlink row would otherwise be empty here — give it the
  // logical parent explicitly (owner: restore the checkout backlink).
  const backFallback = renewalOrder
    ? { path: `/orders/${renewalOrder.id}`, label: `Order ${renewalOrder.id}` }
    : { path: '/catalog', label: 'Catalog' };

  return (
    <>
      <ClientTopbar breadcrumb={crumbs} balance={Number(me.balance)} backFallback={backFallback} />
      <main style={{ padding: '24px 32px 32px', overflowY: 'auto' }}>
        {headerHint && (
          <div className="t-note" style={{
            maxWidth: 1280, margin: '0 auto 16px', padding: '10px 14px',
            background: 'var(--info-dim)', color: 'var(--info)',
            borderRadius: 'var(--radius-md)',
          }}>{headerHint}</div>
        )}
        <CheckoutFlow
          duration={duration}
          qty={presetQty}
          autoExtend={renewalOrder ? renewalOrder.autoRenew : urlAutoExtend}
          location={presetLocation ?? planSummaries[0].region}
          /* Only 'details'/'payment' are valid ENTRY steps; processing/failed
             are internal. Sanitize so a crafted ?step= can't render a blank body. */
          step={searchParams.step === 'payment' ? 'payment' : 'details'}
          balance={Number(me.balance)}
          plans={planSummaries}
          allowCard={allowCard}
          allowCrypto={allowCrypto}
          renewOf={renewalOrder?.id}
          renewExpiry={renewalOrder ? (renewalOrder.expiresAt ? renewalOrder.expiresAt.getTime() : null) : undefined}
          autoRenewEditable={renewalOrder?.status === 'ACTIVE'}
          renewalDiscount={renewalOrder ? (() => { const rp = renewalPricing(renewalOrder.plan, renewalOrder, me); return { label: rp.label, total: rp.total }; })() : null}
          clientDiscount={!renewalOrder && me.clientDiscountPct ? { label: `−${me.clientDiscountPct}%` } : null}
          allSoldOut={allSoldOut}
          trial={trial}
        />
      </main>
    </>
  );
}
