#!/usr/bin/env node
// tools/test-reuse.mjs - conversation-local reader response reuse.

import { mkdtempSync, mkdirSync, readdirSync, writeFileSync, statSync,
  utimesSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newConversationId, appendEvent } from '../lib/conversation-log.mjs';
import { openReuse, reuseFetch, reuseDir, sweepReuse, clearAllReuse,
  makeCounter, recordRead, reusedComponents, subtractReused,
  reuseCapFrom } from '../lib/reuse.mjs';
import { zarrPrefix } from '../lib/sources/zarr-prefix.mjs';
import { discover } from '../lib/discovery.mjs';

const root = mkdtempSync(join(tmpdir(), 'hydroinquire-reuse-'));
process.env.HYDROINQUIRE_CACHE_DIR = root;
let passed = 0, failed = 0;
function assert(ok, message) { if (!ok) throw new Error(message || 'assertion failed'); }
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.stack); }
}
function setup(capBytes = 1000) {
  const id = newConversationId();
  const reuse = openReuse({ conversation: id, capBytes });
  let calls = 0;
  const base = async (_url, init) => {
    calls++;
    const match = /bytes=(\d+)-(\d+)/.exec(init?.headers?.Range ?? '');
    const length = match ? Number(match[2]) - Number(match[1]) + 1 : 100;
    return new Response(new Uint8Array(length).fill(calls),
      { status: match ? 206 : 200 });
  };
  return { reuse, base, calls: () => calls };
}
const bytes = (res) => res.arrayBuffer().then((b) => new Uint8Array(b));
const files = (reuse) => existsSync(reuse.dir)
  ? readdirSync(reuse.dir).filter((n) => /^[a-f0-9]{64}\.bin$/.test(n)) : [];

