import { NextResponse } from 'next/server';
import { clientIp, hitRateLimit } from '@/lib/rate-limit';
import { funnelBySrc, parseRange, summaryRow, sumFunnel } from '@/lib/analytics';
import { checkSummaryAuth, SUMMARY_TOKEN_ENV } from '@/lib/track-summary-auth';

export const dynamic = 'force-dynamic';

// Read-only per-src-tag performance for the Telegram Ads optimizer.
//   GET /api/track/summary?from=YYYY-MM-DD&to=YYYY-MM-DD   (UTC days, `to` inclusive)
//   GET /api/track/summary?range=7d                         (1d / 7d / 30d / 90d / 180d; default 7d)
//   Authorization: Bearer <TRACK_SUMMARY_TOKEN>
// Outside the admin session on purpose (a machine reads it). Counts only, no
// user ids, no PII. Revenue = confirmed order + renewal payments in USD.
const LIMIT = 30; // requests per IP per minute

export async function GET(req: Request) {
  const noStore = { 'Cache-Control': 'no-store' };
  if (hitRateLimit(`track-summary:${clientIp(req)}`, LIMIT, 60_000)) {
    return NextResponse.json({ error: 'Too many requests' }, { status: 429, headers: { ...noStore, 'Retry-After': '60' } });
  }
  const auth = checkSummaryAuth(req.headers.get('authorization'), process.env[SUMMARY_TOKEN_ENV]);
  if (auth === 'unconfigured') return NextResponse.json({ error: 'Summary feed is not configured' }, { status: 503, headers: noStore });
  if (auth !== 'ok') return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: { ...noStore, 'WWW-Authenticate': 'Bearer' } });

  const q = new URL(req.url).searchParams;
  const range = parseRange({ range: q.get('range') ?? undefined, from: q.get('from') ?? undefined, to: q.get('to') ?? undefined });
  const rows = await funnelBySrc(range);
  const total = summaryRow({ src: null, ...sumFunnel(rows) });
  const telegram = summaryRow({ src: 'tg*', ...sumFunnel(rows, 'tg') });
  return NextResponse.json({
    from: range.from.toISOString(),
    to: range.to.toISOString(),
    generatedAt: new Date().toISOString(),
    currency: 'USD',
    notes: 'People = visitor cookies merged per signed-in user; src = first tag seen in range. purchasers = people with a confirmed order/renewal payment; revenueUsd = sum of those payments.',
    total: { ...total, src: undefined },
    telegram,
    bySrc: rows.map(summaryRow),
  }, { headers: noStore });
}
