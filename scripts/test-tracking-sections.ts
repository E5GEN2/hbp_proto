// Standalone unit test for the tracking follow-up: sections, scroll depth,
// generic clicks, purchase USD, media-buying sums and the summary-feed auth.
// Run: npx tsx scripts/test-tracking-sections.ts
import {
  SECTION_RULES, AREA_RULES, cleanSectionId, isSectionVisible, newScrollMarks, hrefPath, clickLabel,
  isClientEvent, isServerEvent, sanitizeProps, TRACK_RATE_LIMIT,
} from '../src/lib/track-events';
import { emptyFunnel, sumFunnel, bucketShares, summaryRow, perHead, type SrcRow } from '../src/lib/analytics';
import { checkSummaryAuth, SUMMARY_TOKEN_ENV, SUMMARY_TOKEN_MIN_LEN } from '../src/lib/track-summary-auth';

let pass = 0, fail = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++; else { fail++; console.error(`FAIL ${name}\n  got:  ${JSON.stringify(got)}\n  want: ${JSON.stringify(want)}`); }
};

// ── allowlist ──────────────────────────────────────────────────────────────
for (const n of ['click', 'section_view', 'section_time', 'scroll_depth', 'cta_click']) eq(`${n} accepted from the browser`, isClientEvent(n), true);
eq('purchase stays server-only', [isClientEvent('payment_confirmed'), isServerEvent('payment_confirmed')], [false, true]);
eq('rate limit has CGNAT headroom', TRACK_RATE_LIMIT >= 300, true);
eq('section/click/usd props kept', sanitizeProps({ section: 'plans', href: '/login', element: 'a', depth: 75, seconds: 12, usd: 55 }),
  { section: 'plans', href: '/login', element: 'a', depth: 75, seconds: 12, usd: 55 });
eq('form value keys still dropped', sanitizeProps({ value: 'Hunter22', label: 'Sign in' }), { label: 'Sign in' });

// ── section ids ────────────────────────────────────────────────────────────
const ids = SECTION_RULES.map(r => r[1]);
eq('section ids unique', new Set(ids).size, ids.length);
eq('section ids clean', ids.every(id => cleanSectionId(id) === id), true);
for (const want of ['hero', 'plans', 'features', 'faq', 'final-cta', 'footer', 'trial-banner', 'announcement', 'nav']) eq(`has ${want}`, ids.includes(want), true);
eq('trial banner resolved before plans (innermost first)', ids.indexOf('trial-banner') < ids.indexOf('plans'), true);
eq('area fallbacks present', AREA_RULES.map(r => r[1]).includes('sidebar'), true);
eq('data-section cleaned', cleanSectionId('  Pricing Table!! '), 'pricing-table');
eq('empty data-section', cleanSectionId('***'), null);
eq('data-section capped', (cleanSectionId('x'.repeat(80)) ?? '').length, 40);

// ── visibility + scroll ────────────────────────────────────────────────────
eq('half visible → in view', isSectionVisible(0.5, 100, 800), true);
eq('tall section filling half the screen → in view', isSectionVisible(0.2, 400, 800), true);
eq('sliver → not in view', isSectionVisible(0.1, 80, 800), false);
eq('nothing → not in view', isSectionVisible(0, 0, 800), false);
eq('top of a long page: nothing', newScrollMarks(0, 800, 4000, new Set()), []);
eq('quarter', newScrollMarks(200, 800, 4000, new Set()), [25]);
eq('jump to bottom reports all', newScrollMarks(3200, 800, 4000, new Set()), [25, 50, 75, 100]);
eq('already reported not repeated', newScrollMarks(3200, 800, 4000, new Set([25, 50])), [75, 100]);
eq('short page: no marks', newScrollMarks(0, 800, 900, new Set()), []);

