#!/usr/bin/env node
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { scan } from 'hydroslice';
import { zipSync, strToU8 } from 'fflate';
import { sniffFormat, saveUpload, getUpload, uploadsOf, removeUpload, sweepUploads, setFamily, UploadError } from '../lib/uploads.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/uploads/', import.meta.url));
const dir = await mkdtemp(join(tmpdir(), 'hydroinquire-uploads-'));
let passed = 0, failed = 0;
function assert(condition, message = 'assertion failed') { if (!condition) throw new Error(message); }
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (error) { failed++; console.log('FAIL'); console.error('    ->', error.stack ?? error); }
}
const fixture = (name) => join(fixtures, name);
const upload = (name, conversation = 'a', options = {}) => saveUpload(createReadStream(fixture(name)), {
  conversation, name, dir, ...options,
});
async function expectCode(action, code) {
  try { await action(); throw new Error(`expected ${code}`); }
  catch (error) { assert(error instanceof UploadError && error.code === code, `got ${error.code ?? error.message}`); }
}

console.log('upload tests\n');
await test('sniff recognises each fixture and rejects text', async () => {
  for (const [name, format] of [
    ['tmp.nc', 'netcdf4'], ['tmp.nc3', 'netcdf3'], ['tmp.grb2', 'grib2'],
    ['tmp.tif', 'tiff'], ['tmp.zarr.zip', 'zarr-zip'],
  ]) {
    const head = (await readFile(fixture(name))).subarray(0, 8);
    assert(sniffFormat(head) === format, `${name}: ${sniffFormat(head)}`);
  }
  assert(sniffFormat(Buffer.from('hello')) === null);
});
await test('fixture formats scan with the intended 48-hour axis where supported', async () => {
  for (const name of ['tmp.nc', 'tmp.nc3', 'tmp.grb2', 'tmp.zarr.zip']) {
    const result = await scan(await readFile(fixture(name)));
    assert(result.times?.values?.length === 48, `${name}: ${result.times?.values?.length} times`);
    assert(result.timeRange.start === '2022-07-01T00:00:00Z', `${name}: wrong start`);
    assert(result.timeRange.end === '2022-07-02T23:00:00Z', `${name}: wrong end`);
  }
  const tiff = await scan(await readFile(fixture('tmp.tif')));
  assert(tiff.format === 'tiff' && !tiff.timeRange);
  const expected = JSON.parse(await readFile(fixture('expected.json'), 'utf8'));
  assert(Math.abs(expected.wholeAreaMean - 295.995) < 1e-9);
  assert(Math.abs(expected.first24Mean - 292.995) < 1e-9);
});
await test('a .nc name on text is refused and leaves no directory', async () => {
  await expectCode(() => saveUpload(Readable.from([Buffer.from('hello world')]), {
    conversation: 'bad', name: 'fake.nc', dir,
  }), 'unknown-type');
  assert((await readdir(dir)).length === 0, 'left files after rejection');
});
await test('empty upload is refused and leaves no directory', async () => {
  await expectCode(() => saveUpload(Readable.from([]), { conversation: 'bad', name: 'empty.nc', dir }), 'empty');
  assert((await readdir(dir)).length === 0);
});
await test('oversize is refused while streaming and leaves no file', async () => {
  await expectCode(() => upload('tmp.nc', 'bad', { maxBytes: 1000 }), 'too-big');
  assert((await readdir(dir)).length === 0);
});
await test('uploads belong to one conversation', async () => {
  const a = await upload('tmp.nc', 'a');
  const b = await upload('tmp.nc3', 'b');
  assert(uploadsOf('a').some((entry) => entry.id === a.id));
  assert(!uploadsOf('a').some((entry) => entry.id === b.id));
  assert(removeUpload(a.id, 'b') === false);
  assert(getUpload(a.id)?.id === a.id);
  assert(removeUpload(a.id, 'a') === true);
  assert(removeUpload(b.id, 'b') === true);
});
await test('same file twice has distinct ids and either survives removal of the other', async () => {
  const first = await upload('tmp.nc');
  const second = await upload('tmp.nc');
  assert(first.id !== second.id);
  assert(removeUpload(first.id, 'a') === true);
  assert((await stat(second.path)).isFile());
  assert(getUpload(second.id)?.id === second.id);
  assert(removeUpload(second.id, 'a') === true);
});
await test('reserved storage filenames cannot replace metadata or the Zarr store', async () => {
  const ordinary = await saveUpload(createReadStream(fixture('tmp.nc3')), {
    conversation: 'a', name: 'meta.json', dir,
  });
  assert((await stat(ordinary.path)).isFile());
  assert(getUpload(ordinary.id)?.format === 'netcdf3');
  assert(removeUpload(ordinary.id, 'a'));
  const zipped = await saveUpload(createReadStream(fixture('tmp.zarr.zip')), {
    conversation: 'a', name: 'store', dir,
  });
  assert((await stat(zipped.path)).isDirectory());
  assert(removeUpload(zipped.id, 'a'));
});
await test('getUpload touches lastUsed and setFamily persists it', async () => {
  const entry = await upload('tmp.nc');
  const before = getUpload(entry.id).lastUsed;
  setFamily(entry.id, { id: 'upload-' + entry.id });
  const after = getUpload(entry.id);
  assert(after.lastUsed >= before);
  assert(after.family.id === 'upload-' + entry.id);
  const modulePath = fileURLToPath(new URL('../lib/uploads.mjs', import.meta.url));
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { getUpload } from ${JSON.stringify(modulePath)}; console.log(JSON.stringify(getUpload(process.argv[1])));`, entry.id],
  { env: { ...process.env, HYDROINQUIRE_CACHE_DIR: dir }, encoding: 'utf8' });
  assert(child.status === 0, child.stderr);
  assert(JSON.parse(child.stdout).family.id === 'upload-' + entry.id, 'registry was not restored');
  assert(removeUpload(entry.id, 'a') === true);
});
await test('sweep removes only expired uploads', async () => {
  /* Clear what earlier tests left, then time the check from just before these
     two uploads: an offset from "now" failed whenever the run was slow enough
     for earlier uploads to age past it. */
  sweepUploads(Date.now() + 10 * 86_400_000);
  const before = Date.now();
  const old = await upload('tmp.nc');
  const fresh = await upload('tmp.nc3');
  assert(sweepUploads(before + 86_400_000 - 1) === 0);
  assert(sweepUploads(Date.now() + 86_400_000 + 1) === 2);
  assert(getUpload(old.id) === null && getUpload(fresh.id) === null);
});
await test('zipped zarr is unpacked to a directory with Zarr metadata', async () => {
  const entry = await upload('tmp.zarr.zip');
  assert((await stat(entry.path)).isDirectory());
  const names = await readdir(entry.path, { recursive: true });
  assert(names.some((name) => name.endsWith('.zgroup') || name.endsWith('.zarray')));
  assert(removeUpload(entry.id, 'a') === true);
});
await test('zipped zarr refuses path traversal and expanded data over the limit', async () => {
  const badPath = zipSync({ '../outside/.zgroup': strToU8('{}') });
  await expectCode(() => saveUpload(Readable.from([badPath]), {
    conversation: 'bad', name: 'bad.zip', dir,
  }), 'unknown-type');
  const tooLarge = zipSync({ '.zgroup': strToU8('{}'), 'large/0': new Uint8Array(10_000) });
  await expectCode(() => saveUpload(Readable.from([tooLarge]), {
    conversation: 'bad', name: 'large.zip', dir, maxBytes: 1_000,
  }), 'too-big');
  assert((await readdir(dir)).length === 0);
});

await rm(dir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
