// Standalone unit test for first-party behaviour tracking (lib/track-events.ts)
// and the analytics read-side rules (lib/analytics.ts pure helpers).
// Run: npx tsx scripts/test-tracking.ts
import {
  CLIENT_EVENTS, SERVER_EVENTS, isClientEvent, isServerEvent, scrubText, sanitizeProps, normalizePath,
  normalizeReferrer, attributionFromUrl, encodeAttribution, decodeAttribution, cleanTag, isTelegramSrc,
  isBotUa, deviceClass, countryFromHeaders, newTrackId, isTrackId, TRACK_RETENTION_DAYS,
} from '../src/lib/track-events';
import { parseRange, matchesSrcFilter, srcBucket, sumFunnel, bucketShares, pct, emptyFunnel, isUserKey, type SrcRow } from '../src/lib/analytics';

let pass = 0, fail = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++; else { fail++; console.error(`FAIL ${name}\n  got:  ${JSON.stringify(got)}\n  want: ${JSON.stringify(want)}`); }
};

// ── allowlist ──────────────────────────────────────────────────────────────
eq('page_view is a client event', isClientEvent('page_view'), true);
eq('unknown name refused', isClientEvent('drop_table'), false);
eq('non-string refused', isClientEvent(42), false);
for (const n of SERVER_EVENTS) eq(`browser cannot send ${n}`, isClientEvent(n), false);
for (const n of SERVER_EVENTS) eq(`${n} is a server event`, isServerEvent(n), true);
eq('no name is both client and server', CLIENT_EVENTS.some(n => isServerEvent(n)), false);
eq('retention is 180 days', TRACK_RETENTION_DAYS, 180);

// ── privacy scrubbing ──────────────────────────────────────────────────────
eq('email masked', scrubText('Email jane.doe+x@mail.example.org already registered'), 'Email [email] already registered');
eq('proxy host:port:user:pass masked', scrubText('use 203.0.113.7:8080:user:secret now'), 'use [redacted] now');
eq('user:pass@host masked', scrubText('http user:pw@proxy.example.com'), 'http [redacted]');
eq('hostname:port masked', scrubText('proxy us1.odatai.com:31280'), 'proxy [redacted]');
eq('long token masked', scrubText('token abcdefghijklmnopqrstuvwxyz012345'), 'token [redacted]');
eq('control chars + spaces collapsed', scrubText(' a\n\tb  c '), 'a b c');
eq('capped at 120', scrubText('x '.repeat(200)).length <= 120, true);
eq('plain copy kept', scrubText('Insufficient balance'), 'Insufficient balance');

eq('only allowlisted keys survive', sanitizeProps({ label: 'Buy now', password: 'Hunter22', email: 'a@b.co', duration: 30 }), { label: 'Buy now', duration: 30 });
eq('values scrubbed', sanitizeProps({ message: 'Email a@b.co taken' }), { message: 'Email [email] taken' });
eq('non-finite numbers dropped', sanitizeProps({ amount: Infinity, qty: 2 }), { qty: 2 });
eq('objects / arrays dropped', sanitizeProps({ label: { a: 1 }, plan: ['x'] }), null);
eq('booleans kept', sanitizeProps({ trial: true }), { trial: true });
eq('amount rounded to cents', sanitizeProps({ amount: 19.999 }), { amount: 20 });
eq('array input → null', sanitizeProps(['a']), null);
eq('null input → null', sanitizeProps(null), null);

// ── paths ──────────────────────────────────────────────────────────────────
eq('query stripped (verify token never stored)', normalizePath('/verify?token=abcdefabcdefabcdefabcdef123&return=/checkout'), '/verify');
eq('reset token stripped', normalizePath('/reset?token=x'), '/reset');
eq('order id collapsed', normalizePath('/orders/ORD-12345'), '/orders/[id]');
eq('numeric id collapsed', normalizePath('/proxies/918'), '/proxies/[id]');
eq('root', normalizePath('/'), '/');
eq('trailing slash dropped', normalizePath('/checkout/'), '/checkout');
eq('hash dropped', normalizePath('/#plans'), '/');
eq('junk → /', normalizePath(undefined), '/');
eq('full URL → path', normalizePath('https://odatai.com/register?src=tg:a1'), '/register');

eq('external referrer → hostname', normalizeReferrer('https://www.google.com/search?q=proxy', 'odatai.com'), 'google.com');
eq('internal referrer → path', normalizeReferrer('https://odatai.com/login?return=/checkout', 'odatai.com'), '/login');
eq('t.me referrer', normalizeReferrer('https://t.me/odatai_proxy_bot', 'odatai.com'), 't.me');
eq('javascript: referrer refused', normalizeReferrer('javascript:alert(1)', 'odatai.com'), null);
eq('empty referrer', normalizeReferrer('', 'odatai.com'), null);

