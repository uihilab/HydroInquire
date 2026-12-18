#!/usr/bin/env node
import { strict as assert } from 'node:assert';
import { parseDataKeys, withDataKeys, dataKeys, checkCdsKey } from '../lib/data-keys.mjs';

const key = 'SENTINEL-KEY-123+/=';
assert.deepEqual(parseDataKeys(encodeURIComponent(JSON.stringify({ cds: key }))), { cds: key });
assert.equal(parseDataKeys(undefined), null);
assert.equal(parseDataKeys(''), null);
for (const raw of ['%not-json', encodeURIComponent(JSON.stringify({ cds: 4 }))]) {
  assert.throws(() => parseDataKeys(raw), (error) =>
    !error.message.includes(raw) && !error.message.includes(key));
}
assert.equal(dataKeys(), null);
await withDataKeys({ cds: key }, async () => {
  await Promise.resolve();
  assert.deepEqual(dataKeys(), { cds: key });
});
assert.equal(dataKeys(), null);

for (const [status, expected] of [[200, 'accepted'], [401, 'rejected'],
  [403, 'rejected'], [503, 'unreachable']]) {
  let seen;
  const result = await checkCdsKey(key, { base: 'http://fake.invalid',
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return { status, text: async () => '{"email":"x@y"}' };
    } });
  assert.equal(result, expected);
  assert.equal(seen.init.headers['PRIVATE-TOKEN'], key);
  assert.equal(seen.init.method, 'POST');
  assert.match(seen.url, /verification\/pat$/);
  assert.ok(!result.includes('x@y'));
}
assert.equal(await checkCdsKey(key, { fetchImpl: async () => { throw new Error(key); } }),
  'unreachable');
console.log('data keys OK');
