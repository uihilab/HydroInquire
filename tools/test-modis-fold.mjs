import assert from 'node:assert/strict';
import { foldPixels } from '../lib/sources/modis-fold.mjs';

const R = 6371007.181;
const DEG = Math.PI / 180;

/* The loop in modis-stac.mjs before the fast reader. Keep this independent of
   foldPixels: it is the numerical contract, including the boundary tests. */
function reference({ transform, crop, bbox, scale, nodata, duration, lst, qc, clear }) {
  const cells = new Map();
  for (let row = 0; row < crop.height; row += 1) {
    for (let col = 0; col < crop.width; col += 1) {
      const index = row * crop.width + col;
      const raw = Number(lst[index]);
      const quality = Number(qc[index]);
      const clearMask = Number(clear[index]);
      const x = transform[2] + (crop.col + col + 0.5) * transform[0];
      const y = transform[5] + (crop.row + row + 0.5) * transform[4];
      const lat = y / R / DEG;
      const lon = x / (R * Math.cos(y / R)) / DEG;
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90)
        throw new Error('MODIS sinusoidal pixel transform produced an invalid geographic center');
      if (lon < bbox[0] || lon > bbox[2] || lat < bbox[1] || lat > bbox[3]) continue;
      const latIndex = Math.floor((lat + 90) / 0.5);
      const lonIndex = Math.floor((lon + 180) / 0.5);
      if (latIndex < 0 || latIndex >= 360 || lonIndex < 0 || lonIndex >= 720) continue;
      const key = `${latIndex}:${lonIndex}`;
      let cell = cells.get(key);
      if (!cell) {
        cell = { latIndex, lonIndex, days: Array.from({ length: duration }, () =>
          ({ sumK: 0, validPixels: 0, totalPixels: 0 })) };
        cells.set(key, cell);
      }
      const kelvin = raw * scale;
      const validLST = Number.isFinite(raw) && raw >= 7500 && raw <= 65535 && raw !== nodata;
      const goodQA = Number.isInteger(quality) && quality >= 0 && quality <= 255 && (quality & 0b11) === 0;
      const goodMask = Number.isInteger(clearMask) && clearMask >= 0 && clearMask <= 255;
      for (let day = 0; day < duration; day += 1) {
        const record = cell.days[day];
        record.totalPixels += 1;
        if (!validLST || !goodQA || !goodMask || (clearMask & (1 << day)) === 0) continue;
        record.sumK += kelvin;
        record.validPixels += 1;
      }
    }
  }
  return [...cells.values()];
}

function unpack(result, duration) {
  assert.ok(result.latIndices instanceof Uint16Array);
  assert.ok(result.lonIndices instanceof Uint16Array);
  assert.ok(result.sumK instanceof Float64Array);
  assert.ok(result.validPixels instanceof Uint32Array);
  assert.ok(result.totalPixels instanceof Uint32Array);
  assert.equal(result.latIndices.length, result.lonIndices.length);
  assert.equal(result.sumK.length, result.latIndices.length * duration);
  return Array.from(result.latIndices, (latIndex, cell) => ({
    latIndex, lonIndex: result.lonIndices[cell],
    days: Array.from({ length: duration }, (_, day) => {
      const at = cell * duration + day;
      return { sumK: result.sumK[at], validPixels: result.validPixels[at],
        totalPixels: result.totalPixels[at] };
    }),
  }));
}

let seed = 12345;
const random = () => {
  seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
  t ^= t + Math.imul(t ^ t >>> 7, 61 | t);
  return ((t ^ t >>> 14) >>> 0) / 4294967296;
};
const native = (lat, lon) => ({ x: R * lon * DEG * Math.cos(lat * DEG), y: R * lat * DEG });

console.log('\nThe fast fold agrees with the original pixel loop');
for (const [lat, lon, pixelSize] of [[40.5, -104.75, 1000], [25.0, -99.5, 926.6254331383334]]) {
  const center = native(lat, lon);
  const crop = { col: 3, row: 5, width: 72, height: 72 };
  const transform = [pixelSize, 0, center.x - (crop.col + 36) * pixelSize,
    0, -pixelSize, center.y + (crop.row + 36) * pixelSize];
  const bbox = [lon - 0.25, lat - 0.25, lon + 0.25, lat + 0.25];
  for (let sample = 0; sample < 4; sample += 1) {
    const n = crop.width * crop.height;
    const input = { transform, crop, bbox, scale: 0.02, nodata: 0, duration: 8,
      lst: Uint16Array.from({ length: n }, () => random() < 0.08 ? 0 : 7500 + Math.floor(random() * 12000)),
      qc: Uint8Array.from({ length: n }, () => Math.floor(random() * 8)),
      clear: Uint8Array.from({ length: n }, () => Math.floor(random() * 256)) };
    const expected = reference(input);
    assert.ok(expected.length > 1, 'the crop must reach cells on both sides of a 0.5 degree boundary');
    assert.ok(expected.reduce((n, cell) => n + cell.days.reduce((m, day) => m + day.validPixels, 0), 0) > 0,
      'the oracle must produce valid pixel-days');
    assert.ok(expected.reduce((n, cell) => n + cell.days[0].totalPixels, 0) < input.lst.length,
      'the bbox must exclude some crop pixels');
    assert.deepEqual(unpack(foldPixels(input), input.duration), expected);
  }
}

console.log('\nEach rejection leaves totalPixels unchanged');
{
  const center = native(40.25, -104.75);
  const base = { transform: [1000, 0, center.x - 500, 0, -1000, center.y + 500],
    crop: { col: 0, row: 0, width: 1, height: 1 }, bbox: [-105, 40, -104.5, 40.5],
    scale: 0.02, nodata: 0, duration: 8, lst: Uint16Array.of(15000),
    qc: Uint8Array.of(0), clear: Uint8Array.of(255) };
  const good = unpack(foldPixels(base), 8)[0];
  assert.ok(good, 'the fixture must select a cell');
  assert.deepEqual(good.days.map((d) => d.validPixels), Array(8).fill(1));
  for (const change of [
    { qc: Uint8Array.of(1) }, { lst: Uint16Array.of(7499) },
    { lst: Uint16Array.of(0) }, { clear: Uint8Array.of(0b11111110) },
  ]) {
    const actual = unpack(foldPixels({ ...base, ...change }), 8)[0];
    assert.ok(actual, 'the rejected pixel must still touch a cell');
    assert.deepEqual(actual.days.map((d) => d.totalPixels), Array(8).fill(1));
    assert.deepEqual(actual.days.map((d) => d.validPixels), change.clear
      ? [0, 1, 1, 1, 1, 1, 1, 1] : Array(8).fill(0));
  }
}
console.log('MODIS fold tests passed');
