#!/usr/bin/env node
// tools/test-discovery.mjs - URL safety and the candidate fallback loop.
//
// Both are tested offline with an injected fetch. That is deliberate: the
// safety rules must be provable without depending on some remote host
// continuing to behave badly, and the fallback must be provable without the
// network deciding how many candidates fail today.

import '../lib/env.mjs';
import { readFileSync } from 'node:fs';
import { checkUrl, assertSafeUrl, safeFetch } from '../lib/sources/safety.mjs';
import { discover, PROBE_BUDGET } from '../lib/discovery.mjs';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

console.log('discovery tests\n');

console.log('[url safety]');

await test('only http and https are allowed', () => {
  for (const u of ['file:///etc/passwd', 'ftp://x/y', 'gopher://x',
                   'data:text/plain,hi', 'jar:file:///x']) {
    const r = checkUrl(u);
    assert(!r.ok, `${u} must be refused`);
    assert(/scheme/i.test(r.reason), `${u}: reason was "${r.reason}"`);
  }
  assert(checkUrl('https://example.com/x').ok, 'https must pass');
  assert(checkUrl('http://example.com/x').ok, 'http must pass');
});

await test('loopback and link-local literals are refused', () => {
  for (const h of ['127.0.0.1', '127.1.2.3', '0.0.0.0', '[::1]', '169.254.169.254']) {
    const r = checkUrl(`https://${h}/x`);
    assert(!r.ok, `${h} must be refused`);
  }
});

await test('private ranges are refused', () => {
  for (const h of ['10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.1',
                   '192.168.1.1', '100.64.0.1']) {
    const r = checkUrl(`https://${h}/x`);
    assert(!r.ok, `${h} must be refused`);
  }
  assert(checkUrl('https://172.32.0.1/x').ok, '172.32 is public and must pass');
  assert(checkUrl('https://11.0.0.1/x').ok, '11.x is public and must pass');
});

await test('the cloud metadata endpoint is refused by name and by address', () => {
  assert(!checkUrl('https://169.254.169.254/latest/meta-data/').ok, 'by address');
  assert(!checkUrl('http://metadata.google.internal/computeMetadata/v1/').ok, 'by name');
});

await test('localhost and .local names are refused', () => {
  for (const h of ['localhost', 'LOCALHOST', 'foo.localhost', 'printer.local']) {
    assert(!checkUrl(`https://${h}/x`).ok, `${h} must be refused`);
  }
});

await test('an ordinary public host passes', () => {
  assert(checkUrl('https://noaa-hrrr-bdp-pds.s3.amazonaws.com/a/b.grib2').ok, 's3');
  assert(checkUrl('https://storage.googleapis.com/x/y').ok, 'gcs');
});

await test('credentials embedded in a URL are refused', () => {
  const r = checkUrl('https://user:pass@example.com/x');
  assert(!r.ok, 'must be refused');
  assert(/credential/i.test(r.reason), r.reason);
});

console.log('\n[redirects are re-checked, not trusted]');

await test('a redirect from a public host to a private one is refused', async () => {
  const fetchImpl = async () => ({
    ok: false, status: 302,
    headers: { get: (k) => (k === 'location' ? 'https://10.0.0.5/secret' : null) },
  });
  let msg = '';
  try { await safeFetch('https://example.com/start', { fetchImpl }); }
  catch (e) { msg = e.message; }
  assert(/refused|private|public address/i.test(msg), `redirect not caught: "${msg}"`);
});

await test('a redirect to another public host is followed', async () => {
  let calls = 0;
  const fetchImpl = async (url) => {
    calls++;
    if (calls === 1) return { ok: false, status: 302, headers: { get: () => 'https://cdn.example.org/f' } };
    return { ok: true, status: 200, headers: { get: () => null }, url };
  };
  const r = await safeFetch('https://example.com/start', { fetchImpl });
  assert(r.status === 200, `status ${r.status}`);
  assert(calls === 2, `made ${calls} calls`);
});

await test('a redirect loop stops instead of spinning', async () => {
  const fetchImpl = async () => ({ ok: false, status: 302, headers: { get: () => 'https://example.com/again' } });
  let msg = '';
  try { await safeFetch('https://example.com/start', { fetchImpl, maxRedirects: 3 }); }
  catch (e) { msg = e.message; }
  assert(/redirect/i.test(msg), `"${msg}"`);
});

console.log('\n[the fallback loop]');

/* A fake adapter set, so the loop is tested without the network deciding what
   fails today. */
const fake = (id, behaviour) => ({
  id,
  match: (s) => typeof s === 'string' && s.includes(id),
  probe: async (s) => {
    if (behaviour.probeThrows) throw new Error(behaviour.probeThrows);
    return { format: id, url: s };
  },
  covers: () => behaviour.covers ?? { ok: true },
});

await test('the first candidate that probes and covers wins', async () => {
  const adapters = [fake('good', {}), fake('bad', { probeThrows: '404 Not Found' })];
  const r = await discover(['https://x/bad-one', 'https://x/good-one'], {}, { adapters });
  assert(r.adapter.id === 'good', `chose ${r.adapter.id}`);
  assert(r.tried.length === 2, `tried ${r.tried.length}`);
  assert(/404/.test(r.tried[0].reason), r.tried[0].reason);
});

await test('a candidate that probes but cannot answer is skipped', async () => {
  const adapters = [
    fake('nocover', { covers: { ok: false, why: 'variable "TMP" is not in this file' } }),
    fake('good', {}),
  ];
  const r = await discover(['https://x/nocover-1', 'https://x/good-1'], {}, { adapters });
  assert(r.adapter.id === 'good', `chose ${r.adapter.id}`);
  assert(/not in this file/.test(r.tried[0].reason), r.tried[0].reason);
});

