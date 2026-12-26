// Client IP whitelist: the pure rules. No database, no network.
import { whitelistEntry, publicV4, suggestedIp, whitelistDiff, WHITELIST_MAX } from '../src/lib/whitelist-rules';

let pass = 0, fail = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) === JSON.stringify(want)) { pass++; console.log(`ok   ${name}`); }
  else { fail++; console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`); }
};
const val = (s: unknown) => { const e = whitelistEntry(s); return e.ok ? e.value : `ERR ${e.error}`; };

eq('the cap is 25 (owner decision 2026-12-26)', WHITELIST_MAX, 25);
eq('a public IPv4 address', val('8.8.8.8'), '8.8.8.8');
eq('spaces are cut', val('  93.184.216.34 '), '93.184.216.34');
eq('/32 is one address', val('93.184.216.34/32'), '93.184.216.34');
eq('a range is refused', [val('93.184.216.0/24'), val('8.0.0.0/8')], ['ERR Enter one IP address, not a range', 'ERR Enter one IP address, not a range']);
eq('/0 is refused', val('0.0.0.0/0').startsWith('ERR'), true);
eq('IPv6 is refused', [val('2001:4860:4860::8888'), val('::1'), val('::ffff:8.8.8.8')].map(x => x.startsWith('ERR IPv6')), [true, true, true]);
eq('not an address', [val(''), val('example.com'), val('999.1.1.1'), val('1.2.3'), val('01.2.3.4'), val('1.2.3.4:80'), val(null), val(undefined), val('1.2.3.4, 5.6.7.8')].map(x => x.startsWith('ERR')), Array(9).fill(true));
eq('empty input says what to do', val(''), 'ERR Enter an IP address');
eq('garbage says "not valid"', val('example.com'), 'ERR Not a valid IP address');
const priv = ['10.0.0.1', '172.16.0.1', '172.31.255.254', '192.168.1.10', '127.0.0.1', '169.254.1.1', '100.64.0.1', '100.127.255.255', '0.0.0.0', '224.0.0.1', '255.255.255.255', '240.0.0.1', '192.0.2.1', '198.51.100.7', '203.0.113.5', '198.18.0.1', '192.0.0.1'];
eq('private and reserved addresses are refused', priv.map(x => val(x).startsWith('ERR This is a private or reserved')), priv.map(() => true));
const pub = ['1.1.1.1', '100.63.255.255', '100.128.0.1', '172.15.255.255', '172.32.0.1', '192.167.1.1', '192.169.1.1', '198.17.0.1', '198.20.0.1', '223.255.255.254', '169.253.1.1', '203.0.114.1', '198.51.101.1', '192.0.1.1'];
eq('the neighbours of those ranges are public', pub.map(publicV4), pub.map(() => true));
eq('publicV4 on garbage', [publicV4(''), publicV4('1.2.3'), publicV4('300.1.1.1'), publicV4('a.b.c.d')], [false, false, false, false]);

eq('suggested address: first hop of the header', suggestedIp('93.184.216.34, 10.0.0.2'), '93.184.216.34');
eq('suggested address: none for a private, IPv6, missing or bad header', [suggestedIp('10.0.0.5'), suggestedIp('2001:db8::1'), suggestedIp(null), suggestedIp(undefined), suggestedIp('unknown'), suggestedIp('')], [null, null, null, null, null, null]);

eq('diff: equal lists', whitelistDiff(['1.1.1.1', '8.8.8.8'], ['8.8.8.8', '1.1.1.1']), { add: [], remove: [] });
eq('diff: the provider misses one and has a foreign one', whitelistDiff(['1.1.1.1', '8.8.8.8'], ['8.8.8.8', '9.9.9.9']), { add: ['1.1.1.1'], remove: ['9.9.9.9'] });
eq('diff: a free proxy must have none', whitelistDiff([], ['203.0.113.5', '198.51.100.0/24']), { add: [], remove: ['198.51.100.0/24', '203.0.113.5'] });
eq('diff: duplicates do not double', whitelistDiff(['1.1.1.1', '1.1.1.1'], []), { add: ['1.1.1.1'], remove: [] });

console.log(`\nwhitelist: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
