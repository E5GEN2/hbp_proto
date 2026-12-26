// "Data 30D" and "Uptime 30D": the pure rules. No database, no network.
import {
  utcDay, statsSince, trafficDue, trafficWindow, parseTrafficRows, formatBytes, uptimePct, uptimeCell, dataCell, NO_STATS,
  STATS_DAYS, TRAFFIC_REFRESH_MS, TRAFFIC_RETRY_MS, TRAFFIC_STALE_MS, type Stats30,
} from '../src/lib/proxy-stats-rules';

let pass = 0, fail = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const j = (v: unknown) => JSON.stringify(v, (_k, x) => typeof x === 'bigint' ? `${x}n` : x);
  if (j(got) === j(want)) { pass++; console.log(`ok   ${name}`); }
  else { fail++; console.log(`FAIL ${name}\n     got  ${j(got)}\n     want ${j(want)}`); }
};
const D = (s: string) => new Date(s);
const now = D('2026-12-26T06:30:00Z');

// ── days and windows ───────────────────────────────────────────────────────
eq('utcDay cuts to midnight UTC', utcDay(D('2026-12-26T23:59:59.999Z')).toISOString(), '2026-12-26T00:00:00.000Z');
eq('the window is 30 days, today included', statsSince(now).toISOString(), '2026-11-27T00:00:00.000Z');
eq('STATS_DAYS', STATS_DAYS, 30);
eq('backfill starts at a midnight 30 days back', trafficWindow('backfill', now).from.toISOString(), '2026-11-26T00:00:00.000Z');
eq('backfill covers the first day of the shown window', trafficWindow('backfill', now).from.getTime() <= statsSince(now).getTime(), true);
eq('refresh starts at a midnight 2 days back', trafficWindow('refresh', now).from.toISOString(), '2026-12-24T00:00:00.000Z');
eq('a window ends now', trafficWindow('refresh', now).to.toISOString(), now.toISOString());

// ── when a proxy is read ───────────────────────────────────────────────────
const t = now.getTime(); const ago = (ms: number) => new Date(t - ms);
eq('never read → backfill', trafficDue({ trafficSyncedAt: null, trafficBackfilledAt: null, trafficTriedAt: null }, t), 'backfill');
eq('backfill failed a minute ago → wait', trafficDue({ trafficSyncedAt: null, trafficBackfilledAt: null, trafficTriedAt: ago(60_000) }, t), null);
eq('backfill failed long ago → backfill again', trafficDue({ trafficSyncedAt: null, trafficBackfilledAt: null, trafficTriedAt: ago(TRAFFIC_RETRY_MS) }, t), 'backfill');
eq('read 10 minutes ago → nothing', trafficDue({ trafficSyncedAt: ago(600_000), trafficBackfilledAt: ago(600_000), trafficTriedAt: ago(600_000) }, t), null);
eq('read an hour ago → refresh', trafficDue({ trafficSyncedAt: ago(TRAFFIC_REFRESH_MS), trafficBackfilledAt: ago(9e7), trafficTriedAt: ago(TRAFFIC_REFRESH_MS) }, t), 'refresh');
eq('refresh failed a minute ago → wait', trafficDue({ trafficSyncedAt: ago(2 * TRAFFIC_REFRESH_MS), trafficBackfilledAt: ago(9e7), trafficTriedAt: ago(60_000) }, t), null);
eq('refresh failed 15 minutes ago → refresh', trafficDue({ trafficSyncedAt: ago(2 * TRAFFIC_REFRESH_MS), trafficBackfilledAt: ago(9e7), trafficTriedAt: ago(TRAFFIC_RETRY_MS) }, t), 'refresh');
eq('last good read 3 days ago → the whole window again', trafficDue({ trafficSyncedAt: D('2026-12-23T23:00:00Z'), trafficBackfilledAt: D('2026-12-01T00:00:00Z'), trafficTriedAt: D('2026-12-23T23:00:00Z') }, t), 'backfill');
eq('last good read 2 days ago (inside a short read) → refresh', trafficDue({ trafficSyncedAt: D('2026-12-24T00:10:00Z'), trafficBackfilledAt: D('2026-12-01T00:00:00Z'), trafficTriedAt: D('2026-12-24T00:10:00Z') }, t), 'refresh');
eq('a short read that worked before the first full one → still backfill', trafficDue({ trafficSyncedAt: ago(60_000), trafficBackfilledAt: null, trafficTriedAt: ago(60_000) }, t), 'backfill');

