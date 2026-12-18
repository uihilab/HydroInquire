#!/usr/bin/env node
// Offline GRIB2 template 5.40 transcoding tests.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { HydroSlice } from 'hydroslice';
import { grib2File } from '../lib/sources/grib2-file.mjs';

const require = createRequire(import.meta.url);
const decodeFactory = require('@cornerstonejs/codec-openjpeg/decodewasmjs');
const fullFactory = require('@cornerstonejs/codec-openjpeg/wasmjs');
const fixture = readFileSync('tools/fixtures/rap-tmp2m-20230801-00z.grib2');
let passed = 0, failed = 0;
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error(e); }
}
function sections(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const found = new Map();
  for (let at = 16; at < bytes.length - 4;) {
    const len = view.getUint32(at);
    found.set(bytes[at + 4], bytes.subarray(at, at + len));
    at += len;
  }
  return found;
}
function signedMagnitude(value) {
  return value & 0x8000 ? -(value & 0x7fff) : value;
}
function message(parts) {
  const length = 16 + parts.reduce((n, part) => n + part.length, 0) + 4;
  const bytes = new Uint8Array(length);
  bytes.set([71, 82, 73, 66, 0, 0, 0, 2]);
  new DataView(bytes.buffer).setBigUint64(8, BigInt(length));
  let at = 16;
  for (const part of parts) { bytes.set(part, at); at += part.length; }
  bytes.set([55, 55, 55, 55], at);
  return bytes;
}

console.log('grib2 JPEG2000 tests\n');
const fullCodec = await fullFactory();

function synthetic(values, { R = 20, E = -1, D = -1, bitmap = false, nbits = 8 } = {}) {
  const source = sections(fixture);
  const s3 = Uint8Array.from(source.get(3));
  const grid = new DataView(s3.buffer);
  grid.setUint32(6, 12);
  grid.setUint32(30, 4);
  grid.setUint32(34, 3);
  const s5 = Uint8Array.from(source.get(5));
  const data = new DataView(s5.buffer);
  data.setUint32(5, values.length);
  data.setFloat32(11, R);
  data.setUint16(15, (E < 0 ? 0x8000 : 0) | Math.abs(E));
  data.setUint16(17, (D < 0 ? 0x8000 : 0) | Math.abs(D));
  s5[19] = nbits;
  let s6 = source.get(6);
  if (bitmap) {
    s6 = new Uint8Array(8);
    new DataView(s6.buffer).setUint32(0, 8);
    s6[4] = 6;
    s6[5] = 0;
    s6[6] = 0xbf;
    s6[7] = 0xe0;
  }
  let codestream = new Uint8Array(0);
  if (nbits) {
    const encoder = new fullCodec.J2KEncoder();
    encoder.setDecompositions(0);
    encoder.getDecodedBuffer({ width: values.length, height: 1,
      bitsPerSample: 8, componentCount: 1, isSigned: false }).set(values);
    encoder.encode();
    codestream = Uint8Array.from(encoder.getEncodedBuffer());
  }
  const s7 = new Uint8Array(5 + codestream.length);
  new DataView(s7.buffer).setUint32(0, s7.length);
  s7[4] = 7;
  s7.set(codestream, 5);
  return message(Array.from(source.keys()).map(n =>
    n === 3 ? s3 : n === 5 ? s5 : n === 6 ? s6 : n === 7 ? s7 : source.get(n)));
}

async function nativeValues(bytes) {
  const reader = new HydroSlice();
  await reader.read(bytes);
  const native = typeof reader.extractNative === 'function'
    ? await reader.extractNative(reader.vars[0], 0)
    : await reader._extractArrays(reader.vars[0], 0);
  return native.sliceData;
}
function localQuery(bytes) {
  const url = 'https://example.invalid/rap.grib2';
  const idx = '1:0:d=2023080100:TMP:2 m above ground:anl:\n';
  const fetchImpl = async (requested) => requested.endsWith('.idx')
    ? new Response(idx)
    : new Response(bytes, { status: 206 });
  return {
    probe: { url },
    query: { variable: 'TMP', level: '2 m above ground',
      bbox: [-105, 25, -90, 40],
      reduce: { op: 'max', over: ['time', 'lat', 'lon'] }, fetchImpl },
  };
}

await test('template 5.0 returns the identical object', async () => {
  const { transcodeJpeg2000 } = await import('../lib/sources/grib2-jpeg2000.mjs');
  const s5 = new Uint8Array(21);
  new DataView(s5.buffer).setUint32(0, 21);
  s5[4] = 5;
  const bytes = message([s5]);
  assert.equal(await transcodeJpeg2000(bytes), bytes);
});

