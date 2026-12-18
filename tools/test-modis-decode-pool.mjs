import assert from 'node:assert/strict';
import '../lib/env.mjs';
import { readModisItems } from '../lib/sources/modis-stac.mjs';
import { createModisDecodePool } from '../lib/sources/modis-decode-pool.mjs';

const R = 6371007.181, DEG = Math.PI / 180;
const center = { x: R * -104.75 * DEG * Math.cos(40.5 * DEG), y: R * 40.5 * DEG };
const transform = [1000, 0, center.x - 500, 0, -1000, center.y + 1000];
const bbox = [-106, 40, -104, 41];
const plan = { bbox, time: { start: '2010-01-01', end: '2010-01-31' },
  reduce: { op: 'mean', over: ['time'] } };
const bands = ['LST_Day_1km', 'QC_Day', 'Clear_sky_days'];
const item = (id, day) => ({
  type: 'Feature', id, collection: 'modis-11A2-061', bbox,
  properties: { datetime: `2010-01-${String(day).padStart(2, '0')}T00:00:00Z`, platform: 'terra',
    'proj:epsg': 32767, 'proj:shape': [2, 2], 'proj:transform': transform },
  assets: Object.fromEntries(bands.map((name) => [name, { href: `https://example.test/${id}/${name}.tif`,
    'proj:shape': [2, 2], 'proj:transform': transform,
    ...(name === 'LST_Day_1km' ? { 'raster:bands': [{ scale: 0.02, offset: 0, nodata: 0 }] } : {}) }])),
});
const items = [item('first', 1), item('second', 9), item('third', 17)];
const signImpl = async (href) => ({ href: `${href}?sig=secret`, expiresAt: Date.now() + 60_000 });
const dataFor = (href) => {
  if (href.includes('LST_Day_1km')) {
    const v = Uint16Array.of(15000, 15001, 15002, 15003);
    return Uint8Array.of(1, ...new Uint8Array(v.buffer));
  }
  return href.includes('QC_Day') ? Uint8Array.of(2, 0, 0, 0, 0)
    : Uint8Array.of(3, 255, 255, 255, 255);
};
const fetchImpl = async (href) => ({ ok: true, arrayBuffer: async () => dataFor(href).buffer });
const decodeImpl = async (bytes) => ({ width: 2, height: 2,
  data: bytes[0] === 1
    ? new Uint16Array(bytes.buffer.slice(bytes.byteOffset + 1, bytes.byteOffset + bytes.byteLength))
    : bytes.slice(1) });
const read = (rows, more = {}) => readModisItems(rows, { bbox, plan, signImpl, fetchImpl, decodeImpl,
  concurrency: 2, daily: true, ...more });
const plain = (out) => ({ cells: [...out.cells], stats: out.stats });

console.log('\nThe pool transfers all three byte buffers');
{
  const pool = await createModisDecodePool(1, new URL('./fixtures/modis-decode-stub.mjs', import.meta.url));
  assert.ok(pool, 'the stub worker must start');
  try {
    const read = { attempted: 3,
      meta: { transform, start: Date.UTC(2010, 0, 1), end: Date.UTC(2010, 0, 9) },
      crop: { col: 0, row: 0, width: 2, height: 2 }, scale: 0.02, nodata: 0,
      bands: Object.fromEntries(bands.map((name) => [name,
        { bytes: dataFor(`/${name}.tif`) }])),
    };
    const bytes = bands.map((name) => read.bands[name].bytes);
    const result = await pool.decode({ itemId: 'transfer', read, bbox });
    assert.ok(result.pixelCount > 0 && result.folded.validPixels.some((n) => n > 0),
      'the transferred task must fold valid pixels');
    assert.deepEqual(bytes.map((part) => part.buffer.byteLength), [0, 0, 0],
      'all three original buffers are detached by transfer');
  } finally { await pool.close(); }
}

console.log('\nThreaded decode and fold equals inline');
{
  const inline = await read(items, { decodeWorkerUrl: null });
  assert.ok(inline.cells.size > 0, 'the fixture must produce cells');
  assert.ok(inline.stats.pixelDaysValid > 0, 'the fixture must produce valid pixels');
  const threaded = await read(items, { decodeWorkerUrl: new URL('./fixtures/modis-decode-stub.mjs', import.meta.url) });
  assert.ok(threaded.cells.size > 0 && threaded.stats.pixelDaysValid > 0,
    'the threaded result must contain valid pixels');
  assert.deepEqual(plain(threaded), plain(inline));
}

console.log('\nA dead worker fails its item and is replaced');
{
  const withDeath = [items[0], item('die', 9), items[2], item('fourth', 25)];
  const oldThreads = process.env.HYDROINQUIRE_DECODE_THREADS;
  process.env.HYDROINQUIRE_DECODE_THREADS = '1';
  try {
    const out = await read(withDeath, { decodeWorkerUrl: new URL('./fixtures/modis-decode-exit.mjs', import.meta.url) });
    assert.deepEqual(out.stats.failures.map((f) => f.itemId), ['die']);
    assert.match(out.stats.failures[0].reason, /decode thread exited/i);
    assert.ok(out.cells.size > 0 && out.stats.pixelDaysValid > 0, 'surviving items must fold');
    const expected = await read(withDeath.filter((x) => x.id !== 'die'), { decodeWorkerUrl: null });
    assert.deepEqual([...out.cells], [...expected.cells]);
  } finally {
    if (oldThreads === undefined) delete process.env.HYDROINQUIRE_DECODE_THREADS;
    else process.env.HYDROINQUIRE_DECODE_THREADS = oldThreads;
  }
}

console.log('\nAn unstartable pool falls back inline');
{
  const inline = await read(items, { decodeWorkerUrl: null });
  const fallback = await read(items, { decodeWorkerUrl: new URL('./fixtures/no-such-worker.mjs', import.meta.url) });
  assert.deepEqual(plain(fallback), plain(inline));
  const oldThreads = process.env.HYDROINQUIRE_DECODE_THREADS;
  process.env.HYDROINQUIRE_DECODE_THREADS = '0';
  try {
    const disabled = await read(items, { decodeWorkerUrl: new URL('./fixtures/modis-decode-exit.mjs', import.meta.url) });
    assert.deepEqual(plain(disabled), plain(inline), 'zero threads must decode inline');
  } finally {
    if (oldThreads === undefined) delete process.env.HYDROINQUIRE_DECODE_THREADS;
    else process.env.HYDROINQUIRE_DECODE_THREADS = oldThreads;
  }
}
console.log('MODIS decode pool tests passed');