// ── the provider's rows ────────────────────────────────────────────────────
const from = D('2026-12-24T00:00:00Z');
const live = [ // the shape measured on 2026-12-26
  { averageLatencyMs: 0, bytesIn: 3116928382, bytesOut: 27739171726, connectionId: 'all', connections: 339719, deviceId: 'd', fromTimestamp: '2026-12-25T00:00:09Z', toTimestamp: '2026-12-25T23:59:54Z' },
  { averageLatencyMs: 0, bytesIn: 487113254, bytesOut: 6313685396, connectionId: 'all', connections: 69708, deviceId: 'd', fromTimestamp: '2026-12-26T00:00:51Z', toTimestamp: '2026-12-26T06:11:58Z' },
];
eq('live rows → one entry per day, sorted', parseTrafficRows(live, from, now), [
  { day: D('2026-12-25T00:00:00Z'), bytesIn: 3116928382n, bytesOut: 27739171726n },
  { day: D('2026-12-26T00:00:00Z'), bytesIn: 487113254n, bytesOut: 6313685396n },
]);
eq('documented shape (bucket) is read too', parseTrafficRows([{ bytesIn: 5, bytesOut: 7, bucket: '2026-12-25T13:00:00Z' }], from, now), [{ day: D('2026-12-25T00:00:00Z'), bytesIn: 5n, bytesOut: 7n }]);
eq('rows of one day are added', parseTrafficRows([{ bytesIn: 1, bytesOut: 2, bucket: '2026-12-25T01:00:00Z' }, { bytesIn: 10, bytesOut: 20, bucket: '2026-12-25T02:00:00Z' }], from, now), [{ day: D('2026-12-25T00:00:00Z'), bytesIn: 11n, bytesOut: 22n }]);
eq('numbers as digit strings are read', parseTrafficRows([{ bytesIn: '9007199254740993', bytesOut: '1', fromTimestamp: '2026-12-25T00:00:00Z' }], from, now), [{ day: D('2026-12-25T00:00:00Z'), bytesIn: 9007199254740993n, bytesOut: 1n }]);
eq('a day outside the window is dropped', parseTrafficRows([{ bytesIn: 1, bytesOut: 1, fromTimestamp: '2026-12-23T23:59:59Z' }, { bytesIn: 1, bytesOut: 1, fromTimestamp: '2026-12-27T00:00:00Z' }], from, now), []);
eq('a row over a midnight is dropped', parseTrafficRows([{ bytesIn: 1, bytesOut: 1, fromTimestamp: '2026-12-24T12:00:00Z', toTimestamp: '2026-12-25T12:00:00Z' }], from, now), []);
eq('bad rows are dropped', parseTrafficRows([null, 'x', { bytesIn: -1, bytesOut: 1, fromTimestamp: '2026-12-25T00:00:00Z' }, { bytesIn: 1, fromTimestamp: '2026-12-25T00:00:00Z' }, { bytesIn: 1, bytesOut: 1 }, { bytesIn: 1, bytesOut: 1, fromTimestamp: 'soon' }, { bytesIn: NaN, bytesOut: 1, fromTimestamp: '2026-12-25T00:00:00Z' }, { bytesIn: '1e9', bytesOut: 1, fromTimestamp: '2026-12-25T00:00:00Z' }], from, now), []);
eq('no rows → empty list (a quiet phone)', parseTrafficRows([], from, now), []);
eq('not a list → null', [parseTrafficRows(undefined, from, now), parseTrafficRows({ rows: [] }, from, now), parseTrafficRows('x', from, now)], [null, null, null]);

