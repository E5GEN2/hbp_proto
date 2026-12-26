// Proxy health check — the request itself. Server only (node:net, node:tls).
// One HTTPS request through the proxy over SOCKS5 with login and password
// (RFC 1928 / RFC 1929); the answer is the IP address the request left from.
// Written by hand on purpose: the app has no proxy-capable HTTP client and
// the check needs to know WHERE a failure happened, which a generic client
// hides. Nothing here logs a login or a password.
import net from 'node:net';
import { lookup } from 'node:dns/promises';
import tls from 'node:tls';
import { normalizeIpOrCidr } from './ip';
import { PROBE_TIMEOUT_MS, type ProbeFail, type ProbeResult } from './probe-rules';

type Target = { host: string; port: number; tls: boolean; path: string };

// Two independent "what is my IP" services: one being down must not look
// like a dead proxy. Both answer with the address as plain text.
const LIVE_TARGETS: Target[] = [
  { host: 'api.ipify.org', port: 443, tls: true, path: '/' },
  { host: 'checkip.amazonaws.com', port: 443, tls: true, path: '/' },
];

// A local stand may point the check at its own target. Never in production.
export function probeTargets(): Target[] {
  const o = process.env.PROBE_TARGETS;
  if (!o || process.env.NODE_ENV === 'production') return LIVE_TARGETS;
  const list: Target[] = [];
  for (const raw of o.split(',')) {
    try {
      const u = new URL(raw.trim());
      const secure = u.protocol === 'https:';
      list.push({ host: u.hostname, port: u.port ? Number(u.port) : secure ? 443 : 80, tls: secure, path: u.pathname || '/' });
    } catch { /* skip */ }
  }
  return list.length ? list : LIVE_TARGETS;
}

type Stage = 'relay' | 'auth' | 'tunnel' | 'target';
class Stop extends Error {
  /** `stage` = how far the request got. A second target is worth a try only
   *  when the failure can be about the target. */
  constructor(readonly fail: ProbeFail, readonly stage?: Stage) { super(fail); }
}

const PRIVATE = new net.BlockList();
for (const [a, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16]] as const) PRIVATE.addSubnet(a, n, 'ipv4');
for (const [a, n] of [['::', 127], ['fc00::', 7], ['fe80::', 10]] as const) PRIVATE.addSubnet(a, n, 'ipv6');
/** A public IP address (not loopback, private, link-local or shared space).
 *  The portal must not open connections into its own network because a
 *  proxy row says so. */
export function publicAddress(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  const v = mapped ? mapped[1] : ip;
  const kind = net.isIP(v);
  return kind !== 0 && !PRIVATE.check(v, kind === 4 ? 'ipv4' : 'ipv6');
}

/** Reads exact byte counts from a socket; rejects when it ends or errs first. */
function reader(sock: net.Socket) {
  let buf = Buffer.alloc(0);
  let wake: (() => void) | null = null;
  let dead: Error | null = null;
  sock.on('data', d => { buf = Buffer.concat([buf, d]); wake?.(); });
  const end = (e?: Error) => { dead = dead ?? e ?? new Error('closed'); wake?.(); };
  sock.on('error', end); sock.on('close', () => end()); sock.on('end', () => end());
  return {
    async take(n: number): Promise<Buffer> {
      while (buf.length < n) {
        if (dead) throw dead;
        await new Promise<void>(r => { wake = r; });
        wake = null;
      }
      const out = buf.subarray(0, n); buf = buf.subarray(n);
      return out;
    },
    /** Hands the socket on (to TLS, or to the HTTP read): bytes already read stay. */
    rest(): Buffer { const out = buf; buf = Buffer.alloc(0); return out; },
  };
}

function httpAnswer(raw: string): string | null {
  const split = raw.indexOf('\r\n\r\n');
  if (split < 0) return null;
  const head = raw.slice(0, split);
  if (!/^HTTP\/1\.[01] 200\b/.test(head)) return null;
  let body = raw.slice(split + 4);
  // A chunked body: "<hex size>\r\n<data>\r\n0\r\n\r\n".
  if (/^transfer-encoding:\s*chunked/im.test(head)) {
    const m = /^([0-9a-f]+)\r\n/i.exec(body);
    if (!m) return null;
    body = body.slice(m[0].length, m[0].length + parseInt(m[1], 16));
  }
  const ip = normalizeIpOrCidr(body.trim());
  return ip.ok && !ip.value.includes('/') ? ip.value : null;
}

