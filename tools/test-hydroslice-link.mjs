#!/usr/bin/env node
// tools/test-hydroslice-link.mjs - the toolkit is reachable, and is the one we think.
//
// The decoder lives in HydroSlice. A broken symlink, a missing install or a stale
// dist must fail here, by name, rather than at the first chunk read where it
// arrives as a decode error about bytes.
//
// This runs first in the test chain for that reason: thirty files later is too
// late to learn that the package carrying the reader did not resolve.

import { readFileSync } from 'node:fs';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

console.log('hydroslice link tests\n');

await test('the toolkit resolves as a hard dependency', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert(pkg.dependencies?.['hydroslice'],
    'hydroslice must be a dependency, not optional: it carries the decoder');
  assert(!pkg.optionalDependencies?.['hydroslice'],
    'and must not also be listed as optional, which would make it skippable');
});

await test('the toolkit imports and exposes its own API', async () => {
  const tk = await import('hydroslice');
  assert(typeof tk.extract === 'function', 'extract is the toolkit API we already use');
  assert(typeof tk.scan === 'function', 'scan too');
});

await test('the decoder this project reads through is actually in the build', async () => {
  /* extract and scan predate the move and exist in ANY dist, so asserting them
     cannot tell a fresh build from a stale one. These names can: a dist built
     before the decoder moved has none of them, and without this the failure
     resurfaces thirty files later as an import error. */
  const tk = await import('hydroslice');
  for (const n of ['openStore', 'decodeTime', 'openRemoteZarr', 'openZip',
    'parseBloscHeader', 'readOffsets', 'blocksForRows', 'rowAxisFor',
    'byteRange', 'oneBlockFrame', 'canReframe', 'worthBlockReading']) {
    assert(typeof tk[n] === 'function',
      `${n} is missing: the installed dist/ predates the decoder move, so rebuild HydroSlice`);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
