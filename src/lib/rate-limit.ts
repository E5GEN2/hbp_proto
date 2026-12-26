// Minimal in-memory sliding-window rate limiter. The app runs as a single
// long-lived server instance, so process memory is a sufficient store;
// counters reset on redeploy, which is fine for abuse throttling.
const buckets = new Map<string, number[]>();
const MAX_KEYS = 10_000;
const STALE_MS = 6 * 60 * 60 * 1000 + 5 * 60 * 1000; // just above the largest window in use (6 h)
// The sign-in failure buckets (per IP, and per IP + target) use a 15-minute
// window and are the keys a flood creates fastest — two per failed attempt.
// They are dropped as soon as their window has passed.
const LOGIN_STALE_MS = 16 * 60 * 1000;
const isLoginFailureKey = (key: string) => key.startsWith('login:ip:') || key.startsWith('login:pair:');
const SWEEP_EVERY_MS = 60 * 1000;
let lastSweepAt = 0;

function sweep(now: number) {
  if (buckets.size <= MAX_KEYS || now - lastSweepAt < SWEEP_EVERY_MS) return;
  lastSweepAt = now;
  for (const [key, hits] of buckets) {
    if ((hits[hits.length - 1] ?? 0) < now - (isLoginFailureKey(key) ? LOGIN_STALE_MS : STALE_MS)) buckets.delete(key);
  }
}

/** Records a hit; returns 0 when allowed, otherwise seconds until the window frees up. */
export function hitRateLimit(key: string, limit: number, windowMs: number): number {
  const now = Date.now();
  sweep(now);
  const hits = (buckets.get(key) ?? []).filter(t => t > now - windowMs);
  if (hits.length >= limit) {
    buckets.set(key, hits);
    return Math.max(1, Math.ceil((hits[0] + windowMs - now) / 1000));
  }
  hits.push(now);
  buckets.set(key, hits);
  return 0;
}

/**
 * Check a bucket WITHOUT recording a hit — seconds until it frees up, or 0 if
 * still under the cap. Pairs with recordHit()/clearRateLimit() for flows that
 * only want to count failures (e.g. login: a correct password must never
 * consume the budget, and once over the cap even a correct password is
 * rejected for the window so a lucky guess can't slip through).
 */
export function peekRateLimit(key: string, limit: number, windowMs: number): number {
  const now = Date.now();
  sweep(now);
  const hits = (buckets.get(key) ?? []).filter(t => t > now - windowMs);
  if (hits.length) buckets.set(key, hits); else buckets.delete(key);
  return hits.length >= limit ? Math.max(1, Math.ceil((hits[0] + windowMs - now) / 1000)) : 0;
}

/** Record one hit (e.g. a failed attempt). */
export function recordHit(key: string, windowMs: number): void {
  const now = Date.now();
  sweep(now);
  const hits = (buckets.get(key) ?? []).filter(t => t > now - windowMs);
  hits.push(now);
  buckets.set(key, hits);
}

/** Hits still inside the window, without recording one. */
export function countHits(key: string, windowMs: number): number {
  const now = Date.now();
  return (buckets.get(key) ?? []).filter(t => t > now - windowMs).length;
}

/** Remove the `n` newest hits of a bucket (the rest keep their age). */
export function forgiveHits(key: string, n: number): void {
  if (n <= 0) return;
  const hits = buckets.get(key);
  if (!hits) return;
  const left = hits.slice(0, Math.max(0, hits.length - n));
  if (left.length) buckets.set(key, left); else buckets.delete(key);
}

/** Drop a bucket entirely. */
export function clearRateLimit(key: string): void {
  buckets.delete(key);
}

/**
 * Best-effort client IP. Railway's current staff guidance says the edge
 * strips client-supplied x-forwarded-for and writes the real connecting IP
 * as the FIRST entry — but staff statements have contradicted each other
 * over the years, so treat the contract as unverified: AUTH.REGISTER log
 * rows record the raw headers so it can be checked against real traffic
 * after deploy. First-hop worst case is limiter bypass (the pre-limiter
 * status quo); last-hop worst case would collapse all clients into one
 * bucket and lock registration globally — hence first-hop.
 */
export function clientIp(req: Request): string {
  const first = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return first || req.headers.get('x-real-ip')?.trim() || 'unknown';
}
