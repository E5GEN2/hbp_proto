// Bearer check for GET /api/track/summary (the ads optimizer's read-only feed).
// The secret lives in the TRACK_SUMMARY_TOKEN env var on the Railway service;
// it is compared in constant time and never logged or echoed.
import { createHash, timingSafeEqual } from 'crypto';

export const SUMMARY_TOKEN_ENV = 'TRACK_SUMMARY_TOKEN';
export const SUMMARY_TOKEN_MIN_LEN = 32;

const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest();

/** 'unconfigured' when the env secret is missing or too short; otherwise whether the header matches. */
export function checkSummaryAuth(header: string | null, secret: string | undefined): 'ok' | 'denied' | 'unconfigured' {
  if (!secret || secret.length < SUMMARY_TOKEN_MIN_LEN) return 'unconfigured';
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
  if (!m) return 'denied';
  return timingSafeEqual(digest(m[1]), digest(secret)) ? 'ok' : 'denied';
}