/** One attempt against one target. Throws Stop with the stage that failed. */
async function attempt(p: { ip: string; port: number; username: string; password: string }, t: Target, deadline: number): Promise<string> {
  const user = Buffer.from(p.username, 'utf8'), pass = Buffer.from(p.password, 'utf8'), host = Buffer.from(t.host, 'utf8');
  if (!user.length || user.length > 255 || !pass.length || pass.length > 255 || host.length > 255) throw new Stop('auth');
  let stage: Stage = 'relay';
  let sock: net.Socket | null = null;
  let top: net.Socket | tls.TLSSocket | null = null;
  let timer: NodeJS.Timeout | null = null;
  let settled = false;
  try {
    return await new Promise<string>((resolve, reject) => {
      const left = deadline - Date.now();
      if (left <= 0) return reject(new Stop('timeout'));
      // No TCP connection in time = the proxy server is unreachable.
      timer = setTimeout(() => reject(new Stop(stage === 'relay' ? 'relay' : 'timeout', stage)), left);
      (async () => {
        // A host name is resolved once, here, so the address that is checked
        // is the address that is used.
        let addr = p.ip.trim();
        if (!net.isIP(addr)) addr = (await lookup(addr)).address;
        // The timer may have ended this attempt during the lookup: a socket
        // opened now would have no owner.
        if (settled) throw new Stop('relay');
        if (process.env.NODE_ENV === 'production' && !publicAddress(addr)) throw new Stop('relay');
        const s = net.connect({ host: addr, port: p.port });
        sock = s;
        await new Promise<void>((ok, bad) => { s.once('connect', ok); s.once('error', bad); });
        const rd = reader(s);
        // Greeting: version 5, one method offered — login/password (0x02).
        s.write(Buffer.from([5, 1, 2]));
        const g = await rd.take(2);
        if (g[0] !== 5 || g[1] !== 2) throw new Stop('auth');
        stage = 'auth';
        s.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
        const a = await rd.take(2);
        if (a[1] !== 0) throw new Stop('auth');
        // CONNECT by host name: the name is resolved on the proxy side.
        stage = 'tunnel';
        s.write(Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([t.port >> 8, t.port & 255])]));
        const c = await rd.take(4);
        if (c[0] !== 5 || c[1] !== 0) throw new Stop('tunnel');
        const addrLen = c[3] === 1 ? 4 : c[3] === 4 ? 16 : c[3] === 3 ? (await rd.take(1))[0] : -1;
        if (addrLen < 0) throw new Stop('tunnel');
        await rd.take(addrLen + 2);
        stage = 'target';
        const early = rd.rest();
        s.removeAllListeners('data');
        let stream: net.Socket | tls.TLSSocket = s;
        if (t.tls) {
          const secure = tls.connect({ socket: s, servername: t.host });
          top = secure;
          await new Promise<void>((ok, bad) => { secure.once('secureConnect', ok); secure.once('error', bad); });
          stream = secure;
        } else if (early.length) s.unshift(early);
        let raw = '';
        const done = new Promise<void>((ok, bad) => { stream.on('data', d => { raw += d.toString('latin1'); if (raw.length > 16_384) ok(); }); stream.once('end', ok); stream.once('close', () => ok()); stream.once('error', bad); });
        stream.write(`GET ${t.path} HTTP/1.1\r\nHost: ${t.host}\r\nUser-Agent: curl/8.5.0\r\nAccept: text/plain\r\nConnection: close\r\n\r\n`);
        await done;
        const ip = httpAnswer(raw);
        if (!ip) throw new Stop('target');
        return ip;
      })().then(resolve, e => reject(e instanceof Stop ? (e.stage ? e : new Stop(e.fail, stage)) : new Stop(stage, stage)));
    });
  } finally {
    settled = true;
    if (timer) clearTimeout(timer);
    (top as tls.TLSSocket | null)?.destroy();
    (sock as net.Socket | null)?.destroy();
  }
}

/** One health check of one proxy. Never throws.
 *  A second target is tried only when the failure can be about the target. */
export async function probeProxy(p: { ip: string; port: number; username: string; password: string }, timeoutMs = PROBE_TIMEOUT_MS): Promise<ProbeResult> {
  const started = Date.now();
  const deadline = started + timeoutMs;
  const list = probeTargets();
  let fail: ProbeFail = 'timeout';
  for (const [i, t] of list.entries()) {
    // The first target may use at most 60 % of the time, so a second try is real.
    const until = i < list.length - 1 ? Math.min(deadline, Date.now() + Math.floor(timeoutMs * 0.6)) : deadline;
    // The response time is the time of the attempt that answered.
    const t0 = Date.now();
    try {
      const ip = await attempt(p, t, until);
      return { ok: true, ms: Date.now() - t0, ip };
    } catch (e) {
      const s = e instanceof Stop ? e : new Stop('relay', 'relay');
      fail = s.fail;
      // Another target can help only when the failure may be about the
      // target: the tunnel to it was refused or got no reply (a carrier can
      // drop one host silently), or it gave no good answer. An unreachable
      // server or a refused login fail the same way for any target.
      const targetSide = s.stage === 'target' || s.stage === 'tunnel';
      if (!targetSide || Date.now() >= deadline) break;
    }
  }
  return { ok: false, ms: Date.now() - started, fail };
}