await test('an unsafe candidate is rejected before any request is made', async () => {
  let probed = 0;
  const adapters = [{ id: 'any', match: () => true,
    probe: async () => { probed++; return {}; }, covers: () => ({ ok: true }) }];
  let err = null;
  try { await discover(['https://169.254.169.254/latest/'], {}, { adapters }); }
  catch (e) { err = e; }
  assert(err, 'must throw');
  assert(probed === 0, 'nothing may be probed');
  assert(/not a public address/i.test(err.tried[0].reason), err.tried[0].reason);
});

await test('a candidate no adapter recognises is reported, not crashed on', async () => {
  const adapters = [fake('good', {})];
  let err = null;
  try { await discover(['https://x/mystery-format'], {}, { adapters }); }
  catch (e) { err = e; }
  assert(err, 'must throw');
  assert(/no adapter/i.test(err.tried[0].reason), err.tried[0].reason);
});

await test('when everything fails the error names every candidate and why', async () => {
  const adapters = [fake('bad', { probeThrows: 'no .idx sidecar' })];
  let err = null;
  try { await discover(['https://x/bad-1', 'https://x/bad-2'], {}, { adapters }); }
  catch (e) { err = e; }
  assert(err.tried.length === 2, `tried ${err.tried.length}`);
  assert(err.message.includes('bad-1') && err.message.includes('bad-2'),
    `the message must list them: "${err.message}"`);
  assert(/no \.idx sidecar/.test(err.message), 'and say why');
});

await test('the probe budget is enforced', async () => {
  let probed = 0;
  const adapters = [{ id: 'any', match: () => true,
    probe: async () => { probed++; throw new Error('nope'); },
    covers: () => ({ ok: true }) }];
  const many = Array.from({ length: PROBE_BUDGET + 5 }, (_, i) => `https://x/c${i}`);
  try { await discover(many, {}, { adapters }); } catch { /* expected */ }
  assert(probed === PROBE_BUDGET, `probed ${probed}, budget is ${PROBE_BUDGET}`);
});

await test('discovery makes no model call', () => {
  const src = readFileSync('lib/discovery.mjs', 'utf8');
  assert(!/planner|ollama/i.test(src), 'discovery must stay deterministic');
});

await test('the chosen candidate hands its whole series to the reader', async () => {
  const adapters = [fake('good', {})];
  const r = await discover(
    [{ url: 'https://x/good-1', urls: ['https://x/good-1', 'https://x/good-2'], variable: 'APCP' }],
    { variable: 'APCP' }, { adapters });
  assert(r.query.urls.length === 2, `${r.query.urls && r.query.urls.length} urls`);
  assert(r.query.variable === 'APCP', r.query.variable);
});

await test('a bare string candidate still works and gets a one-file series', async () => {
  const adapters = [fake('good', {})];
  const r = await discover(['https://x/good-1'], {}, { adapters });
  assert(r.query.urls.length === 1, 'a lone URL is a series of one');
});

console.log('\n[against the real web]');

const online = process.env.HYDROINQUIRE_OFFLINE !== '1';
const HRRR = 'https://noaa-hrrr-bdp-pds.s3.amazonaws.com/hrrr.20240101/conus/hrrr.t00z.wrfsfcf00.grib2';

await test('a dead link falls through to a live one', async () => {
  if (!online) { console.log('(offline)'); return; }
  const r = await discover([
    'https://noaa-hrrr-bdp-pds.s3.amazonaws.com/hrrr.19000101/conus/nope.grib2',
    HRRR,
  ], { variable: 'TMP', level: 'surface', time: { start: '2024-01-01', end: '2024-01-01' } });
  assert(r.source === HRRR, `chose ${r.source}`);
  assert(r.adapter.id === 'grib2-file', `adapter ${r.adapter.id}`);
  assert(r.tried.length === 2 && r.tried[0].reason !== 'used', 'the dead one must be recorded');
});

await test('a live link that cannot answer falls through too', async () => {
  if (!online) { console.log('(offline)'); return; }
  let err = null;
  try {
    await discover([HRRR], { variable: 'NOTAVAR', time: { start: '2024-01-01', end: '2024-01-01' } });
  } catch (e) { err = e; }
  assert(err, 'must refuse');
  assert(/not in this file/.test(err.message), err.message);
});

await test('a derived candidate hands its components to the adapter', async () => {
  /* discovery rewrites `variable` per candidate already, because sources do
     not agree on names. The components have to travel the same way or the
     adapter sees one array and answers with a component. */
  let seen = null;
  const adapter = {
    id: 'stub',
    match: () => true,
    async probe(p) { return p; },
    async covers(_p, q) { seen = q; return { ok: true }; },
  };
  const d = await discover(
    [{ url: 'https://example.com/s.zarr', variable: '10m_u_component_of_wind',
       family: 'era5',
       derived: { id: 'WIND', kind: 'magnitude',
         from: ['10m_u_component_of_wind', '10m_v_component_of_wind'] } }],
    { variable: 'WIND', bbox: [0, 0, 1, 1],
      time: { start: '2018-01-01', end: '2018-01-02' },
      reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } },
    { adapters: [adapter] });
  assert(d, 'the stub adapter must answer');
  assert(d.query.derived, `the query must carry derived: ${JSON.stringify(d.query)}`);
  assert(d.query.derived.from.length === 2, 'with both components');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