// ── hrefs + labels ─────────────────────────────────────────────────────────
eq('query stripped', hrefPath('/login?return=%2Fcheckout%3Fduration%3D30&src=tg:a'), '/login');
eq('ids collapsed', hrefPath('/orders/ORD-1234?x=1'), '/orders/[id]');
eq('anchor kept', hrefPath('#plans'), '#plans');
eq('root + anchor', hrefPath('/#faq'), '/#faq');
eq('own absolute URL → path', hrefPath('https://odatai.com/register?src=x', 'odatai.com'), '/register');
eq('external → host + path', hrefPath('https://t.me/USodatai?start=abc'), 't.me/USodatai');
eq('external root → host', hrefPath('https://www.example.org/'), 'example.org');
eq('mailto → scheme only (no address)', hrefPath('mailto:hk@example.com'), 'mailto');
eq('tel → scheme only', hrefPath('tel:+15551234'), 'tel');
eq('javascript: dropped', hrefPath('javascript:void(0)'), null);
eq('empty', hrefPath(''), null);

eq('data label wins', clickLabel({ dataLabel: 'Plan 30d', aria: 'x', text: 'Buy now' }), 'Plan 30d');
eq('aria before text', clickLabel({ aria: 'Telegram', text: '' }), 'Telegram');
eq('title for icon buttons', clickLabel({ title: 'Sign out', text: ' ' }), 'Sign out');
eq('text collapsed', clickLabel({ text: '  Buy now\n  →  ' }), 'Buy now →');
eq('submit caption used', clickLabel({ buttonValue: 'Create account' }), 'Create account');
eq('email in a label masked', clickLabel({ text: 'Signed in as a@b.co' }), 'Signed in as [email]');
eq('label capped at 60', clickLabel({ text: 'y '.repeat(100) }).length <= 60, true);
eq('nothing → empty', clickLabel({}), '');

// ── media buying sums ──────────────────────────────────────────────────────
const row = (src: string | null, o: Partial<SrcRow>): SrcRow => ({ ...emptyFunnel(), src, ...o });
const rows = [
  row('tg:ad1', { visitors: 100, signup: 10, trials: 4, paid: 3, purchases: 4, revenue: 129.5 }),
  row('tg:ad2', { visitors: 50, signup: 2, trials: 1, paid: 1, purchases: 1, revenue: 19 }),
  row(null, { visitors: 40, signup: 1, paid: 0 }),
];
const tg = sumFunnel(rows, 'tg');
eq('tg revenue summed', tg.revenue, 148.5);
eq('tg trials / purchases', [tg.trials, tg.purchases], [5, 5]);
eq('bucket revenue', bucketShares(rows).telegram.revenue, 148.5);
eq('direct revenue 0', bucketShares(rows).direct.revenue, 0);
eq('per head', [perHead(148.5, 150), perHead(10, 0)], [0.99, 0]);
const sr = summaryRow(rows[0]);
eq('summary row shape', sr, {
  src: 'tg:ad1', visitors: 100, signups: 10, verified: 0, checkouts: 0, trials: 4, purchasers: 3, purchases: 4,
  revenueUsd: 129.5, signupRate: 10, purchaseRate: 3, revenuePerVisitorUsd: 1.3,
});
eq('string revenue from SQL tolerated', summaryRow(row('x', { revenue: '12.345' as unknown as number })).revenueUsd, 12.35);

// ── summary feed auth ──────────────────────────────────────────────────────
const secret = 'a'.repeat(SUMMARY_TOKEN_MIN_LEN) + 'Zz9';
eq('env name', SUMMARY_TOKEN_ENV, 'TRACK_SUMMARY_TOKEN');
eq('no secret → unconfigured', checkSummaryAuth(`Bearer ${secret}`, undefined), 'unconfigured');
eq('short secret → unconfigured', checkSummaryAuth('Bearer short', 'short'), 'unconfigured');
eq('right token', checkSummaryAuth(`Bearer ${secret}`, secret), 'ok');
eq('scheme case-insensitive', checkSummaryAuth(`bearer ${secret}`, secret), 'ok');
eq('wrong token', checkSummaryAuth(`Bearer ${secret}x`, secret), 'denied');
eq('no header', checkSummaryAuth(null, secret), 'denied');
eq('basic auth refused', checkSummaryAuth(`Basic ${secret}`, secret), 'denied');
eq('token in two parts refused', checkSummaryAuth(`Bearer ${secret} extra`, secret), 'denied');

console.log(`\ntracking sections/clicks/summary: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
