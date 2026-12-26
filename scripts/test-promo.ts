// Standalone unit test for the promo plan rules (lib/promo.ts, np-coins.ts,
// lib/expiry.ts trial labels). Run: npx tsx scripts/test-promo.ts
import { promoBannerVisible, promoCheckoutPath, promoGuestHref, renderPromoRailHtml, orderCountsAsBought, promoOtherPlanWhere, promoInputError, PROMO_FORCED_FIELDS, promoOrderCountsAsUsed, promoUsedWhere, promoQtyOk, promoHeadlineText, PROMO_HEADLINE_MAX } from '../src/lib/promo';
import { coerceAnnouncement, renderPromoHtml } from '../src/lib/announcement';
import { MOTION_SECONDS, coerceMotionSec } from '../src/lib/promo-motion';
import { CRYPTO_MIN_USD, NP_COINS, PROMO_COINS, PROMO_CRYPTO_FLOOR_USD, promoCoins, cryptoAmountAllowed, cryptoMinCopy } from '../src/lib/np-coins';
import { expiryInfo, needsRenewal, canRenewNow, trialExpiryLabel } from '../src/lib/expiry';

let pass = 0, fail = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++; else { fail++; console.error(`FAIL ${name}\n  got:  ${JSON.stringify(got)}\n  want: ${JSON.stringify(want)}`); }
};

// ── admin input ────────────────────────────────────────────────────────────
eq('not promo → no promo error', promoInputError({ promo: false, termHours: null, price: 0 }), null);
eq('1 hour, $1 → ok', promoInputError({ promo: true, termHours: 1, price: 1 }), null);
eq('72 hours → ok', promoInputError({ promo: true, termHours: 72, price: 5 }), null);
eq('no hours → refused', !!promoInputError({ promo: true, termHours: null, price: 1 }), true);
eq('0 hours → refused', !!promoInputError({ promo: true, termHours: 0, price: 1 }), true);
eq('73 hours → refused', !!promoInputError({ promo: true, termHours: 73, price: 1 }), true);
eq('1.5 hours → refused', !!promoInputError({ promo: true, termHours: 1.5, price: 1 }), true);
eq('$0 → refused (a free trial is not this feature)', !!promoInputError({ promo: true, termHours: 1, price: 0 }), true);
eq('negative price → refused', !!promoInputError({ promo: true, termHours: 1, price: -1 }), true);
eq('headline at the limit → ok', promoInputError({ promo: true, termHours: 1, price: 1, promoHeadline: 'x'.repeat(PROMO_HEADLINE_MAX) }), null);
eq('headline over the limit → refused', !!promoInputError({ promo: true, termHours: 1, price: 1, promoHeadline: 'x'.repeat(PROMO_HEADLINE_MAX + 1) }), true);
eq('forced: no renewal', PROMO_FORCED_FIELDS.renewalAllowed, false);
eq('forced: no auto-renew default', PROMO_FORCED_FIELDS.autoRenewDefault, false);
eq('forced: not sold in days', PROMO_FORCED_FIELDS.durationDays, 0);
eq('forced: reminder off', PROMO_FORCED_FIELDS.preRenewalReminderHours, 0);

// ── one per account ────────────────────────────────────────────────────────
const t = new Date('2026-12-25T12:00:00Z');
eq('active trial counts', promoOrderCountsAsUsed({ status: 'ACTIVE', activatedAt: t }), true);
eq('expired trial counts', promoOrderCountsAsUsed({ status: 'EXPIRED', activatedAt: t }), true);
eq('unpaid trial order counts (it is still open)', promoOrderCountsAsUsed({ status: 'NEW', activatedAt: null }), true);
eq('paid, waiting for a proxy counts', promoOrderCountsAsUsed({ status: 'PROVISIONING', activatedAt: null }), true);
eq('suspended trial counts', promoOrderCountsAsUsed({ status: 'SUSPENDED', activatedAt: t }), true);
eq('activated then cancelled counts (the proxy was handed over)', promoOrderCountsAsUsed({ status: 'CANCELLED', activatedAt: t }), true);
eq('cancelled before activation does NOT count', promoOrderCountsAsUsed({ status: 'CANCELLED', activatedAt: null }), false);
eq('where-shape is per client and per plan', promoUsedWhere('CLI-1', 'PLAN-T'), { clientId: 'CLI-1', planId: 'PLAN-T', NOT: { status: 'CANCELLED', activatedAt: null } });
eq('qty 1 ok', promoQtyOk(1), true);
eq('qty 2 refused', promoQtyOk(2), false);
eq('qty 0 refused', promoQtyOk(0), false);