console.log('reuse tests\n');
await test('reuse header defaults, disables and clamps', () => {
  const headers = (value) => value === undefined ? {} : { 'x-hydroinquire-reuse-mb': value };
  assert(reuseCapFrom(headers()) === 500 * 2 ** 20);
  assert(reuseCapFrom(headers('0')) === 0);
  assert(reuseCapFrom(headers('abc')) === 500 * 2 ** 20);
  assert(reuseCapFrom(headers('999999')) === 4096 * 2 ** 20);
  assert(reuseCapFrom(headers('-1')) === 0);
});
await test('a reuse handle never serializes', () => {
  const conversation = newConversationId();
  const reuse = openReuse({ conversation, capBytes: 100 });
  assert(JSON.stringify({ a: 1, reuse }) === '{"a":1}');
});
await test('a reuse handle still crosses into a worker', () => {
  const conversation = newConversationId();
  const reuse = openReuse({ conversation, capBytes: 100 });
  const clone = structuredClone(reuse);
  assert(clone.dir === reuse.dir && clone.capBytes === 100);
  assert(clone.counter instanceof BigInt64Array);
  const before = Atomics.load(reuse.counter, 0);
  Atomics.add(clone.counter, 0, 1n);
  assert(Atomics.load(reuse.counter, 0) === before + 1n);
});
await test('opening reuse creates nothing until a write', async () => {
  const reuse = openReuse({ conversation: newConversationId(), capBytes: 100 });
  assert(!existsSync(reuse.dir), 'openReuse made a directory');
  assert(Atomics.load(reuse.counter, 0) === 0n, 'missing directory has nonzero seed');
  await reuseFetch(reuse, async () => new Response(new Uint8Array(10)))('https://example.org/a');
  assert(existsSync(reuse.dir) && files(reuse).length === 1, 'first kept response missing');
  const second = openReuse({ conversation: newConversationId(), capBytes: 100 });
  recordRead(second, { source: 'aorc', variable: 'UGRD', bytes: 10, complete: true });
  assert(existsSync(second.dir), 'first read record did not create its directory');
});
await test('reuse keeps the Zarr thread width without an injected fetch', async () => {
  const { zarrThreadWidth } = await import('../lib/reduce.mjs');
  const url = 'https://example.org/aorc';
  const reuse = openReuse({ conversation: newConversationId(), capBytes: 100 });
  const adapter = { ...zarrPrefix, covers: async () => ({ ok: true }) };
  const opts = { adapters: [adapter] };
  const plain = (await discover([url], {}, opts)).probe;
  const reused = (await discover([url], { reuse }, opts)).probe;
  const injected = (await discover([url], { reuse, fetchImpl: async () => {} }, opts)).probe;
  const width = (store) => zarrThreadWidth(store, 96,
    { wantCollect: false, inFlight: 4, chunkBytes: 1024, cap: 2 ** 20 });
  const expected = await width(plain.store);
  assert(expected > 0, `fixture selected ${expected} threads`);
  assert(await width(reused.store) === expected, 'reuse changed the thread width');
  assert(await width(injected.store) === 0, 'caller fetch entered worker pool');
});
await test('a repeated range comes from disk', async () => {
  const s = setup(); const fetch = reuseFetch(s.reuse, s.base);
  const a = await bytes(await fetch('https://example.org/a', { headers: { Range: 'bytes=0-9' } }));
  const b = await bytes(await fetch('https://example.org/a', { headers: { Range: 'bytes=0-9' } }));
  assert(s.calls() === 1 && a.toString() === b.toString());
  assert(fetch.stats.bytesReused === 10 && fetch.stats.bytesKept === 10);
});
await test('a different range goes to the network', async () => {
  const s = setup(); const fetch = reuseFetch(s.reuse, s.base);
  await fetch('https://example.org/a', { headers: { Range: 'bytes=0-9' } });
  await fetch('https://example.org/a', { headers: { Range: 'bytes=10-19' } });
  assert(s.calls() === 2);
});
await test('whole objects are kept, huge and signed ones are not', async () => {
  const s = setup(); const fetch = reuseFetch(s.reuse, s.base, { maxObjectBytes: 50 });
  await fetch('https://example.org/a'); await fetch('https://example.org/a');
  assert(s.calls() === 2 && files(s.reuse).length === 0);
  const small = reuseFetch(s.reuse, async () => new Response(new Uint8Array(10)));
  await small('https://example.org/b'); await small('https://example.org/b');
  assert(small.stats.bytesReused === 10);
  await small('https://example.org/c?X-Amz-Signature=secret');
  assert(files(s.reuse).length === 1);
});
await test('the cap holds across two wrappers sharing a counter', async () => {
  const s = setup(100), counter = makeCounter();
  const reuse = { ...s.reuse, counter };
  const a = reuseFetch(reuse, s.base), b = reuseFetch(reuse, s.base);
  await Promise.all([a('https://example.org/a', { headers: { Range: 'bytes=0-59' } }),
    b('https://example.org/a', { headers: { Range: 'bytes=60-119' } })]);
  assert(files(reuse).reduce((n, f) => n + statSync(join(reuse.dir, f)).size, 0) <= 100);
  assert(a.stats.capReached || b.stats.capReached);
});
await test('a truncated file falls through', async () => {
  const s = setup(); const fetch = reuseFetch(s.reuse, s.base);
  await fetch('https://example.org/a', { headers: { Range: 'bytes=0-9' } });
  writeFileSync(join(s.reuse.dir, files(s.reuse)[0]), new Uint8Array(3));
  await fetch('https://example.org/a', { headers: { Range: 'bytes=0-9' } });
  assert(s.calls() === 2 && statSync(join(s.reuse.dir, files(s.reuse)[0])).size === 10);
});
await test('a stale temporary file is ignored', async () => {
  const s = setup();
  mkdirSync(s.reuse.dir, { recursive: true });
  writeFileSync(join(s.reuse.dir, 'orphan.tmp'), 'partial');
  const fetch = reuseFetch(s.reuse, s.base);
  await fetch('https://example.org/a', { headers: { Range: 'bytes=0-9' } });
  assert(s.calls() === 1 && fetch.stats.bytesKept === 10);
});
await test('cap 0 keeps nothing', () => {
  const id = newConversationId();
  assert(openReuse({ conversation: id, capBytes: 0 }) === null);
  assert(!existsSync(reuseDir(id)));
});
await test('sweep removes old reuse dirs and keeps logs', () => {
  const id = newConversationId(); appendEvent(id, { type: 'run' });
  const reuse = openReuse({ conversation: id, capBytes: 1000 });
  mkdirSync(reuse.dir, { recursive: true });
  writeFileSync(join(reuse.dir, 'old.bin'), 'x');
  const old = new Date(Date.now() - 3 * 3600000);
  utimesSync(join(reuse.dir, 'old.bin'), old, old);
  sweepReuse();
  assert(!existsSync(reuse.dir) && existsSync(join(root, 'conversations', `${id}.jsonl`)));
  clearAllReuse();
});
await test('startup clearing removes reuse but keeps logs', () => {
  const id = newConversationId(); appendEvent(id, { type: 'run' });
  const reuse = openReuse({ conversation: id, capBytes: 1000 });
  mkdirSync(reuse.dir, { recursive: true });
  writeFileSync(join(reuse.dir, 'reading.bin'), 'x');
  clearAllReuse();
  assert(!existsSync(reuse.dir) && existsSync(join(root, 'conversations', `${id}.jsonl`)));
});
await test('a completed read is reused only on an exact match', () => {
  const reuse = setup().reuse;
  const common = { source: 'https://example.org/era5', family: 'era5',
    urls: ['https://example.org/era5/2020'], level: '10m',
    bbox: [-112.1234, 33, -111, 34],
    time: { start: '2020-01-01', end: '2020-01-02', step: 2 },
    geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [0, 0]]] } };
  recordRead(reuse, { ...common, variable: 'UGRD_10maboveground', bytes: 10, complete: true });
  const wind = { ...common, source: 'era5', urls: ['https://example.org/other'],
    months: [1], derived: { from: ['UGRD_10maboveground', 'VGRD_10maboveground'] } };
  assert(reusedComponents(reuse, wind).join() === 'UGRD_10maboveground');
  for (const q of [
    { ...wind, time: { ...wind.time, end: '2020-01-03' } },
    { ...wind, time: { ...wind.time, step: 1 } },
    { ...wind, bbox: [-112.124, 33, -111, 34] },
    { ...wind, geometry: null },
    { ...wind, family: 'other' },
  ]) assert(reusedComponents(reuse, q).length === 0);
});
await test('a zarr component matches whatever level the query names', () => {
  const reuse = setup().reuse;
  recordRead(reuse, { family: 'aorc', variable: 'UGRD_10maboveground',
    level: '10 m above ground', bytes: 10, complete: true });
  const wind = { family: 'aorc', variable: 'WIND', level: 'surface',
    derived: { from: ['UGRD_10maboveground', 'VGRD_10maboveground'] } };
  assert(reusedComponents(reuse, wind).join() === 'UGRD_10maboveground');
});
await test('a grib2 component matches only its own level', () => {
  const wind = { family: 'hrrr', variable: 'WIND', level: 'surface',
    derived: { from: ['UGRD', 'VGRD'],
      levels: ['10 m above ground', '10 m above ground'] } };
  const ten = setup().reuse;
  recordRead(ten, { family: 'hrrr', variable: 'UGRD',
    level: '10 m above ground', bytes: 10, complete: true });
  assert(reusedComponents(ten, wind).join() === 'UGRD');
  const eighty = setup().reuse;
  recordRead(eighty, { family: 'hrrr', variable: 'UGRD',
    level: '80 m above ground', bytes: 10, complete: true });
  assert(reusedComponents(eighty, wind).length === 0);
});
const jjaWindows = [
  { start: '2021-06-01', end: '2021-08-31' },
  { start: '2022-06-01', end: '2022-08-31' },
  { start: '2023-06-01', end: '2023-08-31' },
];
const windowedWind = { source: 'aorc', variable: 'WIND',
  derived: { from: ['UGRD_10maboveground', 'VGRD_10maboveground'] },
  time: { start: '2021-06-01', end: '2023-08-31' }, windows: jjaWindows,
  months: [6, 7, 8], bbox: [-112.32, 33.29, -111.93, 33.92] };