// ── attribution ────────────────────────────────────────────────────────────
eq('src from the page URL', attributionFromUrl('/register?return=/checkout&src=tg:AD-7').src, 'tg:ad-7');
eq('src inside return (edge redirect to /login)', attributionFromUrl('/login?return=' + encodeURIComponent('/checkout?duration=30&src=tg:ad9')).src, 'tg:ad9');
eq('utm read', attributionFromUrl('/?utm_source=Google&utm_medium=cpc&utm_campaign=x1'), { src: null, utmSource: 'google', utmMedium: 'cpc', utmCampaign: 'x1' });
eq('markup tag dropped', attributionFromUrl('/?src=<script>').src, null);
eq('url tag dropped', cleanTag('https://evil.example'), null);
eq('no params → empty', attributionFromUrl('/pricing'), { src: null, utmSource: null, utmMedium: null, utmCampaign: null });
const a = { src: 'tg:ad1', utmSource: null, utmMedium: 'bot', utmCampaign: null };
eq('cookie round-trip', decodeAttribution(encodeAttribution(a)), a);
eq('garbage cookie → empty', decodeAttribution('<x>|y z'), { src: null, utmSource: null, utmMedium: null, utmCampaign: null });
eq('tg tag is Telegram', isTelegramSrc('tg:ad-1'), true);
eq('tg_bot is Telegram', isTelegramSrc('tgbot'), true);
eq('other tag is not', isTelegramSrc('google'), false);
eq('no tag is not', isTelegramSrc(null), false);

// ── device / bots / country / ids ──────────────────────────────────────────
const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';
const ipad = 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15';
const androidTab = 'Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 Chrome/120 Safari/537.36';
const androidPhone = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36';
const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/120 Safari/537.36';
eq('iphone → mobile', deviceClass(iphone), 'mobile');
eq('android phone → mobile', deviceClass(androidPhone), 'mobile');
eq('ipad → tablet', deviceClass(ipad), 'tablet');
eq('android tablet → tablet', deviceClass(androidTab), 'tablet');
eq('mac → desktop', deviceClass(mac), 'desktop');
eq('TelegramBot preview is a bot', isBotUa('TelegramBot (like TwitterBot)'), true);
eq('Googlebot is a bot', isBotUa('Mozilla/5.0 (compatible; Googlebot/2.1)'), true);
eq('curl is a bot', isBotUa('curl/8.4.0'), true);
eq('missing UA treated as bot', isBotUa(null), true);
eq('real browser is not a bot', isBotUa(iphone), false);
eq('country from cf header', countryFromHeaders(h => (h === 'cf-ipcountry' ? 'us' : null)), 'US');
eq('unknown country ignored', countryFromHeaders(h => (h === 'cf-ipcountry' ? 'XX' : null)), null);
eq('no header → null', countryFromHeaders(() => null), null);
const id = newTrackId();
eq('new id is valid', isTrackId(id), true);
eq('ids differ', newTrackId() !== id, true);
eq('forged cookie refused', isTrackId('USR-0001; admin'), false);

// ── analytics helpers ──────────────────────────────────────────────────────
const now = Date.parse('2026-12-25T12:00:00Z');
const r7 = parseRange({}, now);
eq('default range 7 days', [r7.preset, Math.round((now - r7.from.getTime()) / 86_400_000)], ['7d', 7]);
eq('preset 30d', parseRange({ range: '30d' }, now).preset, '30d');
const custom = parseRange({ from: '2026-12-01', to: '2026-12-03' }, now);
eq('custom from', custom.from.toISOString(), '2026-12-01T00:00:00.000Z');
eq('custom to inclusive', custom.to.toISOString(), '2026-12-04T00:00:00.000Z');
eq('custom marks no preset', custom.preset, null);
eq('reversed custom falls back', parseRange({ from: '2026-12-05', to: '2026-12-01' }, now).preset, '7d');
eq('bad date falls back', parseRange({ from: '12/01/2026' }, now).preset, '7d');

eq('filter all', matchesSrcFilter('', null), true);
eq('filter tg matches tg:ad', matchesSrcFilter('tg', 'tg:ad1'), true);
eq('filter tg skips direct', matchesSrcFilter('tg', null), false);
eq('filter direct', matchesSrcFilter('direct', null), true);
eq('filter other', [matchesSrcFilter('other', 'google'), matchesSrcFilter('other', 'tg:x')], [true, false]);
eq('filter exact', [matchesSrcFilter('tg:ad1', 'tg:ad1'), matchesSrcFilter('tg:ad1', 'tg:ad2')], [true, false]);
eq('buckets', [srcBucket('tg:a'), srcBucket('x'), srcBucket(null)], ['telegram', 'other', 'direct']);

const row = (src: string | null, visitors: number, signup: number, paid: number): SrcRow =>
  ({ ...emptyFunnel(), src, visitors, signup, paid });
const rows = [row('tg:ad1', 10, 3, 1), row('tg:ad2', 5, 1, 1), row(null, 20, 2, 0), row('google', 5, 0, 0)];
eq('sum all', sumFunnel(rows).visitors, 40);
eq('sum tg', [sumFunnel(rows, 'tg').visitors, sumFunnel(rows, 'tg').paid], [15, 2]);
eq('sum exact tag', sumFunnel(rows, 'tg:ad2').signup, 1);
const sh = bucketShares(rows);
eq('telegram share', pct(sh.telegram.visitors, 40), 37.5);
eq('direct bucket', sh.direct.visitors, 20);
eq('pct of 0', pct(3, 0), 0);
eq('user key', [isUserKey('USR-0001'), isUserKey('ab12cd34ef56ab12cd34ef56')], [true, false]);

console.log(`\ntracking: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
