import './env.mjs';
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { open, rename } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { Unzip, UnzipInflate } from 'fflate';

const registry = new Map();
const roots = new Set();
const defaultRoot = resolve(process.env.HYDROINQUIRE_CACHE_DIR || 'cache');
const ttl = () => Number(process.env.HYDROINQUIRE_UPLOAD_TTL_MS ?? 86_400_000);
const limit = () => Number(process.env.HYDROINQUIRE_UPLOAD_MAX_BYTES ?? 2_147_483_648);

export class UploadError extends Error {
  constructor(code) {
    super(code);
    this.name = 'UploadError';
    this.code = code;
  }
}

export function sniffFormat(head) {
  const b = Buffer.from(head);
  if (b.subarray(0, 4).toString('ascii') === 'GRIB') return 'grib2';
  if (b.length >= 4 && b.subarray(0, 3).toString('ascii') === 'CDF' && (b[3] === 1 || b[3] === 2)) return 'netcdf3';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 72, 68, 70, 13, 10, 26, 10]))) return 'netcdf4';
  if (b.length >= 4 && b[0] === 80 && b[1] === 75 && b[2] === 3 && b[3] === 4) return 'zarr-zip';
  if (b.length >= 4 && ((b[0] === 73 && b[1] === 73 && b[2] === 42 && b[3] === 0) ||
    (b[0] === 77 && b[1] === 77 && b[2] === 0 && b[3] === 42))) return 'tiff';
  return null;
}

function loadRoot(root) {
  root = resolve(root);
  if (roots.has(root)) return;
  roots.add(root);
  const uploads = join(root, 'uploads');
  if (!existsSync(uploads)) return;
  for (const conversation of readdirSync(uploads, { withFileTypes: true })) {
    if (!conversation.isDirectory()) continue;
    const ownerDir = join(uploads, conversation.name);
    for (const id of readdirSync(ownerDir, { withFileTypes: true })) {
      if (!id.isDirectory() || !/^[0-9a-f]{32}$/.test(id.name)) continue;
      try {
        const folder = join(ownerDir, id.name);
        const meta = JSON.parse(readFileSync(join(folder, 'meta.json'), 'utf8'));
        if (meta.id !== id.name || meta.conversation !== conversation.name) continue;
        const path = meta.format === 'zarr-zip' ? join(folder, 'store') : join(folder, meta.name);
        if (!existsSync(path)) continue;
        registry.set(id.name, { ...meta, path, root });
      } catch { /* A partial upload is never restored. */ }
    }
  }
}
loadRoot(defaultRoot);

