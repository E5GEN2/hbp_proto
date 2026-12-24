// Standalone assertion test for the sign-in / sign-up abuse rules (no test
// runner in the repo). Run: pnpm exec tsx scripts/test-abuse-guard.ts
import {
  BurstMeter, LOGIN_ACCT_DAY_MAX, LOGIN_ACCT_MAX, RESET_DETAIL_PREFIX, UNVERIFIED_ACCOUNT_TTL_DAYS,
  CHANGE_DETAIL_PREFIX, GHOST_BUCKETS, changeDetail, isUndeliverableEmail, knownIpPrefix, loginAccountKey, loginGhostKey,
  loginIpKey, normalizeIp, purgeDetail, resetDetail,
  throttleMessage, throttleWhy, throttledDetail,
} from '../src/lib/abuse-guard';
import { loginDetail, maskEmail } from '../src/lib/auth-audit';
import { adminBurstAlert, adminLoginThrottleAlert } from '../src/lib/telegram';
import { hitRateLimit, countHits, forgiveHits, recordHit } from '../src/lib/rate-limit';
import { reserveLoginAttempt, recordLoginFailure, releaseLoginAttempt, forgiveLoginFailures } from '../src/lib/login-throttle';
import { LOGIN_IP_MAX, ipUnit, loginPairKey } from '../src/lib/abuse-guard';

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
eq('ipv6: :: in the host half → still the /64', knownIpPrefix('2a01:cb00:1:2::5'), '2a01:cb00:1:2:');
eq('ipv6: four groups then :: → the /64', knownIpPrefix('2a01:cb00:1:2::'), '2a01:cb00:1:2:');
eq('ipv6: loopback → exact', knownIpPrefix('::1'), '::1 ');
eq('ipv4-mapped ipv6 → the ipv4 address', knownIpPrefix('::ffff:73.12.4.9'), '73.12.4.9 ');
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

// ── resetDetail: the REAL row must be found by the REAL pattern ──────────
// (review A-1: the first version wrote the address with nothing after it, so
// the IPv4 pattern, which ends with a space, never matched.)
const known = (rowIp: string, askIp: string) => {
  const prefix = knownIpPrefix(askIp);
  return prefix !== null && resetDetail(rowIp).startsWith(`${RESET_DETAIL_PREFIX} from ${prefix}`);
};
eq('reset row with an address', resetDetail('73.12.4.9'), 'Password reset via email link from 73.12.4.9 · this address may sign in');
eq('reset row without an address keeps the old text', resetDetail('unknown'), RESET_DETAIL_PREFIX);
eq('reset from an IPv4 address makes that address known', known('73.12.4.9', '73.12.4.9'), true);
eq('…and not a longer one', known('73.12.4.9', '73.12.4.90'), false);
eq('…and not a shorter one', known('73.12.4.90', '73.12.4.9'), false);
eq('reset from a full IPv6 address makes its /64 known', known('2a01:cb00:1:2:aaaa:bbbb:cccc:dddd', '2a01:cb00:1:2:1:2:3:4'), true);
eq('reset from a compressed IPv6 address makes its /64 known', known('2a01:cb00:1:2::5', '2a01:cb00:1:2::6'), true);
eq('…and not the next /64', known('2a01:cb00:1:2::5', '2a01:cb00:1:20::5'), false);
eq('a :: inside the prefix matches only the same address', [known('2a01:cb00::5', '2a01:cb00::5'), known('2a01:cb00::5', '2a01:cb00::6')], [true, false]);
eq('change row with an address', changeDetail('73.12.4.9'), 'Client changed password from 73.12.4.9 · this address may sign in');
eq('change row without an address keeps the old text', changeDetail('unknown'), CHANGE_DETAIL_PREFIX);
eq('change row is found by the known-address pattern', changeDetail('73.12.4.9').startsWith(`${CHANGE_DETAIL_PREFIX} from ${knownIpPrefix('73.12.4.9')}`), true);
eq('upper-case address from the edge still matches', known('2A01:CB00:1:2:AAAA:BBBB:CCCC:DDDD', '2a01:cb00:1:2:aaaa:bbbb:cccc:dddd'), true);
eq('an unreadable address is never known', known('unknown', 'unknown'), false);
eq('normalizeIp', normalizeIp('  2A01:CB00::1 '), '2a01:cb00::1');
eq('normalizeIp: missing', normalizeIp(undefined), '');
eq('normalizeIp: ipv4-mapped', normalizeIp('::FFFF:73.12.4.9'), '73.12.4.9');

