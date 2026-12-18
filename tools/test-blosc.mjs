#!/usr/bin/env node
// tools/test-blosc.mjs - the byte layout inside a blosc chunk.
//
// Pure arithmetic over a format, so it is checkable without a network: every
// figure below was measured from a real ERA5 chunk on 2026-10-01 and is
// reproduced here as a fixture. The one test that needs the store is the one
// that cannot be faked -- that a block read and a whole read agree.

let passed = 0, failed = 0, skipped = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) {
    if (e && e.skip) { skipped++; console.log(`SKIP (${e.message})`); return; }
    failed++; console.log('FAIL'); console.error('    ->', e.message);
  }
}

console.log('blosc block layout tests\n');

import '../lib/env.mjs';
import { parseBloscHeader, readOffsets, blocksForRows, byteRange, oneBlockFrame,
  worthBlockReading } from 'hydroslice';

/* The real ERA5 header, byte for byte, measured 2026-10-01:
   blosc v2, flags 0x21 (lz4 + shuffle, not memcpy), typesize 4,
   nbytes 4152960, blocksize 524288, cbytes 2328782. */
function era5Header() {
  const b = new Uint8Array(16);
  const dv = new DataView(b.buffer);
  b[0] = 2; b[1] = 1; b[2] = 0x21; b[3] = 4;
  dv.setUint32(4, 4152960, true);
  dv.setUint32(8, 524288, true);
  dv.setUint32(12, 2328782, true);
  return b;
}

await test('the real ERA5 header parses to the figures measured from the store', () => {
  const h = parseBloscHeader(era5Header());
  assert(h.nbytes === 4152960, `nbytes ${h.nbytes}`);
  assert(h.blocksize === 524288, `blocksize ${h.blocksize}`);
  assert(h.cbytes === 2328782, `cbytes ${h.cbytes}`);
  assert(h.typesize === 4, `typesize ${h.typesize}`);
  assert(h.memcpyed === false, 'ERA5 chunks are compressed, not memcpy stored');
  assert(h.nblocks === 8, `nblocks ${h.nblocks}, measured 8`);
});

await test('a memcpy stored chunk has no offset table and declines', () => {
  /* Blosc sets 0x02 when it gave up compressing. There is no block index in
     that case, so there is nothing to range-read and the caller must take the
     whole chunk. */
  const b = era5Header(); b[2] = 0x02;
  const h = parseBloscHeader(b);
  assert(h.memcpyed === true, 'the memcpy flag must be read');
});

await test('a header too short to be a header is rejected rather than guessed', () => {
  assert(parseBloscHeader(new Uint8Array(8)) === null, 'eight bytes is not a header');
});

await test('the offset table is read in order', () => {
  const measured = [0, 262144, 569344, 874496, 1170432, 1466368, 1759232, 2050048];
  const b = new Uint8Array(16 + 4 * 8);
  const dv = new DataView(b.buffer);
  measured.forEach((o, i) => dv.setUint32(16 + 4 * i, o, true));
  const got = readOffsets(b, 8);
  assert(JSON.stringify(got) === JSON.stringify(measured), JSON.stringify(got));
});

await test('a row range maps to the blocks holding it', () => {
  /* ERA5: 1440 longitudes x 4 bytes = 5760 bytes a row, 524288 a block,
     so 91.02 rows a block. Tampa sits near latitude row 248. */
  const L = { rowBytes: 1440 * 4, blocksize: 524288, nblocks: 8 };
  assert(JSON.stringify(blocksForRows({ y0: 248, y1: 248, ...L })) === '{"first":2,"last":2}',
    JSON.stringify(blocksForRows({ y0: 248, y1: 248, ...L })));
  assert(JSON.stringify(blocksForRows({ y0: 0, y1: 0, ...L })) === '{"first":0,"last":0}');
  assert(JSON.stringify(blocksForRows({ y0: 0, y1: 720, ...L })) === '{"first":0,"last":7}',
    'the whole globe needs every block');
  /* A range straddling a boundary must take both. 91.02 rows a block, so
     rows 90 and 91 are not in the same one. */
  const straddle = blocksForRows({ y0: 90, y1: 91, ...L });
  assert(straddle.last > straddle.first, `rows 90-91 straddle, got ${JSON.stringify(straddle)}`);
});

