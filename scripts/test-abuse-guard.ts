// Standalone assertion test for the sign-in / sign-up abuse rules (no test
// runner in the repo). Run: pnpm exec tsx scripts/test-abuse-guard.ts
import {
  BurstMeter, LOGIN_ACCT_DAY_MAX, LOGIN_ACCT_MAX, RESET_DETAIL_PREFIX, UNVERIFIED_ACCOUNT_TTL_DAYS,
  isUndeliverableEmail, knownIpPrefix, purgeDetail, resetDetail, throttleMessage, throttleWhy, throttledDetail,
} from '../src/lib/abuse-guard';
import { loginDetail } from '../src/lib/auth-audit';
import { adminBurstAlert, adminLoginThrottleAlert } from '../src/lib/telegram';
import { hitRateLimit } from '../src/lib/rate-limit';

let pass = 0, fail = 0;
function eq(label: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; } else { fail++; console.error(`✗ ${label}\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`); }
}

// ── isUndeliverableEmail: the addresses the 2026-12-13 probe used ─────────
for (const e of ['rl1@example.com', 'ma@example.com', 'a@EXAMPLE.org', 'a@mail.example.net', 'a@host.test',
  'a@x.invalid', 'a@box.localhost', 'a@corp.example', 'a@printer.local', 'a@localhost', 'nodomain', 'a@', 'a@example.com.']) {
  eq(`undeliverable: ${e}`, isUndeliverableEmail(e), true);
}
for (const e of ['client@gmail.com', 'x@euploading.com', 'a@myexample.com', 'a@example.co', 'a@contest.io',
  'a@testing.com', 'a@sub.domain.co.uk', 'a@example.com.ua']) {
  eq(`deliverable: ${e}`, isUndeliverableEmail(e), false);
}

// ── knownIpPrefix ─────────────────────────────────────────────────────────
eq('ipv4: whole address, closed with a space', knownIpPrefix('73.12.4.9'), '73.12.4.9 ');
eq('ipv4: surrounding space trimmed', knownIpPrefix(' 73.12.4.9 '), '73.12.4.9 ');
eq('ipv6: full form → /64', knownIpPrefix('2A01:cb00:1:2:aaaa:bbbb:cccc:dddd'), '2a01:cb00:1:2:');
eq('ipv6: :: in the host half → exact address', knownIpPrefix('2a01:cb00:1:2::5'), '2a01:cb00:1:2::5 ');
eq('ipv6: :: in the prefix → exact address', knownIpPrefix('2a01::1:2:3:4:5'), '2a01::1:2:3:4:5 ');
eq('unknown → null', knownIpPrefix('unknown'), null);
eq('empty → null', knownIpPrefix(''), null);
eq('LIKE wildcards rejected', knownIpPrefix('1.2.3.%'), null);
eq('underscore rejected', knownIpPrefix('1_2_3_4'), null);
eq('text rejected', knownIpPrefix('1.2.3.4 · client'), null);
// The prefix must match the row AUTH.LOGIN really writes, and only that IP.
const row = loginDetail({ ip: '73.12.4.9', ua: 'curl/7.88.1', role: 'CLIENT' });
eq('ipv4 prefix matches its own sign-in row', row.startsWith(`Signed in from ${knownIpPrefix('73.12.4.9')}`), true);
eq('ipv4 prefix does not match a longer address', loginDetail({ ip: '73.12.4.90', ua: '', role: 'CLIENT' })
  .startsWith(`Signed in from ${knownIpPrefix('73.12.4.9')}`), false);
const v6 = loginDetail({ ip: '2a01:cb00:1:2:9999:8888:7777:6666', ua: '', role: 'CLIENT' });
eq('ipv6 /64 matches another host in the same network', v6.startsWith(`Signed in from ${knownIpPrefix('2a01:cb00:1:2:aaaa:bbbb:cccc:dddd')}`), true);
eq('ipv6 /64 does not match the next network', loginDetail({ ip: '2a01:cb00:1:20:9999:8888:7777:6666', ua: '', role: 'CLIENT' })
  .startsWith(`Signed in from ${knownIpPrefix('2a01:cb00:1:2:aaaa:bbbb:cccc:dddd')}`), false);

// ── resetDetail: the reset row carries the address isKnownIp() looks for ──
eq('reset row with an address', resetDetail('73.12.4.9'), 'Password reset via email link from 73.12.4.9');
eq('reset row without an address keeps the old text', resetDetail('unknown'), RESET_DETAIL_PREFIX);
eq('reset row is found by the prefix', resetDetail('73.12.4.9 ').startsWith(RESET_DETAIL_PREFIX), true);
eq('reset row matches the known-IP pattern', (resetDetail('73.12.4.9') + ' ').startsWith(`${RESET_DETAIL_PREFIX} from ${knownIpPrefix('73.12.4.9')}`), true);