await test('per-window reads satisfy a windowed query', () => {
  const reuse = setup().reuse;
  for (const [i, time] of jjaWindows.entries()) recordRead(reuse, {
    family: 'aorc', source: `https://example.org/aorc/${2021 + i}`,
    urls: [`https://example.org/aorc/${2021 + i}`],
    variable: 'UGRD_10maboveground', time, bbox: windowedWind.bbox,
    bytes: 10, complete: true,
  });
  assert(reusedComponents(reuse, windowedWind).join() === 'UGRD_10maboveground');
  const stats = { bytesCompressed: 906, requests: 10, chunksTouched: 8 };
  subtractReused(stats, reuse, windowedWind);
  assert(stats.reused?.components.join() === 'UGRD_10maboveground');
  assert(stats.bytesCompressed === 453);
});
await test('one missing window means no reuse', () => {
  const reuse = setup().reuse;
  for (const time of jjaWindows.slice(0, 2)) recordRead(reuse, {
    family: 'aorc', variable: 'UGRD_10maboveground', time,
    bbox: windowedWind.bbox, bytes: 10, complete: true,
  });
  assert(reusedComponents(reuse, windowedWind).length === 0);
});
await test('an incomplete window means no reuse', () => {
  const reuse = setup().reuse;
  for (const [i, time] of jjaWindows.entries()) recordRead(reuse, {
    family: 'aorc', variable: 'UGRD_10maboveground', time,
    bbox: windowedWind.bbox, bytes: 10, complete: i !== 1,
  });
  assert(reusedComponents(reuse, windowedWind).length === 0);
});
await test('an incomplete read is not subtracted', () => {
  const reuse = setup().reuse;
  const query = { source: 'a', variable: 'UGRD', bbox: [0, 0, 1, 1],
    time: { start: '2020-01-01', end: '2020-01-02' } };
  recordRead(reuse, { ...query, bytes: 60, complete: false });
  assert(reusedComponents(reuse, query).length === 0);
});
await test('an overflowing read does not earn a complete manifest entry', async () => {
  const s = setup(100), fetch = reuseFetch(s.reuse, s.base);
  const query = { source: 'https://example.org/a', variable: 'UGRD',
    bbox: [0, 0, 1, 1], time: { start: '2020-01-01', end: '2020-01-02' } };
  await fetch(query.source, { headers: { Range: 'bytes=0-59' } });
  await fetch(query.source, { headers: { Range: 'bytes=60-119' } });
  recordRead(s.reuse, { ...query, bytes: 120, complete: !fetch.stats.capReached });
  assert(fetch.stats.capReached && reusedComponents(s.reuse, query).length === 0);
});
await test('the cost subtracts only the saved component share', () => {
  const reuse = setup().reuse;
  const q = { source: 'a', variable: 'UGRD', derived: { from: ['UGRD', 'VGRD'] },
    bbox: [0, 0, 1, 1], time: { start: '2020-01-01', end: '2020-01-02' } };
  recordRead(reuse, { ...q, variable: 'UGRD', bytes: 500, complete: true });
  const stats = { bytesCompressed: 1000, requests: 10, chunksTouched: 8,
    efficiency: { bytesToFetch: 200, bytesWhole: 2000, saved: 0.9 } };
  subtractReused(stats, reuse, q);
  assert(stats.bytesCompressed === 500 && stats.requests === 5 && stats.chunksTouched === 4);
  assert(stats.efficiency.bytesToFetch === 100 && stats.reused.bytes === 100);
});
await test('an incomplete read subtracts its kept bytes and names the partial component', () => {
  const reuse = setup().reuse;
  const q = { source: 'a', variable: 'UGRD', derived: { from: ['UGRD', 'VGRD'] },
    bbox: [0, 0, 1, 1], time: { start: '2020-01-01', end: '2020-01-02' } };
  recordRead(reuse, { ...q, variable: 'UGRD', bytes: 300,
    bytesKept: 100, complete: false });
  assert(reusedComponents(reuse, q).join() === 'UGRD');
  const stats = { bytesCompressed: 600, requests: 6, chunksTouched: 6 };
  subtractReused(stats, reuse, q);
  assert(stats.bytesCompressed === 500 && stats.reused.bytes === 100);
  assert(stats.reused.components.join() === 'UGRD');
  assert(stats.reused.partial.join() === 'UGRD');
});
await test('a complete read still subtracts its full component share', () => {
  const reuse = setup().reuse;
  const q = { source: 'a', variable: 'UGRD', derived: { from: ['UGRD', 'VGRD'] },
    bbox: [0, 0, 1, 1], time: { start: '2020-01-01', end: '2020-01-02' } };
  recordRead(reuse, { ...q, variable: 'UGRD', bytes: 20,
    bytesKept: 20, complete: true });
  const stats = { bytesCompressed: 600, requests: 6, chunksTouched: 6 };
  subtractReused(stats, reuse, q);
  assert(stats.bytesCompressed === 300 && stats.reused.bytes === 300);
  assert(stats.reused.partial.length === 0);
});
await test('windowed reuse counts completed and partly kept windows together', () => {
  const reuse = setup().reuse;
  const q = { ...windowedWind, variable: 'UGRD_10maboveground',
    derived: undefined };
  for (const [i, time] of jjaWindows.entries()) recordRead(reuse, {
    ...q, time, bytes: 300, bytesKept: i === 1 ? 100 : i === 0 ? 300 : 0,
    complete: i === 0,
  });
  const stats = { bytesCompressed: 900, requests: 9, chunksTouched: 9 };
  subtractReused(stats, reuse, q);
  assert(stats.bytesCompressed === 500 && stats.reused.bytes === 400);
  assert(stats.reused.partial.join() === 'UGRD_10maboveground');
});
await test('a per-year cost credits bytes cached by the earlier whole-range map', () => {
  const reuse = setup(2 ** 30).reuse;
  const q = { source: 'aorc', variable: 'TMP', bbox: [-112.32, 33.29, -111.93, 33.92],
    time: { start: '2000-07-01', end: '2019-07-31' }, months: [7],
    windows: Array.from({ length: 20 }, (_, i) => ({
      label: String(2000 + i), start: `${2000 + i}-07-01`,
      end: `${2000 + i}-07-31` })) };
  recordRead(reuse, { ...q, windows: undefined, bytes: 718 * 2 ** 20,
    bytesKept: 511 * 2 ** 20, complete: false });
  const stats = { bytesCompressed: 718 * 2 ** 20, requests: 20, chunksTouched: 200,
    efficiency: { bytesToFetch: 718 * 2 ** 20, bytesWhole: 1000 * 2 ** 20 } };
  subtractReused(stats, reuse, q);
  assert(stats.reused?.bytes === 511 * 2 ** 20, JSON.stringify(stats.reused));
  assert(stats.efficiency.bytesToFetch === 207 * 2 ** 20,
    `remaining ${stats.efficiency.bytesToFetch}`);
});
await test('a per-year July cost credits saved reads keyed to July, not whole years', () => {
  const reuse = setup(1000).reuse;
  const windows = [2020, 2021, 2022].map((y) => ({
    label: String(y), start: `${y}-01-01`, end: `${y}-12-31` }));
  const july = [2020, 2021, 2022].map((y) => ({
    start: `${y}-07-01`, end: `${y}-07-31` }));
  const q = { source: 'aorc', variable: 'TMP', bbox: [0, 0, 1, 1],
    time: { start: '2020-01-01', end: '2022-12-31' },
    months: [7], windows };
  for (const time of july) recordRead(reuse, { ...q, windows: undefined,
    time, bytes: 100, complete: true });
  const stats = { bytesCompressed: 300, requests: 3, chunksTouched: 3 };
  subtractReused(stats, reuse, q, { readWindows: july });
  assert(stats.reused?.bytes === 300 && stats.bytesCompressed === 0,
    JSON.stringify(stats));
});
rmSync(root, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