// ── banner sentence ────────────────────────────────────────────────────────
eq('default headline', promoHeadlineText({ durationDays: 0, promo: true, termHours: 1 }), 'Try a 5G mobile proxy for 1 hour');
eq('custom headline wins', promoHeadlineText({ durationDays: 0, promo: true, termHours: 1, promoHeadline: '  Test drive  ' }), 'Test drive');
eq('blank custom → default', promoHeadlineText({ durationDays: 0, promo: true, termHours: 3, promoHeadline: '   ' }), 'Try a 5G mobile proxy for 3 hours');

// ── crypto for a small amount ──────────────────────────────────────────────
eq('every listed promo coin is a real picker coin', PROMO_COINS.every(c => NP_COINS.some(n => n.code === c)), true);
eq('normal order, $10 → any coin', cryptoAmountAllowed('BTC', CRYPTO_MIN_USD, false), true);
eq('normal order, $9.99 → refused', cryptoAmountAllowed('BTC', 9.99, false), false);
eq('normal order below the floor is refused even for a promo coin', NP_COINS.every(c => !cryptoAmountAllowed(c.code, 1, false)), true);
eq('trial priced at or above the flat floor → any coin', cryptoAmountAllowed('BTC', 12, true), true);
eq('trial below $1 → no coin', promoCoins(PROMO_CRYPTO_FLOOR_USD - 0.01).length, 0);
eq('trial $1 → exactly the measured list', promoCoins(1).map(c => c.code).sort(), [...PROMO_COINS].sort());
eq('trial $1, a coin outside the list → refused', NP_COINS.filter(c => !PROMO_COINS.includes(c.code)).every(c => !cryptoAmountAllowed(c.code, 1, true)), true);
eq('trial $1, a coin inside the list → allowed', PROMO_COINS.every(c => cryptoAmountAllowed(c, 1, true)), true);
eq('code case does not matter', PROMO_COINS.every(c => cryptoAmountAllowed(c.toLowerCase(), 1, true)), true);
eq('an unknown ticker is refused', cryptoAmountAllowed('DOGE', 1, true), false);
eq('copy for an existing order gives no quantity advice', /quantity/.test(cryptoMinCopy(8, false, false)), false);
eq('copy at checkout keeps the quantity advice', /quantity/.test(cryptoMinCopy(8, false)), true);
eq('copy, normal order', cryptoMinCopy(1, false).includes(`$${CRYPTO_MIN_USD}`), true);
eq('copy, trial with no coins says balance only', promoCoins(0.5).length === 0 && cryptoMinCopy(0.5, true).includes('balance only'), true);