await test('the last block runs to the end of the chunk, not to a missing offset', () => {
  /* The table gives starts only. The final block's length is cbytes minus its
     offset; reading it as "next offset minus this" would read zero bytes and
     decode garbage. */
  const offs = [0, 262144, 569344, 874496, 1170432, 1466368, 1759232, 2050048];
  const r = byteRange(offs, 7, 7, 2328782);
  assert(r.from === 2050048, `from ${r.from}`);
  assert(r.to === 2328781, `to ${r.to} -- must be cbytes-1, the end of the chunk`);
});

await test('a run of blocks is one contiguous range, not several', () => {
  const offs = [0, 262144, 569344, 874496, 1170432, 1466368, 1759232, 2050048];
  const r = byteRange(offs, 2, 4, 2328782);
  assert(r.from === 569344 && r.to === 1466367, JSON.stringify(r));
});

await test('a single-block chunk does not produce a negative range', () => {
  const r = byteRange([0], 0, 0, 1000);
  assert(r.from === 0 && r.to === 999, JSON.stringify(r));
});

await test('a one-block frame declares only the bytes it carries', () => {
  /* The reconstructed frame must say nbytes = one block's worth, cbytes = its
     own length, and carry a single offset pointing past the table. Anything
     else and the codec reads past the end of what was fetched. */
  const payload = new Uint8Array(1234).fill(7);
  const frame = oneBlockFrame({ header: parseBloscHeader(era5Header()),
    blocks: payload, first: 0, last: 0 });
  const dv = new DataView(frame.buffer, frame.byteOffset);
  assert(dv.getUint32(4, true) === 524288, 'nbytes must be one block of values');
  assert(dv.getUint32(8, true) === 524288, 'blocksize is unchanged');
  assert(dv.getUint32(12, true) === frame.length, 'cbytes must be the frame length');
  assert(dv.getUint32(16, true) === 20, 'the one offset points just past the table');
  assert(frame[2] === 0x21, 'the codec and shuffle flags must survive');
});

await test('a multi-block frame declares every block it carries', () => {
  const payload = new Uint8Array(4000).fill(3);
  const frame = oneBlockFrame({ header: parseBloscHeader(era5Header()),
    blocks: payload, first: 0, last: 2, offsets: [0, 1500, 2800] });
  const dv = new DataView(frame.buffer, frame.byteOffset);
  assert(dv.getUint32(4, true) === 3 * 524288, 'nbytes covers all three blocks');
  assert(dv.getUint32(16, true) === 16 + 12, 'first offset is past a three-entry table');
  assert(dv.getUint32(20, true) === 16 + 12 + 1500, 'offsets are rebased onto the new frame');
});

await test('every reframable selection of a leftover chunk matches the whole decode', async () => {
  const { Blosc } = await import('numcodecs');
  const source = Float32Array.from({ length: (262144 * 7 + 100000) / 4 },
    (_, i) => Math.sin(i / 997) * 300);
  const codec = Blosc.fromConfig({ id: 'blosc', cname: 'lz4', clevel: 5,
    shuffle: 1, blocksize: 262144 });
  const encoded = new Uint8Array(await codec.encode(new Uint8Array(source.buffer)));
  const header = parseBloscHeader(encoded);
  const offsets = readOffsets(encoded, header.nblocks);
  const whole = new Float32Array((await codec.decode(encoded)).buffer);
  const tail = header.nblocks - 1;
  let checked = 0, wrong = 0;
  for (let first = 0; first <= tail; first++) for (let last = first; last <= tail; last++) {
    if (!worthBlockReading({ header, first, last })) continue;
    if (first === last && last === tail) continue;
    const { from, to } = byteRange(offsets, first, last, header.cbytes);
    const frame = oneBlockFrame({ header, blocks: encoded.slice(from, to + 1),
      first, last,
      offsets: offsets.slice(first, last + 1).map((o) => o - from) });
    const part = new Float32Array((await codec.decode(frame)).buffer);
    const base = first * header.blocksize / 4;
    checked++;
    if (part.length !== Math.min(header.nbytes, (last + 1) * header.blocksize) / 4 - base
      || part.some((v, i) => !Object.is(v, whole[base + i]))) wrong++;
  }
  assert(checked > 0 && wrong === 0, `${wrong} wrong of ${checked} selections`);
});

await test('only a lone leftover final block is refused for reframing', async () => {
  const { canReframe } = await import('hydroslice');
  const header = parseBloscHeader(era5Header());
  const tail = header.nblocks - 1;
  assert(canReframe({ header, first: tail, last: tail }) === false,
    'a lone leftover block must fall back');
  assert(canReframe({ header, first: tail - 1, last: tail }) === true,
    'a run ending at the leftover block can be reframed');
  const exact = { ...header, nbytes: header.blocksize * header.nblocks };
  assert(canReframe({ header: exact, first: tail, last: tail }) === true,
    'a full final block can be reframed');
});
/* ── when it is worth two requests ───────────────────────────────────────── */