// ── bucket keys ───────────────────────────────────────────────────────────
eq('ip key: IPv4 is the address', loginIpKey('73.12.4.9'), 'login:ip:73.12.4.9');
eq('ip key: IPv6 hosts of one /64 share a bucket', loginIpKey('2a01:cb00:1:2:aaaa:bbbb:cccc:dddd'), loginIpKey('2A01:CB00:1:2:1:2:3:4'));
eq('ip key: compressed hosts of one /64 share it too', [loginIpKey('2a01:cb00:1:2::1'), loginIpKey('2a01:cb00:1:2::ffff:2')], ['login:ip:2a01:cb00:1:2', 'login:ip:2a01:cb00:1:2']);
eq('ip key: another /64 is another bucket', loginIpKey('2a01:cb00:1:3:aaaa:bbbb:cccc:dddd') === loginIpKey('2a01:cb00:1:2:1:2:3:4'), false);
eq('ip key: unreadable address', loginIpKey(''), 'login:ip:unknown');
eq('account key is the user id', loginAccountKey('USR-0042'), 'login:acct:USR-0042');
eq('ghost key ignores case and space', loginGhostKey(' Nobody@Gmail.com '), loginGhostKey('nobody@gmail.com'));
eq('ghost key never collides with an account key', loginGhostKey('USR-0042').startsWith('login:ghost:'), true);
{
  const keys = new Set(Array.from({ length: 50_000 }, (_, i) => loginGhostKey(`${'x'.repeat(i % 200)}${i}@flood.io`)));
  eq('50,000 different emails use a bounded set of keys', keys.size <= GHOST_BUCKETS, true);
  eq('…spread over most of it', keys.size > GHOST_BUCKETS * 0.9, true);
}

// ── throttle texts ────────────────────────────────────────────────────────
eq('burst reason', throttleWhy('burst'), `More than ${LOGIN_ACCT_MAX} attempts in 15 minutes`);
eq('daily reason', throttleWhy('daily'), `${LOGIN_ACCT_DAY_MAX} wrong passwords in 24 hours`);
eq('log row', throttledDetail({ ip: '1.2.3.4', tier: 'burst', ua: 'curl/7.88.1' }),
  'Sign-in refused from 1.2.3.4 · more than 10 attempts in 15 minutes · new addresses are held, known ones still sign in · curl/7.88.1');
eq('burst hold: wait or reset', throttleMessage('burst').includes('Wait 15 minutes, or reset your password'), true);
eq('both holds say where the reset must be finished', [throttleMessage('burst'), throttleMessage('daily')].every(m => m.includes('same device and network')), true);
eq('daily hold: no promise that waiting 15 minutes helps', throttleMessage('daily').includes('15 minutes'), false);
eq('daily hold: the way out is the reset', throttleMessage('daily').includes('Reset your password'), true);

// ── the in-memory account tier: the 11th attempt is refused, whatever the IP ─
const key = `login:acct:test-${process.pid}`;
const waits = Array.from({ length: LOGIN_ACCT_MAX + 2 }, () => hitRateLimit(key, LOGIN_ACCT_MAX, 15 * 60_000));
eq('first 10 attempts pass', waits.slice(0, LOGIN_ACCT_MAX).every(w => w === 0), true);
eq('attempts 11 and 12 are refused', waits.slice(LOGIN_ACCT_MAX).every(w => w > 0), true);