function metadata(entry) {
  const { id, conversation, name, format, bytes, family, lastUsed } = entry;
  writeFileSync(join(entry.root, 'uploads', conversation, id, 'meta.json'),
    JSON.stringify({ id, conversation, name, format, bytes, family, lastUsed }));
}
function publicEntry(entry) {
  if (!entry) return null;
  const { id, conversation, name, path, format, bytes, family, lastUsed } = entry;
  return { id, conversation, name, path, format, bytes, family, lastUsed };
}
function cleanParents(root, conversation) {
  for (const folder of [join(root, 'uploads', conversation), join(root, 'uploads')]) {
    try { rmdirSync(folder); } catch { /* Another upload still uses it. */ }
  }
}
async function unpackZip(zipPath, store, maxBytes) {
  let expanded = 0;
  let hasMetadata = false;
  let failure = null;
  const writes = [];
  const drains = new Set();
  const outputs = [];
  mkdirSync(store);
  const unzip = new Unzip((file) => {
    const name = file.name;
    const parts = name.split('/');
    if (name.startsWith('/') || parts.some((part) => part === '..' || part === '.') || name.includes('\\')) {
      failure = new UploadError('unknown-type');
      return;
    }
    if (name.endsWith('/')) return;
    const target = resolve(store, name);
    if (!target.startsWith(store + sep)) {
      failure = new UploadError('unknown-type');
      return;
    }
    if (name.endsWith('.zgroup') || name.endsWith('.zarray')) hasMetadata = true;
    mkdirSync(resolve(target, '..'), { recursive: true });
    const output = createWriteStream(target, { flags: 'wx' });
    outputs.push(output);
    const done = finished(output);
    done.catch(() => {});
    writes.push(done);
    file.ondata = (error, data, final) => {
      if (failure) return;
      if (error) { failure = new UploadError('unknown-type'); output.destroy(error); return; }
      expanded += data.length;
      if (expanded > maxBytes) {
        failure = new UploadError('too-big');
        output.destroy();
        return;
      }
      if (data.length && !output.write(data)) {
        const drain = once(output, 'drain').finally(() => drains.delete(drain));
        drain.catch(() => {});
        drains.add(drain);
      }
      if (final) output.end();
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  try {
    for await (const chunk of createReadStream(zipPath)) {
      unzip.push(chunk, false);
      if (failure) throw failure;
      await Promise.all(drains);
    }
    unzip.push(new Uint8Array(0), true);
    if (failure) throw failure;
    await Promise.all(writes);
    if (!hasMetadata) throw new UploadError('unknown-type');
  } catch (error) {
    for (const output of outputs) output.destroy();
    await Promise.allSettled(writes);
    if (error instanceof UploadError) throw error;
    throw new UploadError('unknown-type');
  }
}

export async function saveUpload(stream, { conversation, name, maxBytes = limit(), dir = defaultRoot }) {
  if (typeof conversation !== 'string' || !/^[A-Za-z0-9_-]+$/.test(conversation)) throw new TypeError('Invalid conversation');
  const root = resolve(dir);
  loadRoot(root);
  const safeName = basename(String(name).replaceAll('\\', '/')).replace(/[^A-Za-z0-9._-]/g, '_');
  const cleanedName = safeName === '.' || safeName === '..' || !safeName ? 'upload' : safeName;
  const fileName = ['meta.json', 'store'].includes(cleanedName.toLowerCase()) ? `upload-${cleanedName}` : cleanedName;
  const id = randomBytes(16).toString('hex');
  const folder = join(root, 'uploads', conversation, id);
  let handle;
  let bytes = 0;
  let head = Buffer.alloc(0);
  let format = null;
  try {
    for await (const chunk of stream) {
      const data = Buffer.from(chunk);
      bytes += data.length;
      if (bytes > maxBytes) throw new UploadError('too-big');
      if (!format) {
        head = Buffer.concat([head, data]);
        format = sniffFormat(head.subarray(0, 8));
        if (!format && head.length < 8) continue;
        if (!format) throw new UploadError('unknown-type');
        mkdirSync(folder, { recursive: true });
        handle = await open(join(folder, `${fileName}.part`), 'wx');
        await handle.writeFile(head);
        head = Buffer.alloc(0);
      } else {
        await handle.writeFile(data);
      }
    }
    if (bytes === 0) throw new UploadError('empty');
    if (!format) throw new UploadError('unknown-type');
    await handle.close();
    handle = null;
    const path = join(folder, fileName);
    await rename(join(folder, `${fileName}.part`), path);
    let savedPath = path;
    if (format === 'zarr-zip') {
      savedPath = join(folder, 'store');
      await unpackZip(path, savedPath, maxBytes);
    }
    const entry = { id, conversation, name: fileName, path: savedPath, format, bytes,
      family: null, lastUsed: Date.now(), root };
    metadata(entry);
    registry.set(id, entry);
    return { id, path: savedPath, format, bytes };
  } catch (error) {
    await handle?.close();
    rmSync(folder, { recursive: true, force: true });
    cleanParents(root, conversation);
    throw error;
  }
}

export function getUpload(id) {
  const entry = registry.get(id);
  if (!entry) return null;
  entry.lastUsed = Date.now();
  metadata(entry);
  return publicEntry(entry);
}
export function uploadsOf(conversation) {
  return [...registry.values()].filter((entry) => entry.conversation === conversation).map(publicEntry);
}
export function removeUpload(id, conversation) {
  const entry = registry.get(id);
  if (!entry || entry.conversation !== conversation) return false;
  rmSync(join(entry.root, 'uploads', conversation, id), { recursive: true, force: true });
  registry.delete(id);
  cleanParents(entry.root, conversation);
  return true;
}
export function sweepUploads(now = Date.now()) {
  let removed = 0;
  for (const entry of [...registry.values()]) {
    if (now - entry.lastUsed >= ttl() && removeUpload(entry.id, entry.conversation)) removed++;
  }
  return removed;
}
export function setFamily(id, family) {
  const entry = registry.get(id);
  if (!entry) return false;
  entry.family = family;
  metadata(entry);
  return true;
}
