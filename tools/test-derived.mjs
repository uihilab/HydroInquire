#!/usr/bin/env node
// tools/test-derived.mjs - a variable made of two others, and its arithmetic.
import { DERIVED, isDerived, componentsOf, magnitudeInto, sameGeometry,
  scaledValues, combineChunk, combineChunks, recipeFor,
  vapourPressureFromSpfh, saturationVapourPressure,
  dewpointFromVapourPressure, heatIndexK, windChillK } from '../lib/derived.mjs';
import { makeChunkFolder } from '../lib/fold-chunk.mjs';
import { makeAcc, finish } from '../lib/fold.mjs';
import { rawMissingValues } from '../lib/missing-values.mjs';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

console.log('derived variable tests\n');

test('wind speed is made of both components, in a fixed order', () => {
  assert(isDerived('WIND'), 'WIND must be derived');
  assert(!isDerived('UGRD'), 'a component is not itself derived');
  assert(!isDerived('TMP'), 'an ordinary variable is not derived');
  const c = componentsOf('WIND');
  assert(Array.isArray(c) && c.length === 2, `two components: ${JSON.stringify(c)}`);
  assert(c[0] === 'UGRD' && c[1] === 'VGRD',
    `the order is fixed so a cached read cannot swap them: ${JSON.stringify(c)}`);
  assert(componentsOf('TMP') === null, 'an ordinary variable has no components');
  assert(DERIVED.WIND.units === 'm s-1', 'the unit must be declared, not guessed');
});

test('the magnitude is the hypotenuse, and never negative', () => {
  const out = new Float64Array(4);
  magnitudeInto(out, Float64Array.from([3, -3, 0, -3]),
    Float64Array.from([4, 4, 0, -4]));
  /* A westward-southward wind has a positive speed: the whole point of the
     magnitude is that it does not carry the sign either component does. */
  assert(Math.abs(out[0] - 5) < 1e-12, `3,4 -> 5, got ${out[0]}`);
  assert(Math.abs(out[1] - 5) < 1e-12, `-3,4 -> 5, got ${out[1]}`);
  assert(out[2] === 0, `0,0 -> 0, got ${out[2]}`);
  assert(Math.abs(out[3] - 5) < 1e-12, `-3,-4 -> 5, got ${out[3]}`);
});

test('a missing component stays missing rather than becoming the other one', () => {
  /* ERA5's fill_value is NaN on both arrays. If sqrt(NaN² + v²) came back as
     |v| the fold would accept it as a reading, and a cell with no u wind
     would report the v wind as the speed. */
  const out = new Float64Array(3);
  magnitudeInto(out, Float64Array.from([NaN, 3, NaN]),
    Float64Array.from([4, NaN, NaN]));
  assert(Number.isNaN(out[0]), `NaN,4 must stay NaN, got ${out[0]}`);
  assert(Number.isNaN(out[1]), `3,NaN must stay NaN, got ${out[1]}`);
  assert(Number.isNaN(out[2]), `NaN,NaN must stay NaN, got ${out[2]}`);
});

test('mismatched buffer lengths are refused rather than truncated', () => {
  let threw = null;
  try {
    magnitudeInto(new Float64Array(2), Float64Array.from([1, 2]),
      Float64Array.from([1]));
  } catch (e) { threw = e; }
  assert(threw, 'combining buffers of different lengths must throw');
  assert(/length/i.test(threw.message), `and say why: ${threw.message}`);
});

test('identical geometry passes', () => {
  const a = { chunks: [1, 721, 1440], shape: [1323648, 721, 1440], dtype: '<f4',
    attrs: { _ARRAY_DIMENSIONS: ['time', 'latitude', 'longitude'] } };
  const r = sameGeometry(a, { ...a });
  assert(r.ok, `measured identical on the live store: ${r.why}`);
});