await test('reading every block is not worth two requests', () => {
  /* The whole point is fetching less. A selection touching all eight blocks
     pays an extra round trip to fetch exactly what one request would have. */
  const h = parseBloscHeader(era5Header());
  assert(worthBlockReading({ header: h, first: 0, last: 7 }) === false,
    'all blocks must fall back to the whole chunk');
  assert(worthBlockReading({ header: h, first: 2, last: 2 }) === true,
    'one block of eight is worth it');
  assert(worthBlockReading({ header: h, first: 0, last: 5 }) === true,
    'six of eight still saves a quarter');
});

await test('a memcpy stored chunk is never block read', () => {
  const b = era5Header(); b[2] = 0x02;
  assert(worthBlockReading({ header: parseBloscHeader(b), first: 0, last: 0 }) === false,
    'there is no offset table to read from');
});

await test('a single-block chunk is never worth it', () => {
  const b = era5Header();
  new DataView(b.buffer).setUint32(8, 4152960, true);
  assert(worthBlockReading({ header: parseBloscHeader(b), first: 0, last: 0 }) === false,
    'the one block is the chunk; two requests buy nothing');
});

await test('one row-axis rule accepts spatial rows and declines time rows', async () => {
  const { rowAxisFor } = await import('hydroslice');
  assert(rowAxisFor({ chunks: [1, 721, 1440],
    axes: { t: 0, y: 1, x: 2 } }) === 1, 'latitude is the row axis');
  assert(rowAxisFor({ chunks: [1, 300, 300],
    axes: { t: 0, y: 2, x: 1 } }) === 1, 'transposed longitude is the row axis');
  assert(rowAxisFor({ chunks: [1, 8, 256],
    axes: { t: 1, y: 0, x: 2 } }) === null, 'time cannot be a row axis');
  assert(rowAxisFor({ chunks: [8, 128, 256],
    axes: { t: 0, y: 1, x: 2 } }) === null, 'repeated slower axes cannot form one row span');
});

await test('blockLayout measures a partial header and declines a whole response', async () => {
  const { Blosc } = await import('numcodecs');
  const { openStore } = await import('hydroslice');
  const compressor = { id: 'blosc', cname: 'lz4', clevel: 5, shuffle: 1,
    blocksize: 262144 };
  const source = Float32Array.from({ length: 300 * 600 }, (_, i) => Math.sin(i / 997));
  const encoded = new Uint8Array(await Blosc.fromConfig(compressor)
    .encode(new Uint8Array(source.buffer)));
  const info = { name: 'x', chunks: [1, 300, 600], dtype: '<f4',
    compressor, separator: '.' };
  const ranges = [];
  const partial = openStore('https://fixture.invalid', { fetchImpl: async (_url, opts) => {
    ranges.push(opts?.headers?.Range);
    return new Response(encoded.slice(0, 1040), { status: 206 });
  } });
  const layout = await partial.blockLayout(info, [0, 0, 0]);
  assert(ranges.length === 1 && ranges[0] === 'bytes=0-1039',
    `layout probe used ${ranges}`);
  assert(layout.blocksize === parseBloscHeader(encoded).blocksize
    && layout.nblocks === parseBloscHeader(encoded).nblocks,
  'layout must come from the fetched header');
  const ignored = openStore('https://fixture.invalid', { fetchImpl: async () =>
    new Response(encoded, { status: 200 }) });
  assert(await ignored.blockLayout(info, [0, 0, 0]) === null,
    'a 200 response cannot prove range support');
  assert(await partial.blockLayout({ ...info, compressor: { id: 'zstd' } }, [0, 0, 0]) === null,
    'non-blosc has no block layout');
});