// ── throttle texts ────────────────────────────────────────────────────────
eq('burst reason', throttleWhy('burst'), `More than ${LOGIN_ACCT_MAX} attempts in 15 minutes`);
eq('daily reason', throttleWhy('daily'), `${LOGIN_ACCT_DAY_MAX} wrong passwords in 24 hours`);
eq('log row', throttledDetail({ ip: '1.2.3.4', tier: 'burst', ua: 'curl/7.88.1' }),
  'Sign-in refused from 1.2.3.4 · more than 10 attempts in 15 minutes · new addresses are held, known ones still sign in · curl/7.88.1');
eq('the visitor is told the way out', throttleMessage().includes('reset your password'), true);

// ── the in-memory account tier: the 11th attempt is refused, whatever the IP ─
const key = `login:acct:test-${process.pid}`;
const waits = Array.from({ length: LOGIN_ACCT_MAX + 2 }, () => hitRateLimit(key, LOGIN_ACCT_MAX, 15 * 60_000));
eq('first 10 attempts pass', waits.slice(0, LOGIN_ACCT_MAX).every(w => w === 0), true);
eq('attempts 11 and 12 are refused', waits.slice(LOGIN_ACCT_MAX).every(w => w > 0), true);

// ── BurstMeter ────────────────────────────────────────────────────────────
const T0 = 1_000_000;
{
  const m = new BurstMeter(6, 600_000);
  const fired = Array.from({ length: 20 }, (_, i) => m.hit(T0 + i * 1000));
  eq('fires exactly once, on the 6th event', fired.map((f, i) => (f ? i + 1 : 0)).filter(Boolean), [6]);
  eq('count is the events in the window', m.count, 20);
  eq('still quiet 59 minutes later, burst ongoing', Array.from({ length: 10 }, (_, i) => m.hit(T0 + 59 * 60_000 + i)).some(Boolean), false);
  eq('repeats after an hour while the burst goes on', Array.from({ length: 10 }, (_, i) => m.hit(T0 + 61 * 60_000 + i)).filter(Boolean).length, 1);
}
{
  const m = new BurstMeter(6, 600_000);
  eq('5 events in a window stay quiet', Array.from({ length: 5 }, (_, i) => m.hit(T0 + i)).some(Boolean), false);
  eq('a new window starts the count again', m.hit(T0 + 600_000), false);
  eq('count after the reset', m.count, 1);
}
{
  const m = new BurstMeter(3, 600_000);
  m.hit(T0); m.hit(T0 + 1);
  eq('threshold reached', m.hit(T0 + 2), true);
  m.undelivered(T0 + 2);
  eq('failed send: quiet for the retry gap', m.hit(T0 + 30_000), false);
  eq('failed send: tried again after a minute', m.hit(T0 + 2 + BurstMeter.RETRY_MS), true);
  eq('delivered now: quiet again', m.hit(T0 + 3 + BurstMeter.RETRY_MS), false);
}
{
  const m = new BurstMeter(1, 600_000);
  eq('threshold 1 fires on the first event', m.hit(T0), true);
  eq('and not on the second', m.hit(T0 + 1), false);
}

// ── log + ops texts ───────────────────────────────────────────────────────
eq('purge row, one account', purgeDetail(['USR-0101']),
  `Sweep removed 1 account whose email was not confirmed within ${UNVERIFIED_ACCOUNT_TTL_DAYS} days (no orders, payments or balance): USR-0101`);
const many = Array.from({ length: 25 }, (_, i) => `USR-${1000 + i}`);
eq('purge row caps the id list', purgeDetail(many).endsWith('USR-1019 and 5 more'), true);
eq('purge row counts all', purgeDetail(many).startsWith('Sweep removed 25 accounts'), true);
const t = adminLoginThrottleAlert({ userId: 'ADM-001', name: '<b>x</b>', role: 'ADMIN_SUPER', ip: '1.2.3.4', why: throttleWhy('daily'), adminUrl: 'https://x/admin/logs?type=auth' });
eq('throttle alert escapes the name', t.includes('&lt;b&gt;x&lt;/b&gt; (ADM-001)'), true);
eq('throttle alert names the reason', t.includes('30 wrong passwords in 24 hours.'), true);
eq('sign-up burst alert', adminBurstAlert({ kind: 'signup', count: 6, minutes: 10, adminUrl: 'u' }).split('\n')[0], '🚨 <b>6 new accounts in 10 minutes</b>');
eq('failed sign-in burst alert', adminBurstAlert({ kind: 'login_failed', count: 30, minutes: 10, adminUrl: 'u' }).split('\n')[0], '🚨 <b>30 failed sign-ins in 10 minutes</b>');
eq('cap alert says visitors are refused', adminBurstAlert({ kind: 'signup_capped', count: 1, minutes: 10, adminUrl: 'u' }).includes('Real visitors see'), true);

console.log(`abuse guard: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