// ── what the admin sees ────────────────────────────────────────────────────
eq('formatBytes', [0n, 499_999n, 512_000_000n, 949_000_000n, 999_400_000n, 999_600_000n, 1_000_000_000n, 99_940_000_000n, 99_960_000_000n, 181_676_156_896n, 999_400_000_000n, 999_600_000_000n, 1_432_000_000_000n].map(formatBytes), ['0 MB', '0 MB', '512 MB', '949 MB', '999 MB', '1.0 GB', '1.0 GB', '99.9 GB', '100 GB', '182 GB', '999 GB', '1.00 TB', '1.43 TB']);
eq('uptimePct', [uptimePct(0, 0), uptimePct(288, 288), uptimePct(8635, 8640), uptimePct(0, 10), uptimePct(1, 3), uptimePct(11, 10), uptimePct(-1, 10)], [null, 100, 99.9, 0, 33.3, 100, 0]);
eq('one failed check in 100 000 is never shown as 100%', uptimePct(99_999, 100_000), 99.9);
const s = (x: Partial<Stats30>): Stats30 => ({ ...NO_STATS, ...x });
eq('uptime: no checks', uptimeCell(s({}), now), { text: '—', tip: 'No background health check in the last 30 days', tone: 'none' });
eq('uptime: first day', uptimeCell(s({ checks: 44, ok: 44, uptimeSince: D('2026-12-26T00:00:00Z') }), now), { text: '100%', tip: '44 of 44 health checks answered · measured since Dec 26 (1 day)', tone: 'ok' });
eq('uptime: full window has no "since"', uptimeCell(s({ checks: 8640, ok: 8500, uptimeSince: D('2026-11-27T00:00:00Z') }), now), { text: '98.3%', tip: '8500 of 8640 health checks answered', tone: 'warn' });
eq('uptime: one check', uptimeCell(s({ checks: 1, ok: 0, uptimeSince: D('2026-12-26T00:00:00Z') }), now).tip, '0 of 1 health check answered · measured since Dec 26 (1 day)');
eq('uptime: bad', uptimeCell(s({ checks: 100, ok: 94, uptimeSince: D('2026-12-20T00:00:00Z') }), now), { text: '94%', tip: '94 of 100 health checks answered · measured since Dec 20 (7 days)', tone: 'bad' });
eq('uptime tones at the limits', [uptimeCell(s({ checks: 100, ok: 99 }), now).tone, uptimeCell(s({ checks: 1000, ok: 989 }), now).tone, uptimeCell(s({ checks: 100, ok: 95 }), now).tone, uptimeCell(s({ checks: 1000, ok: 949 }), now).tone], ['ok', 'warn', 'warn', 'bad']);
eq('data: never read', dataCell(s({}), now), { text: '—', tip: 'No traffic data from the provider yet', tone: 'none' });
eq('data: never read, with the reason', dataCell(s({ trafficError: 'no such connection at Xgodo' }), now), { text: '—', tip: 'No data: no such connection at Xgodo', tone: 'none' });
eq('data: last read before the window → a dash, not an old sum', dataCell(s({ bytesIn: 0n, bytesOut: 0n, trafficSyncedAt: D('2026-11-20T10:00:00Z'), trafficError: 'no such connection at Xgodo' }), now), { text: '—', tip: 'No data in the last 30 days · last read Nov 20, 10:00 UTC: no such connection at Xgodo', tone: 'warn' });
eq('data: fresh', dataCell(s({ bytesIn: 9_174_930_025n, bytesOut: 172_501_226_871n, trafficSyncedAt: D('2026-12-26T06:05:00Z') }), now), { text: '182 GB', tip: 'In 9.2 GB · out 173 GB · read Dec 26, 06:05 UTC', tone: 'none' });
eq('data: read once, no traffic → 0, not a dash', dataCell(s({ bytesIn: 0n, bytesOut: 0n, trafficSyncedAt: D('2026-12-26T06:05:00Z') }), now).text, '0 MB');
eq('data: old', dataCell(s({ bytesIn: 1n, bytesOut: 1n, trafficSyncedAt: new Date(t - TRAFFIC_STALE_MS - 1), trafficError: 'Xgodo /devices/proxy-bandwidth: HTTP 502' }), now), { text: '0 MB', tip: 'In 0 MB · out 0 MB · read Dec 26, 00:29 UTC · NOT updated since then: Xgodo /devices/proxy-bandwidth: HTTP 502', tone: 'warn' });
eq('data: a failed read inside the fresh time is not shown as old', dataCell(s({ bytesIn: 1n, bytesOut: 1n, trafficSyncedAt: ago(60 * 60_000), trafficError: 'x' }), now).tone, 'none');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