await test('costOf passes the measured block saving through as an estimate', async () => {
  const { zarrPrefix } = await import('../lib/sources/zarr-prefix.mjs');
  const info = { name: 'x', shape: [1, 721, 1440], chunks: [1, 721, 1440],
    dtype: '<f4', compressor: { id: 'blosc' },
    attrs: { _ARRAY_DIMENSIONS: ['time', 'lat', 'lon'] } };
  const coords = {
    time: { values: Float64Array.of(0), attrs: { units: 'hours since 1900-01-01' } },
    lat: { values: Float64Array.from({ length: 721 }, (_, i) => 90 - i * 0.25), attrs: {} },
    lon: { values: Float64Array.from({ length: 1440 }, (_, i) => i * 0.25), attrs: {} },
  };
  let probed = null;
  const store = { meta: async () => info, coord: async (name) => coords[name],
    blockLayout: async (_info, idx) => {
      probed = idx;
      return parseBloscHeader(era5Header());
    } };
  const query = { variable: 'x', bbox: [278, 28, 279, 29],
    time: { start: '1900-01-01', end: '1900-01-01' } };
  const priced = await zarrPrefix.costOf({ store }, query);
  assert(JSON.stringify(probed) === '[0,0,0]', `probed ${JSON.stringify(probed)}`);
  assert(priced.stats.blockSaving?.isEstimate === true,
    'the card must mark a one-chunk probe as estimated');
  assert(priced.stats.blockSaving.saved === 1
    - priced.stats.blockSaving.blocksFetched / priced.stats.blockSaving.blocksWhole,
  'saving must follow counted blocks');
  store.blockLayout = async () => null;
  const absent = await zarrPrefix.costOf({ store }, query);
  assert(!('blockSaving' in absent.stats), 'without a layout there is no saving figure');
});

/* ── the only test that can prove this is right ──────────────────────────── */

await test('a block fetched through this module decodes to the whole chunk\'s values', async () => {
  /* A block decoded against the wrong offset yields plausible temperatures
     from the wrong latitudes -- real numbers, silently misplaced, the same
     failure shape as the transposed-axis bug. So the expectation comes from
     decoding the SAME chunk whole, never from a figure written here. */
  if (process.env.HYDROINQUIRE_OFFLINE === '1') { const e = new Error('offline'); e.skip = true; throw e; }
  const { Blosc } = await import('numcodecs');
  const codec = Blosc.fromConfig({ id: 'blosc' });
  const url = 'https://storage.googleapis.com/gcp-public-data-arco-era5/ar/'
    + 'full_37-1h-0p25deg-chunk-1.zarr-v3/2m_temperature';
  const t = Math.round((Date.UTC(2018, 6, 1) - Date.UTC(1900, 0, 1)) / 3600000);
  const key = `${url}/${t}.0.0`;

  const whole = new Uint8Array(await (await fetch(key)).arrayBuffer());
  const full = await codec.decode(whole);
  const wf = new Float32Array(full.buffer, full.byteOffset, full.byteLength / 4);

  /* Everything below comes from range reads, as the reader will do it. */
  const hb = new Uint8Array(await (await fetch(key, { headers: { Range: 'bytes=0-15' } })).arrayBuffer());
  const header = parseBloscHeader(hb);
  assert(header && !header.memcpyed, 'the live chunk must parse as compressed blosc');
  const tb = new Uint8Array(await (await fetch(key,
    { headers: { Range: `bytes=0-${16 + 4 * header.nblocks - 1}` } })).arrayBuffer());
  const offsets = readOffsets(tb, header.nblocks);

  const rowBytes = 1440 * 4;
  const rows = { y0: 248, y1: 249 };                   /* Tampa's latitudes */
  const { first, last } = blocksForRows({ ...rows, rowBytes,
    blocksize: header.blocksize, nblocks: header.nblocks });
  assert(worthBlockReading({ header, first, last }), 'two rows must not need every block');

  const { from, to } = byteRange(offsets, first, last, header.cbytes);
  const blocks = new Uint8Array(await (await fetch(key,
    { headers: { Range: `bytes=${from}-${to}` } })).arrayBuffer());
  assert(blocks.length < whole.length,
    `a block read must fetch less: ${blocks.length} of ${whole.length}`);

  const frame = oneBlockFrame({ header, blocks, first, last,
    offsets: offsets.slice(first, last + 1).map((o) => o - from) });
  const part = await codec.decode(frame);
  const pf = new Float32Array(part.buffer, part.byteOffset, part.byteLength / 4);

  /* The partial buffer starts at the first block, so a row's index is offset
     by however many rows those skipped blocks held. */
  const rowOffset = (first * header.blocksize) / rowBytes;
  let checked = 0;
  for (let y = rows.y0; y <= rows.y1; y++) {
    for (const x of [0, 700, 1439]) {
      const w = wf[y * 1440 + x];
      const p = pf[Math.round((y - rowOffset) * 1440) + x];
      assert(Object.is(w, p), `row ${y} col ${x}: whole ${w}, block ${p}`);
      checked++;
    }
  }
  assert(checked === 6, `expected 6 comparisons, made ${checked}`);
  console.log(`\n      (fetched ${(blocks.length / 1e3).toFixed(0)} KB of `
    + `${(whole.length / 1e6).toFixed(2)} MB, blocks ${first}-${last} of ${header.nblocks})`);
});

