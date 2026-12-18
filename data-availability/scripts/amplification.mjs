#!/usr/bin/env node
// Read amplification against region size and window length, from chunk
// arithmetic alone (lib/chunkstats.mjs selectChunks -- the function the cost
// card uses). No store is opened. Chunk layouts, from each store's
// .zarray:
//   AORC 2020 APCP_surface  shape [8784, 4201, 8401]  chunks [144, 128, 256]  <i2
//   ERA5 ARCO 2m_temperature shape [1323648, 721, 1440] chunks [1, 721, 1440] <f4
//
//   node amplification.mjs ../results/amplification.json

import { writeFileSync } from 'node:fs';
const REPO = process.env.HYDROINQUIRE_REPO || new URL('../..', import.meta.url).pathname;
const { selectChunks } = await import(`${REPO}/lib/chunkstats.mjs`);

const STORES = {
  aorc: { meta: { shape: [8784, 4201, 8401], chunks: [144, 128, 256], dtype: '<i2' }, km: 1, hoursPerStep: 1 },
  era5: { meta: { shape: [1323648, 721, 1440], chunks: [1, 721, 1440], dtype: '<f4' }, km: 27.75, hoursPerStep: 1 },
};

/* Deterministic placements so the figure regenerates identically. */
let seed = 12345;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);

function sweep(store, sideKm, hours, placements = 200) {
  const { meta, km } = STORES[store];
  const cells = Math.max(1, Math.round(sideKm / km));
  const [, ny, nx] = meta.shape;
  const amps = [], bytes = [];
  for (let k = 0; k < placements; k++) {
    const t0 = Math.floor(rand() * (8000 - hours));
    const y0 = Math.floor(rand() * Math.max(1, ny - cells));
    const x0 = Math.floor(rand() * Math.max(1, nx - cells));
    const ranges = [{ i0: t0, i1: t0 + hours - 1 },
      { i0: y0, i1: Math.min(ny, y0 + cells) - 1 }, { i0: x0, i1: Math.min(nx, x0 + cells) - 1 }];
    const st = selectChunks(meta, ranges).stats;
    amps.push(st.readAmplification); bytes.push(st.bytesDecoded);
  }
  const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
  return { store, sideKm, cells, hours, amplification: mean(amps),
    ampMin: Math.min(...amps), ampMax: Math.max(...amps), bytesDecoded: mean(bytes) };
}

const sides = [1, 3, 10, 30, 100, 300, 1000, 3000];
const out = { bySize: [], byWindow: [] };
for (const store of Object.keys(STORES))
  for (const s of sides) out.bySize.push(sweep(store, s, 24));
/* Window length at a fixed 100 km box: AORC's 144-hour chunk makes one day
   cost six, and the excess shrinks as the window grows. */
for (const store of Object.keys(STORES))
  for (const h of [1, 6, 24, 72, 144, 336, 720, 2160])
    out.byWindow.push(sweep(store, 100, h));

writeFileSync(process.argv[2] || new URL('../results/amplification.json', import.meta.url).pathname,
  JSON.stringify(out, null, 2));
for (const r of out.bySize) console.log(r.store, r.sideKm, 'km', r.amplification.toFixed(1) + 'x', (r.bytesDecoded / 1e6).toFixed(1) + ' MB/day');
for (const r of out.byWindow) console.log(r.store, r.hours, 'h', r.amplification.toFixed(1) + 'x');