// ── client labels for a trial ──────────────────────────────────────────────
const NOW = t.getTime(), MIN = 60_000, H = 3_600_000;
eq('trial is never in the renewal set (30 min left)', needsRenewal('ACTIVE', NOW + 30 * MIN, NOW, true), false);
eq('trial is never in the renewal set (past its end)', needsRenewal('ACTIVE', NOW - MIN, NOW, true), false);
eq('a normal order with 30 min left still is', needsRenewal('ACTIVE', NOW + 30 * MIN, NOW), true);
eq('no Renew button for a trial', canRenewNow('ACTIVE', NOW + 30 * MIN, NOW, false, true), false);
eq('Renew stays for a normal order', canRenewNow('ACTIVE', NOW + 30 * MIN, NOW), true);
eq('42 minutes left', trialExpiryLabel('ACTIVE', expiryInfo(NOW + 42 * MIN + 30_000, NOW)), '42m left');
eq('59m 59s left → 59m', trialExpiryLabel('ACTIVE', expiryInfo(NOW + H - 1000, NOW)), '59m left');
eq('20 seconds left → 1m (never "0m")', trialExpiryLabel('ACTIVE', expiryInfo(NOW + 20_000, NOW)), '1m left');
eq('exactly 1 hour left', trialExpiryLabel('ACTIVE', expiryInfo(NOW + H, NOW)), '1h left');
eq('2.5 hours left', trialExpiryLabel('ACTIVE', expiryInfo(NOW + 2.5 * H, NOW)), '2h left');
eq('term over, sweep not run yet', trialExpiryLabel('ACTIVE', expiryInfo(NOW - 2 * MIN, NOW)), 'Ending now');
eq('ended 10 minutes ago', trialExpiryLabel('EXPIRED', expiryInfo(NOW - 10 * MIN, NOW)), 'Ended <1h ago');
eq('ended 3 hours ago', trialExpiryLabel('EXPIRED', expiryInfo(NOW - 3 * H, NOW)), 'Ended 3h ago');
eq('no end date → empty', trialExpiryLabel('PROVISIONING', expiryInfo(null, NOW)), '');
eq('a trial label never says Expiring / Due / Renew', ['ACTIVE', 'EXPIRED'].flatMap(s => [NOW + 5 * MIN, NOW - 5 * MIN, NOW - 5 * H].map(e => trialExpiryLabel(s, expiryInfo(e, NOW)))).some(l => /Expir|Due|Renew/.test(l)), false);

// ── site banner ────────────────────────────────────────────────────────────
{
  const LIVE = new Set(['New York']);
  const plan = { promo: true, active: true, deletedAt: null, visibility: 'PUBLIC', region: 'New York', availableQuota: 5, capacityState: null };
  eq('banner: active public promo with seats → shown', promoBannerVisible(plan, LIVE, 0), true);
  eq('banner: last seat free → shown', promoBannerVisible(plan, LIVE, 4), true);
  eq('banner: all seats held → hidden', promoBannerVisible(plan, LIVE, 5), false);
  eq('banner: plan disabled → hidden', promoBannerVisible({ ...plan, active: false }, LIVE, 0), false);
  eq('banner: plan deleted → hidden', promoBannerVisible({ ...plan, deletedAt: new Date() }, LIVE, 0), false);
  eq('banner: internal plan → hidden', promoBannerVisible({ ...plan, visibility: 'INTERNAL' }, LIVE, 0), false);
  eq('banner: location switched off → hidden', promoBannerVisible({ ...plan, region: 'Ohio' }, LIVE, 0), false);
  eq('banner: marked sold out → hidden', promoBannerVisible({ ...plan, capacityState: 'SOLD_OUT' }, LIVE, 0), false);
  eq('banner: a normal plan is never a banner', promoBannerVisible({ ...plan, promo: false }, LIVE, 0), false);
  eq('checkout path', promoCheckoutPath('PLAN-VERI-TRIAL-1H'), '/checkout?plan=PLAN-VERI-TRIAL-1H');
  eq('guest goes through sign-in with the checkout as return', promoGuestHref('PLAN-VERI-TRIAL-1H'), '/login?return=%2Fcheckout%3Fplan%3DPLAN-VERI-TRIAL-1H');
  eq('guest link for sign-up', promoGuestHref('P', '/register'), '/register?return=%2Fcheckout%3Fplan%3DP');
  const html = renderPromoRailHtml({ planId: 'PLAN-VERI-TRIAL-1H', text: 'Try <b>5G</b> & "more"', price: '$1', termLabel: '1 hour' });
  eq('rail: admin text is escaped', html.includes('Try &lt;b&gt;5G&lt;/b&gt; &amp; &quot;more&quot;'), true);
  eq('rail: raw admin markup never reaches the page', html.includes('Try <b>5G'), false);
  eq('rail: the price sits outside the truncating text', /<\/span><\/span><b class="promo-rail__price">— \$1<\/b>/.test(html), true);
  eq('rail: landing variant sits in the Plans section', html.includes('promo-rail promo-rail--plans'), true);
  eq('rail: price shown', html.includes('— $1'), true);
  eq('rail: carries the plan id', html.includes('data-promo-rail="PLAN-VERI-TRIAL-1H"'), true);
  eq('rail: links to sign-in with the trial checkout', html.includes('href="/login?return=%2Fcheckout%3Fplan%3DPLAN-VERI-TRIAL-1H"'), true);
  eq('rail: no close button, no script, no stored dismissal (owner decision 2026-12-26)', [/<button/.test(html), /<script/.test(html), /localStorage|dismiss|promo-rail__close/i.test(html)], [false, false, false]);
  eq('rail: ends with the action', html.endsWith('<span class="arr">→</span></a></div>'), true);
  eq('rail: the phone icon sits between the tag and the text', /<span class="promo-rail__tag">Trial<\/span><svg class="promo-rail__icon"[^]*<\/svg><span class="promo-rail__text">/.test(html), true);
  eq('rail: no motion mark by default', html.includes('data-promo-motion'), false);
  eq('rail: motion every 10 s', renderPromoRailHtml({ planId: 'P', text: 't', price: '$1', termLabel: '1 hour' }, 10).includes(' data-promo-motion="10" '), true);
  eq('rail: the moving text is marked', (html.match(/promo-fx/g) ?? []).length, 2);
  eq('rail: no "one per account" text on the banner', /one per account/i.test(html), false);
  const evil = renderPromoRailHtml({ planId: 'X"</script><script>alert(1)', text: 't', price: '$1', termLabel: '1 hour' });
  eq('rail: a hostile plan id cannot add a script tag', /<script|<\/script/.test(evil), false);
  eq('rail: a hostile plan id cannot break out of the attribute', evil.includes('data-promo-rail="X&quot;'), true);
}