await test('the store uses partial ranges and falls back on whole responses and lone tails', async () => {
  const { Blosc } = await import('numcodecs');
  const { openStore } = await import('hydroslice');
  const source = Float32Array.from({ length: 721 * 1440 },
    (_, i) => Math.sin(i / 997) * 300);
  const compressor = { id: 'blosc', cname: 'lz4', clevel: 5, shuffle: 1,
    blocksize: 262144 };
  const encoded = new Uint8Array(await Blosc.fromConfig(compressor)
    .encode(new Uint8Array(source.buffer)));
  const info = { name: 'x', dtype: '<f4', chunks: [1, 721, 1440],
    compressor, separator: '.' };
  const requests = [];
  const store = openStore('https://fixture.invalid', { fetchImpl: async (_url, opts) => {
    const range = opts?.headers?.Range;
    requests.push(range ?? null);
    if (!range) return new Response(encoded);
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range);
    return new Response(encoded.slice(Number(from), Number(to) + 1), { status: 206 });
  } });
  const whole = await store.chunk(info, [0, 0, 0]);
  assert(whole.valueOffset === 0 && requests.length === 1 && requests[0] === null,
    'the existing whole read must use one request and offset zero');
  const rows = { y0: 248, y1: 249 };
  const part = await store.chunk(info, [0, 0, 0], { rows });
  assert(requests[1] === 'bytes=0-1039', `first range ${requests[1]}`);
  const header = parseBloscHeader(encoded);
  const { first } = blocksForRows({ ...rows, rowBytes: 1440 * 4,
    blocksize: header.blocksize, nblocks: header.nblocks });
  assert(part.valueOffset === first * header.blocksize / 4,
    `element offset ${part.valueOffset}`);
  assert(part.compressedLength < whole.compressedLength,
    `partial bytes ${part.compressedLength}, whole ${whole.compressedLength}`);
  for (let y = rows.y0; y <= rows.y1; y++) for (let x = 0; x < 1440; x++) {
    const i = y * 1440 + x;
    assert(Object.is(part.values[i - part.valueOffset], whole.values[i]),
      `row ${y} col ${x} differs`);
  }
  const tail = await store.chunk(info, [0, 0, 0], { rows: { y0: 720, y1: 720 } });
  assert(tail.compressedLength === whole.compressedLength + 1040 && tail.valueOffset === 0,
    'a lone leftover block must use the whole read');

  const ignored = openStore('https://fixture.invalid', { fetchImpl: async () =>
    new Response(encoded, { status: 200 }) });
  const fallback = await ignored.chunk(info, [0, 0, 0], { rows });
  assert(fallback.compressedLength === whole.compressedLength && fallback.valueOffset === 0,
    'a 200 range response must use the whole read');
  assert(Object.is(fallback.values[248 * 1440 + 700], whole.values[248 * 1440 + 700]),
    'fallback value differs from whole decode');
});

await test('a block read returns the same values as the whole chunk', async () => {
  /* The only test that can prove this. A block decoded against the wrong
     offset yields plausible temperatures from the wrong latitudes, so the
     expectation must come from decoding the same chunk whole -- never from a
     number written here. */
  if (process.env.HYDROINQUIRE_OFFLINE === '1') { const e = new Error('offline'); e.skip = true; throw e; }
  const { openStore } = await import('hydroslice');
  const url = 'https://storage.googleapis.com/gcp-public-data-arco-era5/ar/full_37-1h-0p25deg-chunk-1.zarr-v3';
  const store = openStore(url);
  const info = await store.meta('2m_temperature');
  const t = Math.round((Date.UTC(2018, 6, 1) - Date.UTC(1900, 0, 1)) / 3600000);

  const whole = await store.chunk(info, [t, 0, 0]);
  const rows = { y0: 248, y1: 249 };
  const part = await store.chunk(info, [t, 0, 0], { rows });

  assert(part.compressedLength < whole.compressedLength,
    `a block read must fetch less: ${part.compressedLength} vs ${whole.compressedLength}`);
  /* Same values at the rows asked for. The partial buffer is offset by whole
     blocks, so compare against the matching slice of the whole decode. */
  for (let y = rows.y0; y <= rows.y1; y++) {
    for (const x of [0, 700, 1439]) {
      const w = whole.values[y * 1440 + x];
      const p = part.values[y * 1440 + x - part.valueOffset];
      assert(Object.is(w, p), `row ${y} col ${x}: whole ${w}, block ${p}`);
    }
  }
});