await test('real RAP TMP field matches direct JPEG2000 values at every cell', async () => {
  const { transcodeJpeg2000 } = await import('../lib/sources/grib2-jpeg2000.mjs');
  const s = sections(fixture);
  const s5 = s.get(5), s7 = s.get(7);
  const view = new DataView(s5.buffer, s5.byteOffset, s5.byteLength);
  assert.equal(view.getUint16(9), 40);
  assert.equal(s5.length, 23);
  const count = view.getUint32(5);
  assert.equal(count, 151987);
  const R = view.getFloat32(11);
  assert.equal(R, 274.64581298828125);
  const E = signedMagnitude(view.getUint16(15));
  const D = signedMagnitude(view.getUint16(17));
  assert.equal(E, -4);
  assert.equal(D, 0);
  assert.equal(s5[19], 10);
  assert.equal(s.get(6)[5], 255);
  const s3 = s.get(3);
  const grid = new DataView(s3.buffer, s3.byteOffset);
  assert.equal(grid.getUint16(12), 30);
  assert.equal(grid.getUint32(6), count);
  const codec = await decodeFactory();
  const decoder = new codec.J2KDecoder();
  const codestream = s7.subarray(5);
  decoder.getEncodedBuffer(codestream.length).set(codestream);
  decoder.decode();
  const frame = decoder.getFrameInfo();
  assert.equal(frame.width, 451);
  assert.equal(frame.height, 337);
  assert.equal(frame.bitsPerSample, 10);
  assert.equal(frame.componentCount, 1);
  assert.equal(frame.isSigned, false);
  assert.equal(frame.width * frame.height, count);
  const raw = decoder.getDecodedBuffer();
  const X = new Uint16Array(raw.buffer, raw.byteOffset, raw.length / 2);
  assert.equal(X.length, count);
  const expected = Array.from(X, x => (R + x * 2 ** E) / 10 ** D);
  for (let i = 0; i < 5; i++)
    assert.ok(Math.abs(expected[i] - [298.46, 298.46, 298.52, 298.52, 298.52][i]) < 0.005);
  let minimum = Infinity, maximum = -Infinity;
  for (const value of expected) {
    minimum = Math.min(minimum, value);
    maximum = Math.max(maximum, value);
  }
  assert.ok(Math.abs(minimum - 274.65) < 0.005);
  assert.ok(Math.abs(maximum - 318.27) < 0.005);

  const converted = await transcodeJpeg2000(fixture);
  assert.equal(await transcodeJpeg2000(converted), converted);
  const out = sections(converted);
  assert.equal(new DataView(out.get(5).buffer, out.get(5).byteOffset).getUint16(9), 0);
  assert.equal(new DataView(converted.buffer, converted.byteOffset).getBigUint64(8), BigInt(converted.length));
  for (const number of [1, 3, 4, 6])
    assert.deepEqual(out.get(number), Uint8Array.from(s.get(number)), `section ${number} changed`);
  assert.deepEqual(out.get(5).subarray(11), Uint8Array.from(s5.subarray(11, 21)));
  const reader = new HydroSlice();
  await reader.read(converted);
  const native = typeof reader.extractNative === 'function'
    ? await reader.extractNative(reader.vars[0], 0)
    : await reader._extractArrays(reader.vars[0], 0);
  assert.equal(native.sliceData.length, count);
  for (let i = 0; i < count; i++) {
    assert.ok(Math.abs(native.sliceData[i] - expected[i]) <= 1e-4,
      `cell ${i}: ${native.sliceData[i]} vs ${expected[i]}`);
  }
});

await test('small JPEG2000 grid preserves negative E and D through HydroSlice', async () => {
  const { transcodeJpeg2000 } = await import('../lib/sources/grib2-jpeg2000.mjs');
  const X = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  const values = await nativeValues(await transcodeJpeg2000(synthetic(X)));
  assert.equal(values.length, X.length);
  for (let i = 0; i < X.length; i++)
    assert.ok(Math.abs(values[i] - (20 + X[i] / 2) * 10) < 1e-4,
      `cell ${i}: ${values[i]}`);
});

await test('bitmap expands fewer JPEG2000 packed points onto the grid', async () => {
  const { transcodeJpeg2000 } = await import('../lib/sources/grib2-jpeg2000.mjs');
  const X = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const values = await nativeValues(await transcodeJpeg2000(synthetic(X, { bitmap: true })));
  assert.equal(values.length, 12);
  const present = [0, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  for (let i = 0; i < present.length; i++)
    assert.ok(Math.abs(values[present[i]] - (20 + X[i] / 2) * 10) < 1e-4,
      `cell ${present[i]}: ${values[present[i]]}`);
  assert.ok(Number.isNaN(values[1]) && Number.isNaN(values[11]));
});

await test('zero-bit JPEG2000 field becomes a constant simple-packed field', async () => {
  const { transcodeJpeg2000 } = await import('../lib/sources/grib2-jpeg2000.mjs');
  const source = synthetic(new Uint8Array(12), { R: 276.5, E: 0, D: 0, nbits: 0 });
  const converted = await transcodeJpeg2000(source);
  assert.equal(sections(converted).get(7).length, 5);
  const values = await nativeValues(converted);
  assert.equal(values.length, 12);
  for (const value of values) assert.ok(Math.abs(value - 276.5) < 1e-4);
});

await test('decoded JPEG2000 point-count mismatch is rejected', async () => {
  const { transcodeJpeg2000 } = await import('../lib/sources/grib2-jpeg2000.mjs');
  const source = synthetic(Uint8Array.from([1, 2, 3, 4]));
  const s5 = sections(source).get(5);
  new DataView(s5.buffer, s5.byteOffset).setUint32(5, 5);
  await assert.rejects(transcodeJpeg2000(source), /decoded 4 values, expected 5/);
});

await test('GRIB2 file reader decodes the RAP fixture through its normal path', async () => {
  const { probe, query } = localQuery(fixture);
  const result = await grib2File.reduce(probe, query);
  assert.equal(result.stats.filesRead, 1);
  assert.equal(result.stats.bytesCompressed, fixture.length);
  assert.ok(result.values[0] >= 274.65 && result.values[0] <= 318.27,
    `RAP temperature ${result.values[0]}`);
});

await test('unsupported template failure names the packing template', async () => {
  const bytes = Uint8Array.from(fixture);
  const s5 = sections(bytes).get(5);
  new DataView(s5.buffer, s5.byteOffset).setUint16(9, 41);
  const { probe, query } = localQuery(bytes);
  await assert.rejects(grib2File.reduce(probe, query),
    /packed with GRIB2 data template 5\.41, which this reader cannot unpack/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