// The banner leaves a client who bought any other plan.
{
  const at = new Date('2026-12-01T00:00:00Z');
  eq('bought: paid states', ['PROVISIONING', 'ACTIVE', 'SUSPENDED', 'EXPIRED', 'PENDING_RENEWAL'].map(status => orderCountsAsBought({ status, activatedAt: null })), [true, true, true, true, true]);
  eq('bought: not paid yet, or cancelled before payment', ['NEW', 'AWAITING', 'CANCELLED'].map(status => orderCountsAsBought({ status, activatedAt: null })), [false, false, false]);
  eq('bought: cancelled or refunded after it was active still counts', orderCountsAsBought({ status: 'CANCELLED', activatedAt: at }), true);
  eq('bought: where-shape — this client, every plan but the trial, paid', promoOtherPlanWhere('USR-1', 'PLAN-T'), { clientId: 'USR-1', planId: { not: 'PLAN-T' }, OR: [{ activatedAt: { not: null } }, { status: { in: ['PROVISIONING', 'ACTIVE', 'SUSPENDED', 'EXPIRED', 'PENDING_RENEWAL'] } }] });
}

// Site banner: text motion setting.
{
  eq('motion: allowed intervals', [...MOTION_SECONDS], [0, 5, 10, 15, 30, 60]);
  eq('motion: anything else is off', [coerceMotionSec(10), coerceMotionSec('30'), coerceMotionSec(7), coerceMotionSec(-5), coerceMotionSec(undefined), coerceMotionSec('x')], [10, 30, 0, 0, 0, 0]);
  eq('motion: an old stored banner has no motion', coerceAnnouncement({ enabled: true, text: 'a', href: '#plans', variant: 'promo' }).motionSec, 0);
  const on = renderPromoHtml({ enabled: true, text: 'Sale', href: '#plans', variant: 'promo', motionSec: 15 });
  eq('motion: nav line carries the interval and the moving text', [on.includes('<a class="nav__promo" href="#plans" data-promo-motion="15">'), on.includes('<span class="promo-fx" ')], [true, true]);
  eq('motion: off = no mark on the nav line', renderPromoHtml({ enabled: true, text: 'Sale', href: '#plans', variant: 'promo', motionSec: 0 }).includes('data-promo-motion'), false);
}

console.log(`\npromo: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