test('any geometry difference is refused, naming what differed', () => {
  const base = { chunks: [1, 721, 1440], shape: [1323648, 721, 1440], dtype: '<f4',
    attrs: { _ARRAY_DIMENSIONS: ['time', 'latitude', 'longitude'] } };
  const cases = [
    [{ ...base, chunks: [1, 721, 720] }, /chunk/i],
    [{ ...base, shape: [1323648, 721, 720] }, /shape/i],
    [{ ...base, attrs: { _ARRAY_DIMENSIONS: ['time', 'longitude', 'latitude'] } }, /dimension/i],
  ];
  for (const [other, pattern] of cases) {
    const r = sameGeometry(base, other);
    assert(!r.ok, `must refuse ${JSON.stringify(other.chunks)}/${JSON.stringify(other.shape)}`);
    assert(pattern.test(r.why), `the reason must name the mismatch: ${r.why}`);
  }
});

test('two component chunks combine into one chunk of magnitudes', () => {
  /* Shared by the inline reader AND the decode worker. Both call this, so the
     threaded and serial paths cannot disagree about what the number means --
     measured identical on the live store: 5.0973 m s-1 either way. */
  const a = { values: Float64Array.from([3, -3, 0]), compressedLength: 100,
    requests: 1, valueOffset: 64 };
  const b = { values: Float64Array.from([4, 4, 0]), compressedLength: 140, requests: 1 };
  const info = { attrs: {} };
  const out = combineChunk(a, b, info, info);
  assert(Math.abs(out.values[0] - 5) < 1e-12, `3,4 -> 5: ${out.values[0]}`);
  assert(Math.abs(out.values[1] - 5) < 1e-12, `-3,4 -> 5: ${out.values[1]}`);
  /* With a block read the buffer is a row window out of the chunk and
     foldChunk subtracts this to index it. Zeroing it reads the magnitude from
     the wrong cells. */
  assert(out.valueOffset === 64, `valueOffset must survive: ${out.valueOffset}`);
  /* Both reads are charged: the bytes were fetched and decoded whatever the
     fold does with them. */
  assert(out.compressedLength === 240, `both reads charged: ${out.compressedLength}`);
  assert(out.requests === 2, `both requests charged: ${out.requests}`);
});

test('each component is scaled by its OWN factors before combining', () => {
  /* An int16 store encodes scale and offset per variable. Applying one
     component's scale to both -- or combining raw integers -- scales the
     magnitude wrong by a factor nothing downstream can detect. */
  const u = { values: Int16Array.from([30]) };          // x0.1 -> 3
  const v = { values: Int16Array.from([2]) };           // x2.0 -> 4
  const out = combineChunk(u, v,
    { attrs: { scale_factor: 0.1 } }, { attrs: { scale_factor: 2 } });
  assert(Math.abs(out.values[0] - 5) < 1e-12,
    `3 and 4 must give 5, got ${out.values[0]}`);
  /* And a fill in either component is missing, not zero. */
  const f = combineChunk({ values: Float64Array.from([-999]) },
    { values: Float64Array.from([4]) },
    { fill_value: -999, attrs: {} }, { attrs: {} });
  assert(Number.isNaN(f.values[0]), `a filled cell must stay missing: ${f.values[0]}`);
});

test('scaledValues leaves an unscaled array alone', () => {
  const out = scaledValues({ values: Float64Array.from([1.5, -2.5]) }, { attrs: {} });
  assert(out[0] === 1.5 && out[1] === -2.5, `unchanged: ${out}`);
});

