#!/usr/bin/env node
// tools/build-demo-store.mjs - rebuild the demo store, whatever python is called.
//
// The store is generated and gitignored, and its absence makes thirty-nine
// tests dormant -- which now fails the suite, so the command that rebuilds it
// has to work. "npm run data" used to invoke bare `python`, which does not
// exist on a stock macOS; the builder also needs numpy, pandas and xarray.
//
// This finds a usable interpreter, says plainly what to do when there is none,
// and otherwise just runs tools/build_demo_store.py.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const OUT = 'data/gulf-precip.zarr.zip';
const candidates = ['.venv/bin/python', '.venv/Scripts/python.exe', 'python3', 'python'];

const usable = candidates.find((p) => {
  if (p.startsWith('.venv') && !existsSync(p)) return false;
  const r = spawnSync(p, ['-c', 'import numpy, pandas, xarray'], { stdio: 'ignore' });
  return r.status === 0;
});

if (!usable) {
  console.error(`Cannot build ${OUT}: no Python with numpy, pandas and xarray.\n`);
  console.error('Create one beside this repo:\n');
  console.error('  python3 -m venv .venv');
  console.error('  .venv/bin/pip install numpy pandas xarray zarr');
  console.error('  npm run data\n');
  console.error('Until then, 39 tests stay dormant. To run a single file anyway:');
  console.error('  HYDROINQUIRE_ALLOW_DORMANT=1 node tools/test-reduce.mjs');
  process.exit(1);
}

console.log(`building ${OUT} with ${usable}`);
const r = spawnSync(usable, ['tools/build_demo_store.py', OUT], { stdio: 'inherit' });
process.exit(r.status ?? 1);