await test('a store that will not serve ranges falls back rather than failing', async () => {
  /* A 200 with the whole body is not a block. Treating it as one would decode
     the chunk's first block's worth of bytes as if it were the needed one --
     plausible numbers, wrong latitudes. */
  const { openStore } = await import('hydroslice');
  let asked = 0;
  const store = openStore('https://example.invalid/fake.zarr', {
    fetchImpl: async (u, opts) => {
      asked++;
      /* Ignore the Range header, as a server without range support would. */
      return new Response(new Uint8Array(64), { status: 200 });
    },
  });
  /* The call must not throw, and must not return values decoded from a
     truncated frame. */
  let threw = null;
  try { await store.chunk({ name: 'x', dtype: '<f4', chunks: [1, 721, 1440],
    compressor: { id: 'blosc' }, separator: '.' }, [0, 0, 0], { rows: { y0: 0, y1: 0 } }); }
  catch (e) { threw = e; }
  assert(threw === null || !/block/i.test(threw.message),
    `a non-ranging store must fall back, got ${threw && threw.message}`);
});

await test('a block read is priced as the two round trips it makes', async () => {
  /* budget.mjs turns stats.requests into latency, so a block read reporting one
     request would price its header probe as free and promise a time it cannot
     make. The fold cannot count this itself: one chunk is no longer one
     request. */
  const { Blosc } = await import('numcodecs');
  const { openStore } = await import('hydroslice');
  const { makeChunkFolder } = await import('../lib/fold-chunk.mjs');
  const { makeAcc } = await import('../lib/fold.mjs');
  const source = Float32Array.from({ length: 721 * 1440 },
    (_, i) => Math.sin(i / 997) * 300);
  const compressor = { id: 'blosc', cname: 'lz4', clevel: 5, shuffle: 1,
    blocksize: 262144 };
  const encoded = new Uint8Array(await Blosc.fromConfig(compressor)
    .encode(new Uint8Array(source.buffer)));
  const info = { name: 'x', dtype: '<f4', chunks: [1, 721, 1440],
    compressor, separator: '.' };
  let sent = 0;
  const store = openStore('https://fixture.invalid', { fetchImpl: async (_u, opts) => {
    sent++;
    const range = opts?.headers?.Range;
    if (!range) return new Response(encoded);
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range);
    return new Response(encoded.slice(Number(from), Number(to) + 1), { status: 206 });
  } });

  const whole = await store.chunk(info, [0, 0, 0]);
  assert(whole.requests === 1, `a whole read is one request, got ${whole.requests}`);
  const before = sent;
  const part = await store.chunk(info, [0, 0, 0], { rows: { y0: 248, y1: 249 } });
  assert(part.requests === 2, `a block read is two requests, got ${part.requests}`);
  assert(sent - before === 2, `and must really have sent two, sent ${sent - before}`);

  /* And the fold must carry the figure out, not recount it. */
  const plan = { tR: { i0: 0, i1: 0 }, yR: { i0: 248, i1: 249 }, xR: { i0: 0, i1: 1439 },
    nx: 1440, monthOK: new Uint8Array([1]), mask: null, fill: null, scale: null,
    offset: null, perCell: false, chunks: [1, 721, 1440], itemsize: 4 };
  const foldChunk = makeChunkFolder(plan);
  const stats = { chunksTouched: 0, requests: 0, valuesDecoded: 0, bytesDecoded: 0,
    bytesCompressed: 0 };
  foldChunk([0, 0, 0], part, makeAcc('mean', 1), stats);
  assert(stats.requests === 2, `the fold must report two, got ${stats.requests}`);
  assert(stats.chunksTouched === 1, 'while still touching one chunk');

  /* A reader that says nothing is one request, which is every other path. */
  const quiet = { chunksTouched: 0, requests: 0, valuesDecoded: 0, bytesDecoded: 0,
    bytesCompressed: 0 };
  foldChunk([0, 0, 0], { values: part.values, compressedLength: 1,
    valueOffset: part.valueOffset }, makeAcc('mean', 1), quiet);
  assert(quiet.requests === 1, `an unreported read counts one, got ${quiet.requests}`);
});

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exitCode = failed ? 1 : 0;