test('a CF _FillValue is skipped before scaling in the shared chunk fold', () => {
  for (const [info, values] of [
    [{ fillValue: null, attrs: { _FillValue: -32767, scale_factor: 0.1 } },
      [2900, -32767, 3000]],
    [{ fillValue: null, attrs: { missing_value: [-32767], scale_factor: 0.1 } },
      [2900, -32767, 3000]],
    [{ fillValue: 0, attrs: { scale_factor: 0.1 } }, [2900, 0, 3000]],
  ]) {
    const plan = { tR: { i0: 0, i1: 0 }, yR: { i0: 0, i1: 0 },
      xR: { i0: 0, i1: 2 }, nx: 3, monthOK: new Uint8Array([1]),
      mask: null, fill: rawMissingValues(info), scale: info.attrs.scale_factor,
      offset: null, perCell: false, chunks: [1, 1, 3], itemsize: 2 };
    const acc = makeAcc('mean', 1);
    const stats = { chunksTouched: 0, requests: 0, valuesDecoded: 0,
      bytesDecoded: 0, bytesCompressed: 0 };
    makeChunkFolder(plan)([0, 0, 0],
      { values: Int16Array.from(values), compressedLength: 6 }, acc, stats);
    assert(acc.count[0] === 2, `count ${acc.count[0]} for ${JSON.stringify(info)}`);
    assert(finish(acc)[0] === 295, `mean ${finish(acc)[0]} for ${JSON.stringify(info)}`);
  }
});

test('scaledValues skips CF _FillValue and missing_value before scaling', () => {
  for (const attrs of [{ _FillValue: -32767, scale_factor: 0.1 },
    { _FillValue: [-32767], scale_factor: 0.1 },
    { missing_value: [-32767], scale_factor: 0.1 }]) {
    const out = scaledValues({ values: Int16Array.from([2900, -32767, 3000]) },
      { fillValue: null, attrs });
    assert(out[0] === 290 && Number.isNaN(out[1]) && out[2] === 300,
      `scaled ${out} with ${JSON.stringify(attrs)}`);
  }
});

test('both CF missing markers are recognized when they differ', () => {
  const info = { fillValue: null,
    attrs: { _FillValue: -32767, missing_value: -9999, scale_factor: 0.1 } };
  const out = scaledValues({ values: Int16Array.from([2900, -32767, -9999, 3000]) }, info);
  assert(out[0] === 290 && Number.isNaN(out[1]) && Number.isNaN(out[2]) && out[3] === 300,
    `scaled ${out}`);
});

test('scaledValues still skips a numeric Zarr fill_value of zero', () => {
  const out = scaledValues({ values: Int16Array.from([0, 2900]) },
    { fillValue: 0, attrs: { scale_factor: 0.1 } });
  assert(Number.isNaN(out[0]) && out[1] === 290, `scaled ${out}`);
});

test('heat index and wind chill match published chart values and domain limits', () => {
  const k = f => (f - 32) * 5 / 9 + 273.15;
  const f = t => (t - 273.15) * 9 / 5 + 32;
  assert(Math.abs(f(heatIndexK(k(90), 50)) - 95) < 1, '90 F, 50%');
  assert(Math.abs(f(heatIndexK(k(100), 40)) - 109) < 1, '100 F, 40%');
  assert(Math.abs(f(heatIndexK(k(70), 50)) - 70) < 1, 'simple form at 70 F');
  assert(Math.abs(f(heatIndexK(k(70), 50)) - 69.05) < 0.01,
    '70 F, 50% returns the 69.05 F simple form');
  assert(Number.isFinite(heatIndexK(k(20), 50)), 'heat index at 20 F');
  assert(Math.abs(f(heatIndexK(k(20), 50)) - 14.05) < 0.01, 'simple form at 20 F');
  assert(Math.abs(f(windChillK(k(0), 15 * 0.44704)) + 19) < 1, '0 F, 15 mph');
  assert(Math.abs(f(windChillK(k(30), 10 * 0.44704)) - 21) < 1, '30 F, 10 mph');
  assert(windChillK(k(70), 20 * 0.44704) === k(70), 'warm wind chill is air temperature');
  assert(windChillK(k(20), 2 * 0.44704) === k(20), 'calm wind chill is air temperature');
});

