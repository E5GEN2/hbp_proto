// Health check: the SOCKS5 request against a local fake proxy server, and the
// pure rules. No external host is called.
import net from 'node:net';
import http from 'node:http';
import { probeProxy, publicAddress, probeTargets } from '../src/lib/proxy-probe';
import {
  nextProbeRun, probeColumns, noAnswer, formatProbeAlert, mapPool, probeSummary, probeClientText, asProbeFail,
  PROBE_ALERT_FAILS, PROBE_ALERT_STATUSES, NO_ANSWER_WHERE,
} from '../src/lib/probe-rules';
import {
  answerWait, answerShown, answerCheckDue, resetStepsDone, resetQueueWhere, RESET_DONE, RESET_SETTLE_MS, RESET_ANSWER_LATE_MS,
  RESET_ANSWER_FAST_MS, RESET_ANSWER_SLOW_MS,
} from '../src/lib/upstream/reset-rules';
import { formatResetReminder } from '../src/lib/sweep-guard';

let pass = 0, fail = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) === JSON.stringify(want)) { pass++; console.log(`ok   ${name}`); }
  else { fail++; console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`); }
};

// ── A fake SOCKS5 proxy server: login "user", password "pw" ────────────────
type Mode = 'ok' | 'no-method' | 'tunnel-refused' | 'silent-auth' | 'silent-tunnel' | 'close-after-connect';
let mode: Mode = 'ok';
let silentPort = 0; // a target the proxy server never answers the tunnel request for
const seen: { user: string; pass: string; host: string; port: number }[] = [];
const exitHost = '127.0.0.1';
const relay = net.createServer(c => {
  c.on('error', () => undefined);
  let buf = Buffer.alloc(0); let stage = 0; let user = '', pw = '';
  c.on('data', d => {
    if (stage === 9) return;
    buf = Buffer.concat([buf, d]);
    if (stage === 0 && buf.length >= 3) {
      buf = buf.subarray(2 + buf[1]);
      if (mode === 'no-method') { c.end(Buffer.from([5, 0xff])); return; }
      c.write(Buffer.from([5, 2])); stage = 1;
    }
    if (stage === 1 && buf.length >= 2 && buf.length >= 3 + buf[1] && buf.length >= 3 + buf[1] + buf[2 + buf[1]]) {
      const ul = buf[1]; user = buf.subarray(2, 2 + ul).toString(); const pl = buf[2 + ul]; pw = buf.subarray(3 + ul, 3 + ul + pl).toString();
      buf = buf.subarray(3 + ul + pl);
      if (mode === 'silent-auth') { stage = 9; return; }
      if (user !== 'user' || pw !== 'pw') { c.end(Buffer.from([1, 1])); return; }
      c.write(Buffer.from([1, 0])); stage = 2;
    }
    if (stage === 2 && buf.length >= 5 && buf.length >= 7 + buf[4]) {
      const hl = buf[4]; const host = buf.subarray(5, 5 + hl).toString(); const port = buf.readUInt16BE(5 + hl);
      buf = buf.subarray(7 + hl);
      seen.push({ user, pass: pw, host, port });
      if (mode === 'silent-tunnel' || port === silentPort) { stage = 9; return; }
      if (mode === 'tunnel-refused') { c.end(Buffer.from([5, 4, 0, 1, 0, 0, 0, 0, 0, 0])); return; }
      if (mode === 'close-after-connect') { c.end(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); return; }
      stage = 9;
      const up = net.connect({ host: exitHost, port }, () => { c.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0])); if (buf.length) up.write(buf); c.pipe(up); up.pipe(c); });
      up.on('error', () => c.destroy());
    }
  });
});
// ── A fake "what is my IP" service ──────────────────────────────────────────
let body = '203.0.113.7\n'; let status = 200; let chunked = false; let hang = false;
const target = http.createServer((req, res) => {
  if (hang) return;
  if (chunked) { res.writeHead(status, { 'content-type': 'text/plain' }); res.write(body); res.end(); }
  else { res.writeHead(status, { 'content-type': 'text/plain', 'content-length': Buffer.byteLength(body) }); res.end(body); }
});
const listen = (s: net.Server) => new Promise<number>(r => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));

(async () => {
  const rp = await listen(relay); const tp = await listen(target);
  process.env.PROBE_TARGETS = `http://127.0.0.1:${tp}/`;
  const P = { ip: '127.0.0.1', port: rp, username: 'user', password: 'pw' };
  const kind = (r: Awaited<ReturnType<typeof probeProxy>>) => r.ok ? `ok ${r.ip}` : r.fail;

  eq('answers: the exit IP comes back', kind(await probeProxy(P)), 'ok 203.0.113.7');
  eq('the login and password reach the proxy server; the target goes by NAME (resolved on the proxy side)', seen.at(-1), { user: 'user', pass: 'pw', host: '127.0.0.1', port: tp });
  chunked = true; eq('chunked answer', kind(await probeProxy(P)), 'ok 203.0.113.7'); chunked = false;
  body = '2001:DB8::1'; eq('IPv6 answer is canonical', kind(await probeProxy(P)), 'ok 2001:db8::1');
  body = '<html>blocked</html>'; eq('an answer that is not an IP is NOT a success', kind(await probeProxy(P)), 'target');
  body = '10.0.0.0/8'; eq('a network is not an IP', kind(await probeProxy(P)), 'target');
  body = '203.0.113.7'; status = 503; eq('HTTP 503 is not a success', kind(await probeProxy(P)), 'target'); status = 200;
  eq('wrong password → auth', kind(await probeProxy({ ...P, password: 'old' })), 'auth');
  mode = 'no-method'; eq('server refuses login/password method → auth', kind(await probeProxy(P)), 'auth');
  mode = 'tunnel-refused'; eq('login accepted, tunnel refused (phone offline) → tunnel', kind(await probeProxy(P)), 'tunnel');
  mode = 'close-after-connect'; eq('tunnel opened then dropped → target', kind(await probeProxy(P)), 'target');
  mode = 'silent-tunnel'; let t = Date.now(); let r = await probeProxy(P, 900);
  eq('no reply to the tunnel request → timeout, inside the budget', [kind(r), Date.now() - t < 1500], ['timeout', true]);
  mode = 'silent-auth'; t = Date.now(); r = await probeProxy(P, 600);
  eq('no reply to the login → timeout, inside the budget', [kind(r), Date.now() - t < 1200], ['timeout', true]);
  mode = 'ok'; hang = true; t = Date.now(); r = await probeProxy(P, 700);
  eq('target never answers → timeout, inside the budget', [kind(r), Date.now() - t < 1300], ['timeout', true]); hang = false;
  eq('nothing listens on the proxy port → relay', kind(await probeProxy({ ...P, port: 1 })), 'relay');
  eq('empty password is never sent', kind(await probeProxy({ ...P, password: '' })), 'auth');
  // Two targets: the first is down, the second answers.
  const dead = net.createServer(c => c.destroy()); const dp = await listen(dead);
  process.env.PROBE_TARGETS = `http://127.0.0.1:${dp}/,http://127.0.0.1:${tp}/`;
  eq('first target down, second answers → success', kind(await probeProxy(P)), 'ok 203.0.113.7');
  silentPort = dp; const t2 = Date.now(); const r2 = await probeProxy(P, 1500); silentPort = 0;
  eq('tunnel to the first target gets no reply (one host dropped by the carrier) → the second target is tried and answers; time is of that attempt', [kind(r2), r2.ms < 500, Date.now() - t2 >= 850], ['ok 203.0.113.7', true, true]);
  const n = seen.length; await probeProxy({ ...P, password: 'old' });
  eq('a refused login is not tried against the second target', seen.length - n, 0);
  // Production ignores the override (it would call the real services): only the selection is checked here.
  process.env.PROBE_TARGETS = `http://127.0.0.1:${tp}/`;
  const env = process.env as Record<string, string | undefined>; const prev = env.NODE_ENV; env.NODE_ENV = 'production';
  const before = seen.length; r = await probeProxy(P, 1500); const prodTargets = probeTargets().map(x => `${x.host}:${x.port}:${x.tls}`); env.NODE_ENV = prev;
  eq('production ignores PROBE_TARGETS: only the two real services, over TLS', prodTargets, ['api.ipify.org:443:true', 'checkip.amazonaws.com:443:true']);
  eq('production refuses a proxy row that points into the own network: no connection is opened', [seen.length - before, r.ok ? 'ok' : r.fail], [0, 'relay']);
  relay.close(); target.close(); dead.close();

  // ── Rules ─────────────────────────────────────────────────────────────────
  eq('threshold is 3', PROBE_ALERT_FAILS, 3);
  eq('background failures count up; the 3rd is the one that alerts', [0, 1, 2, 3].map(f => nextProbeRun(f, false, 'background')), [
    { fails: 1, becameDown: false, recovered: false }, { fails: 2, becameDown: false, recovered: false },
    { fails: 3, becameDown: true, recovered: false }, { fails: 4, becameDown: false, recovered: false }]);
  eq('a manual failure does not lengthen the run', nextProbeRun(2, false, 'manual'), { fails: 2, becameDown: false, recovered: false });
  eq('any success ends the run; recovered only past the threshold', [nextProbeRun(2, true, 'background'), nextProbeRun(3, true, 'manual')], [
    { fails: 0, becameDown: false, recovered: false }, { fails: 0, becameDown: false, recovered: true }]);
  eq('noAnswer: 3 failures, in service, not in a reset', [noAnswer({ probeFails: 2, status: 'ASSIGNED' }), noAnswer({ probeFails: 3, status: 'ASSIGNED' }), noAnswer({ probeFails: 3, status: 'AVAILABLE' }), noAnswer({ probeFails: 9, status: 'FAULTY' }), noAnswer({ probeFails: 9, status: 'AVAILABLE', upstreamResetPending: true })], [false, true, true, false, false]);
  eq('the database filter says the same', NO_ANSWER_WHERE, { upstreamResetPending: false, probeFails: { gte: PROBE_ALERT_FAILS }, status: { in: [...PROBE_ALERT_STATUSES] } });
  eq('public address rule', ['54.36.178.74', '2001:4860::1', '127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fd12::1', 'fe80::1', '::ffff:10.0.0.1', '::ffff:8.8.8.8', 'relay.example', ''].map(publicAddress), [true, true, false, false, false, false, false, false, false, false, false, false, true, false, false]);
  const at = new Date('2026-12-26T10:00:00Z');
  eq('columns of a success', probeColumns({ ok: true, ms: 412, ip: '1.2.3.4' }, at, 5, 'background'), { probeAt: at, probeOk: true, probeMs: 412, probeFails: 0, probeIp: '1.2.3.4', probeError: null, probeOkAt: at });
  eq('columns of a failure keep the last IP and the last-answer time', probeColumns({ ok: false, ms: 14000, fail: 'tunnel' }, at, 1, 'background'), { probeAt: at, probeOk: false, probeMs: 14000, probeFails: 2, probeError: 'tunnel' });
  eq('client text has no response time', [/ms/.test(probeSummary({ ok: true, ms: 5, ip: '1.2.3.4' }, false)), /ms/.test(probeSummary({ ok: true, ms: 5, ip: '1.2.3.4' }))], [false, true]);
  eq('client text: wrong credentials are named, the rest is one plain sentence', [/login and password/.test(probeClientText('auth')), probeClientText('tunnel') === probeClientText('relay')], [true, true]);
  eq('unknown stored error', [asProbeFail('tunnel'), asProbeFail('x'), asProbeFail(null)], ['tunnel', null, null]);
  const msg = formatProbeAlert([{ id: 'PXY-1', status: 'ASSIGNED', orderId: 'ORD-9' }, { id: 'PXY-<2>', status: 'AVAILABLE', orderId: null }], ['PXY-3']);
  eq('alert names rented and free proxies, says nothing was changed, escapes HTML', [/2 proxies do not answer/.test(msg), /PXY-1 — rented \(ORD-9\)/.test(msg), /PXY-&lt;2&gt; — free, in the pool/.test(msg), /Nothing was changed/.test(msg), /Answers again: PXY-3/.test(msg), /Admin → Proxies → No answer\./.test(msg), /Health Issues|15 minutes/.test(msg)], [true, true, true, true, true, true, false]);
  eq('alert with recoveries only', formatProbeAlert([], ['PXY-1', 'PXY-2']), '✅ Answer again: PXY-1, PXY-2');
  eq('mapPool keeps order, limits concurrency, survives a throw', await (async () => { let live = 0, max = 0; const out = await mapPool([1, 2, 3, 4, 5], 2, async x => { live++; max = Math.max(max, live); await new Promise(r2 => setTimeout(r2, 5)); live--; if (x === 3) throw new Error('x'); return x * 2; }); return [out, max]; })(), [[2, 4, null, 8, 10], 2]);

  // ── Wait for an answer after the credential reset ───────────────────────
  const cut = new Date('2026-12-26T10:00:00Z'); const c0 = cut.getTime();
  const row = (o: Record<string, unknown> = {}) => ({ upstreamResetPending: true, upstreamResetStep: RESET_DONE, upstreamResetReturn: true, ipRotatedAt: cut, upstreamResetSince: new Date(c0 - 60_000), probeAt: null as Date | null, ...o });
  eq('not waiting while provider steps are open, or when no reset is pending', [answerWait(row({ upstreamResetStep: 2 }), c0 + 1e6), answerWait(row({ upstreamResetPending: false }), c0 + 1e6), resetStepsDone(row())], ['none', 'none', true]);
  eq('settling → waiting → late', [1000, RESET_SETTLE_MS - 1, RESET_SETTLE_MS, RESET_ANSWER_LATE_MS - 1, RESET_ANSWER_LATE_MS].map(d => answerWait(row(), c0 + d)), ['settling', 'settling', 'waiting', 'waiting', 'late']);
  eq('no test before the settle time (a session opened before the IP change can still answer)', answerCheckDue(row(), c0 + RESET_SETTLE_MS - 1), false);
  eq('first test right after the settle time', answerCheckDue(row(), c0 + RESET_SETTLE_MS), true);
  eq('a test from before the wait does not count', answerCheckDue(row({ probeAt: new Date(c0 + 10_000) }), c0 + RESET_SETTLE_MS + 1000), true);
  eq('fast pace: every ~30 s', [RESET_ANSWER_FAST_MS - 1, RESET_ANSWER_FAST_MS].map(d => answerCheckDue(row({ probeAt: new Date(c0 + 60_000) }), c0 + 60_000 + d)), [false, true]);
  eq('slow pace after 15 minutes: once per sweep', [RESET_ANSWER_FAST_MS, RESET_ANSWER_SLOW_MS].map(d => answerCheckDue(row({ probeAt: new Date(c0 + RESET_ANSWER_LATE_MS) }), c0 + RESET_ANSWER_LATE_MS + d)), [false, true]);
  eq('no IP-change time stored → the wait counts from the release', answerWait(row({ ipRotatedAt: null }), c0), 'waiting');
  eq('rows that only wait for an answer are not provider work', (resetQueueWhere(c0) as { upstreamResetStep: unknown }).upstreamResetStep, { lt: RESET_DONE });
  const rem = formatResetReminder([], [], ['PXY-7']);
  eq('15 minutes in but no test of this wait was sent (restart): shown as waiting, not as "does not answer"', [answerShown(row(), c0 + RESET_ANSWER_LATE_MS), answerShown(row({ probeAt: new Date(c0 + 10_000) }), c0 + RESET_ANSWER_LATE_MS), answerShown(row({ probeAt: new Date(c0 + 60_000) }), c0 + RESET_ANSWER_LATE_MS), answerShown(row(), c0 + 1000)], ['waiting', 'waiting', 'late', 'settling']);
  eq('reminder for a proxy that does not answer: own headline, own line', [/out of sale after the credential reset/.test(rem), /does not answer a test request for 15 minutes/.test(rem), /needs a person/.test(rem)], [true, true, false]);
  eq('reminder with both kinds keeps the first headline', /needs a person/.test(formatResetReminder(['PXY-1'], [], ['PXY-7'])), true);

  console.log(`proxy-probe: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
