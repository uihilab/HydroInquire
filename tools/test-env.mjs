#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDotEnv } from '../lib/env.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const scratch = mkdtempSync(join(tmpdir(), 'hydroinquire-env-'));
const fixture = join(scratch, 'settings.env');
const originalA = process.env.A;
const originalB = process.env.B;
const originalC = process.env.C;

try {
  writeFileSync(fixture, 'A=1\n# comment\n\nB="two words"\nC=${A}\n');

  delete process.env.A;
  delete process.env.B;
  delete process.env.C;
  loadDotEnv(fixture);
  assert.equal(process.env.A, '1', 'an unset variable is loaded');
  assert.equal(process.env.B, 'two words', 'double quotes are removed');
  assert.equal(process.env.C, '${A}', 'values are not expanded');

  process.env.A = 'shell';
  loadDotEnv(fixture);
  assert.equal(process.env.A, 'shell', 'a shell value wins over the file');

  assert.doesNotThrow(() => loadDotEnv(join(scratch, 'missing.env')),
    'a missing file is optional');

  const ignores = readFileSync(join(root, '.gitignore'), 'utf8').split(/\r?\n/);
  assert(ignores.includes('.env'), 'the private file is ignored');
  console.log('env tests passed');
} finally {
  if (originalA === undefined) delete process.env.A;
  else process.env.A = originalA;
  if (originalB === undefined) delete process.env.B;
  else process.env.B = originalB;
  if (originalC === undefined) delete process.env.C;
  else process.env.C = originalC;
  rmSync(scratch, { recursive: true, force: true });
}