test('humidity recipes agree and propagate missing inputs', () => {
  const calc = (id, index, values) => {
    const out = new Float64Array(1);
    DERIVED[id].recipes[index].compute(out, values.map(v => Float64Array.of(v)));
    return out[0];
  };
  assert(calc('RH', 0, [293.15, 293.15]) === 100, 'saturated air');
  assert(calc('RH', 0, [293.15, 294.15]) === 100, 'supersaturation clamped');
  assert(Number.isFinite(calc('RH', 0, [263.15, 260.15])), 'below-freezing water curve');
  assert(Math.abs(calc('RH', 1, [293.15, 0.0087, 101325]) - 60) < 1, 'specific humidity route');
  const e = vapourPressureFromSpfh(0.0087, 101325);
  const td = dewpointFromVapourPressure(e);
  assert(Math.abs(saturationVapourPressure(td) / e - 1) < 1e-6, 'Bolton round trip');
  const q = calc('SPFH', 0, [td, 101325]);
  assert(Math.abs(calc('RH', 0, [293.15, td]) - calc('RH', 1, [293.15, q, 101325])) < 0.1,
    'dew point and specific humidity routes agree');
  for (const [id, entry] of Object.entries(DERIVED)) {
    for (const [index, recipe] of entry.recipes.entries()) {
      for (let missing = 0; missing < recipe.from.length; missing++) {
        const values = recipe.from.map((name, i) => i === missing ? NaN
          : name === 'PRES' ? 101325 : name === 'SPFH' ? 0.0087
            : name === 'RH' ? 50 : name === 'UGRD' || name === 'VGRD' ? 4 : 293.15);
        assert(Number.isNaN(calc(id, index, values)), `${id} recipe ${index} input ${missing}`);
      }
    }
  }
});

test('recipes select stored inputs and combine all chunk costs', () => {
  assert(recipeFor('RH', new Set(['TMP', 'DPT', 'UGRD']))?.index === 0, 'dew point preferred');
  assert(recipeFor('RH', new Set(['TMP', 'SPFH', 'PRES']))?.index === 1, 'specific humidity fallback');
  assert(recipeFor('RH', new Set(['TMP'])) === null, 'incomplete inputs refused');
  const chunks = [293.15, 0.0087, 101325].map(v =>
    ({ values: Float64Array.of(v), compressedLength: 10, requests: 1 }));
  const out = combineChunks(chunks, chunks.map(() => ({ attrs: {} })), { id: 'RH', recipe: 1 });
  assert(Math.abs(out.values[0] - 60) < 1, 'three inputs combined');
  assert(out.compressedLength === 30 && out.requests === 3, 'all inputs charged');
});

/* The estimate counts every input's chunks (two for wind speed, three for wind
   chill), so the read must too. It counted one per time step: the 2026-12-02
   cost benchmark had 17 derived queries measuring half or a third of the
   estimated chunks while their bytes agreed. */
test('a combined chunk counts every input chunk it was made from', () => {
  const chunks = [3, 4].map(v =>
    ({ values: Float32Array.of(v), compressedLength: 10, requests: 2 }));
  const out = combineChunks(chunks, chunks.map(() => ({ attrs: {} })), { id: 'WIND', recipe: 0 });
  assert(out.chunksRead === 2, `chunksRead ${out.chunksRead}`);
  const plan = { tR: { i0: 0, i1: 0 }, yR: { i0: 0, i1: 0 }, xR: { i0: 0, i1: 0 }, nx: 1,
    monthOK: new Uint8Array([1]), mask: null, fill: [], scale: null, offset: null,
    perCell: false, chunks: [1, 1, 1], itemsize: 4 };
  const stats = { chunksTouched: 0, requests: 0, valuesDecoded: 0, bytesDecoded: 0, bytesCompressed: 0 };
  const fold = makeChunkFolder(plan);
  fold([0, 0, 0], out, makeAcc('mean', 1), stats);
  assert(stats.chunksTouched === 2 && stats.requests === 4, `combined: ${JSON.stringify(stats)}`);
  fold([0, 0, 0], chunks[0], makeAcc('mean', 1), stats);
  assert(stats.chunksTouched === 3, `a plain chunk still counts one: ${stats.chunksTouched}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
