// Client password / rotation-link change: the pure rules.
import { CRED_DAILY_MAX, CRED_WINDOW_MS, CRED_BUSY_MS, CRED_COPY, CRED_DONE, CRED_FAILED, credLeft, credBusy, credNextAt, credWaitText } from '../src/lib/credential-rules';

let pass = 0, fail = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++; else fail++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`}`);
};
const now = Date.UTC(2026, 11, 26, 12, 0, 0);
const ago = (min: number) => new Date(now - min * 60_000);

eq('limit is 3 per 24 hours (owner decision)', [CRED_DAILY_MAX, CRED_WINDOW_MS], [3, 86_400_000]);
eq('left: 0..3 used, and never below zero', [credLeft(0), credLeft(1), credLeft(3), credLeft(7), credLeft(-2)], [3, 2, 0, 0, 3]);
eq('busy: fresh mark holds, old or missing does not', [credBusy(new Date(now - 1000), now), credBusy(new Date(now - CRED_BUSY_MS + 1), now), credBusy(new Date(now - CRED_BUSY_MS), now), credBusy(null, now)], [true, true, false, false]);
eq('next slot: none below the limit', [credNextAt([], now), credNextAt([ago(5), ago(600)], now)], [null, null]);
eq('next slot: the oldest of the last three leaves the window', credNextAt([ago(5), ago(60), ago(600)], now)?.toISOString(), new Date(now - 600 * 60_000 + CRED_WINDOW_MS).toISOString());
eq('next slot: changes older than 24 hours do not count', credNextAt([ago(5), ago(60), ago(24 * 60 + 1)], now), null);
eq('next slot: order of the input does not matter, a fourth row moves the slot', credNextAt([ago(600), ago(5), ago(900), ago(60)], now)?.toISOString(), new Date(now - 600 * 60_000 + CRED_WINDOW_MS).toISOString());
eq('wait text: minutes, then hours', [credWaitText(new Date(now + 30_000), now), credWaitText(new Date(now + 45 * 60_000), now), credWaitText(new Date(now + 14 * 3600_000), now)], ['1 min', '45 min', '14 hours']);
eq('limit text names the kind', [CRED_COPY.limit('password', '2 hours').includes('the password of this proxy 3 times'), CRED_COPY.limit('link', '2 hours').includes('the rotation URL of this proxy 3 times')], [true, true]);
eq('password confirm text: promises the cut only with a link', [CRED_COPY.passwordConfirm(true).includes('closes every open connection'), CRED_COPY.passwordConfirm(false)], [true, 'The proxy gets a new password. Open connections are not closed.']);
eq('password confirm: with a link it promises the cut and the pause', CRED_COPY.passwordImpact(true, false).some(l => l.includes('new IP') && l.includes('about one minute')), true);
eq('password confirm: without a link it does NOT promise the cut', [CRED_COPY.passwordImpact(false, false).some(l => l.includes('cannot close open connections')), CRED_COPY.passwordImpact(false, false).some(l => l.includes('new IP'))], [true, false]);
eq('password confirm: whitelist note only when the list is on', [CRED_COPY.passwordImpact(true, true).some(l => l.includes('whitelist')), CRED_COPY.passwordImpact(true, false).some(l => l.includes('whitelist'))], [true, false]);
eq('link confirm: says the old URL dies and nothing else changes', [CRED_COPY.linkImpact()[0].includes('stops working at once'), CRED_COPY.linkImpact()[1].includes('do not change')], [true, true]);
eq('log actions are three different names', new Set([CRED_DONE.password, CRED_DONE.link, CRED_FAILED]).size, 3);

console.log(`\ncredentials: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