// ── per-IP tier: a success forgives only its own account's failures (ACC-03) ─
{
  const k = `t:forgive-${process.pid}`;
  for (let i = 0; i < 5; i++) recordHit(k, 60_000);
  eq('countHits reads without recording', [countHits(k, 60_000), countHits(k, 60_000)], [5, 5]);
  forgiveHits(k, 2);
  eq('forgiveHits removes that many', countHits(k, 60_000), 3);
  forgiveHits(k, 0);
  eq('forgiveHits(0) removes nothing', countHits(k, 60_000), 3);
  forgiveHits(k, 99);
  eq('forgiveHits past the end empties the bucket', countHits(k, 60_000), 0);
  forgiveHits('t:never-seen', 3);
  eq('forgiveHits on a missing bucket is a no-op', countHits('t:never-seen', 60_000), 0);
}
eq('pair key: IPv4', loginPairKey('73.12.4.9', 'USR-0001'), 'login:pair:73.12.4.9|USR-0001');
eq('pair key: one /64 is one unit', loginPairKey('2a01:cb00:1:2::1', 'USR-0001'), loginPairKey('2A01:CB00:1:2:9:8:7:6', 'USR-0001'));
// ipUnit: every spelling of one /64 is one unit (review C-3)
eq('unit: ipv4', ipUnit('73.12.4.9'), '73.12.4.9');
eq('unit: full ipv6', ipUnit('2A01:CB00:0001:0002:aaaa:bbbb:cccc:dddd'), '2a01:cb00:1:2');
eq('unit: :: in the host half', ipUnit('2a01:cb00:1:2::5'), '2a01:cb00:1:2');
eq('unit: zero group inside the /64, compressed', ipUnit('2001:db8:5::1'), '2001:db8:5:0');
eq('unit: the same /64 written out', ipUnit('2001:db8:5:0:a:b:c:d'), '2001:db8:5:0');
eq('unit: hosts ::1 and ::2 of one /64 share a bucket', loginIpKey('2001:db8:5::1'), loginIpKey('2001:db8:5::2'));
eq('unit: trailing ::', ipUnit('2001:db8:5:6::'), '2001:db8:5:6');
eq('unit: loopback', ipUnit('::1'), '0:0:0:0');
eq('unit: ipv4-mapped', ipUnit('::ffff:73.12.4.9'), '73.12.4.9');
eq('unit: malformed stays as typed', [ipUnit('1:2:3'), ipUnit('a::b::c'), ipUnit('12345::1'), ipUnit('unknown'), ipUnit('')], ['1:2:3', 'a::b::c', '12345::1', 'unknown', '']);
const held = (ip: string) => !reserveLoginAttempt(ip);
{
  // The bypass from the audit: guess at victims, sign in to my own account, repeat.
  const atk = '198.51.100.77';
  let refusedAt = 0;
  for (let i = 1; i <= 60 && !refusedAt; i++) {
    if (held(atk)) { refusedAt = i; break; }
    if (i % 10 === 0) { releaseLoginAttempt(atk); forgiveLoginFailures(atk, 'USR-attacker'); }   // own-account sign-in
    else recordLoginFailure(atk, `USR-victim-${i % 7}`);
  }
  // 20 failures need 22 attempts: two of the first 22 were the attacker's own sign-ins.
  eq('guess-then-sign-in-to-own-account is held once LOGIN_IP_MAX guesses failed', refusedAt, LOGIN_IP_MAX + 3);
}
{
  // An honest person: mistypes their own password, then gets it right.
  const me = '198.51.100.78';
  for (let i = 0; i < 6; i++) { held(me); recordLoginFailure(me, 'USR-me'); }
  held(me); recordLoginFailure(me, 'USR-colleague');   // somebody else on the same address
  held(me); releaseLoginAttempt(me); forgiveLoginFailures(me, 'USR-me');
  let room = 0;
  while (!held(me) && room < 100) { recordLoginFailure(me, 'USR-x'); room++; }
  eq('own mistypes are forgiven by own success; the colleague\'s failure stays', room, LOGIN_IP_MAX - 1);
}
{
  // A parallel burst: 300 requests all reserve before any password is checked.
  const burstIp = '198.51.100.80';
  const let_through = Array.from({ length: 300 }, () => reserveLoginAttempt(burstIp)).filter(Boolean).length;
  eq('a parallel burst gets exactly LOGIN_IP_MAX guesses checked', let_through, LOGIN_IP_MAX);
}
{
  // A blocked account with the right password does not use up the address.
  const b = '198.51.100.81';
  for (let i = 0; i < 50; i++) { if (reserveLoginAttempt(b)) releaseLoginAttempt(b); }
  eq('released attempts leave the budget whole', reserveLoginAttempt(b), true);
}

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
eq('purge row', purgeDetail({ maskedEmail: maskEmail('rl1@gmail.com'), createdAt: new Date('2026-12-13T18:57:24Z') }),
  `Removed by sweep — email r***@gmail.com was not confirmed within ${UNVERIFIED_ACCOUNT_TTL_DAYS} days of sign-up on 2026-12-13 (no orders, payments, balance or admin changes)`);
const t = adminLoginThrottleAlert({ userId: 'ADM-001', name: '<b>x</b>', role: 'ADMIN_SUPER', ip: '1.2.3.4', why: throttleWhy('daily'), adminUrl: 'https://x/admin/logs?type=auth' });
eq('throttle alert escapes the name', t.includes('&lt;b&gt;x&lt;/b&gt; (ADM-001)'), true);
eq('throttle alert names the reason', t.includes('30 wrong passwords in 24 hours.'), true);
eq('sign-up burst alert', adminBurstAlert({ kind: 'signup', count: 6, window: '10 minutes', adminUrl: 'u' }).split('\n')[0], '🚨 <b>6 new accounts in 10 minutes</b>');
eq('failed sign-in burst alert', adminBurstAlert({ kind: 'login_failed', count: 30, window: '10 minutes', adminUrl: 'u' }).split('\n')[0], '🚨 <b>30 failed sign-ins in 10 minutes</b>');
eq('cap alert says visitors are refused', adminBurstAlert({ kind: 'signup_capped', count: 1, window: '10 minutes', adminUrl: 'u' }).includes('Real visitors see'), true);
eq('slow sign-up alert', adminBurstAlert({ kind: 'signup', count: 12, window: '24 hours', adminUrl: 'u' }).split('\n')[0], '🚨 <b>12 new accounts in 24 hours</b>');
eq('digest alert', adminBurstAlert({ kind: 'accounts_throttled', count: 5, window: '1 hour', adminUrl: 'u' }).split('\n')[0], '🚨 <b>Password guessing on more than 5 accounts in 1 hour</b>');
{
  // Slow meter: 5 per 10 minutes never trips the fast one, the 12th of the day trips the slow one.
  const fast = new BurstMeter(6, 600_000), slow = new BurstMeter(12, 24 * 3_600_000, 6 * 3_600_000);
  let fastFired = 0, slowAt = 0;
  for (let w = 0; w < 4; w++) for (let i = 0; i < 5; i++) {
    const at = T0 + w * 600_000 + i * 1000;
    if (fast.hit(at)) fastFired++;
    if (slow.hit(at) && !slowAt) slowAt = w * 5 + i + 1;
  }
  eq('paced source stays under the fast meter', fastFired, 0);
  eq('…and is caught by the slow meter on the 12th account', slowAt, 12);
}

console.log(`abuse guard: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
