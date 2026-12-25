import assert from 'node:assert/strict';
import { acquisitionTag } from '../src/lib/acquisition';

assert.equal(acquisitionTag('tg-bot'), 'tg-bot');
assert.equal(acquisitionTag('TG:ad_ofm2'), 'tg:ad_ofm2');
assert.equal(acquisitionTag('  tg:search  '), 'tg:search');
assert.equal(acquisitionTag(''), null);
assert.equal(acquisitionTag(undefined), null);
assert.equal(acquisitionTag(42), null);
assert.equal(acquisitionTag('<script>'), null);
assert.equal(acquisitionTag('https://evil.example'), null);
assert.equal(acquisitionTag('a'.repeat(49)), null);
assert.equal(acquisitionTag('a'.repeat(48)), 'a'.repeat(48));
console.log('acquisition: ok');
