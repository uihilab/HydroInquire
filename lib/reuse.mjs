// lib/reuse.mjs - reader responses kept for one conversation.

import './env.mjs';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isConversationId } from './conversation-log.mjs';
import { SOURCE_FAMILIES } from './source-templates.mjs';

const conversationsDir = () => join(process.env.HYDROINQUIRE_CACHE_DIR || 'cache', 'conversations');
const MAX_OBJECT_BYTES = 64 * 2 ** 20;
const counters = new Map();

export function reuseCapFrom(headers) {
  const raw = headers?.get?.('x-hydroinquire-reuse-mb') ?? headers?.['x-hydroinquire-reuse-mb']
    ?? headers?.get?.('x-irqsci-reuse-mb') ?? headers?.['x-irqsci-reuse-mb']; // old spelling, from a tab opened before the rename
  const parsed = raw === undefined || raw === '' ? 500 : Number(raw);
  const mb = Number.isFinite(parsed) ? parsed : 500;
  const maximum = Math.max(0, Number(process.env.HYDROINQUIRE_REUSE_MAX_MB) || 4096);
  return Math.min(Math.max(mb, 0), maximum) * 2 ** 20;
}

export function reuseDir(conversationId) {
  if (!isConversationId(conversationId)) throw new Error('invalid conversation id');
  return join(conversationsDir(), conversationId, 'reuse');
}

export function makeCounter() { return new BigInt64Array(new SharedArrayBuffer(8)); }

export function openReuse({ conversation, capBytes, counter } = {}) {
  if (!conversation || !(capBytes > 0)) return null;
  const dir = reuseDir(conversation);
  if (!counter) {
    counter = counters.get(dir);
    if (!counter) {
      counter = makeCounter();
      let bytes = 0;
      for (const name of existsSync(dir) ? readdirSync(dir) : []) {
        if (/^[a-f0-9]{64}\.bin$/.test(name))
          bytes += statSync(join(dir, name)).size;
      }
      Atomics.store(counter, 0, BigInt(bytes));
      counters.set(dir, counter);
    }
  }
  const reuse = { dir, capBytes, counter };
  Object.defineProperty(reuse, 'toJSON', { value: () => undefined, enumerable: false });
  return reuse;
}

function requestParts(input, init) {
  const url = String(input instanceof Request ? input.url : input);
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  return { url, method, range: headers.get('range') };
}

function rangeLength(range) {
  const m = /^bytes=(\d+)-(\d+)$/.exec(range ?? '');
  return m && Number(m[2]) >= Number(m[1]) ? Number(m[2]) - Number(m[1]) + 1 : null;
}

export function reuseFetch(reuse, baseFetch = globalThis.fetch,
  { maxObjectBytes = MAX_OBJECT_BYTES } = {}) {
  const stats = { bytesReused: 0, bytesKept: 0, capReached: false,
    reuseComplete: true };
  const fetch = async (input, init) => {
    if (!reuse) return baseFetch(input, init);
    const { url, method, range } = requestParts(input, init);
    const signed = /(?:^|[?&])(?:x-amz-signature|sig|token)=/i.test(new URL(url).search);
    if (signed) stats.reuseComplete = false;
    if (method !== 'GET' || signed || (range && rangeLength(range) === null))
      return baseFetch(input, init);
    const key = createHash('sha256').update(`${url}\n${range || 'whole'}`).digest('hex');
    const dataPath = join(reuse.dir, `${key}.bin`);
    const metaPath = join(reuse.dir, `${key}.json`);
    try {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      const body = readFileSync(dataPath);
      if (body.length !== meta.length || (range && body.length !== rangeLength(range)))
        throw new Error('stored response length mismatch');
      stats.bytesReused += body.length;
      return new Response(body, { status: meta.status, headers: meta.headers });
    } catch (e) {
      if (e.code !== 'ENOENT') {
        let size = 0;
        try { size = statSync(dataPath).size; } catch { /* No complete file. */ }
        rmSync(dataPath, { force: true }); rmSync(metaPath, { force: true });
        if (size) Atomics.sub(reuse.counter, 0, BigInt(size));
      }
    }
    const response = await baseFetch(input, init);
    if (!response.ok || (range && response.status !== 206 && response.status !== 200)
      || (!range && response.status !== 200))
      return response;
    const body = Buffer.from(await response.arrayBuffer());
    const result = new Response(body, { status: response.status, headers: response.headers });
    if (body.length > maxObjectBytes || (range && body.length !== rangeLength(range))) {
      stats.reuseComplete = false;
      return result;
    }
    if (Atomics.load(reuse.counter, 0) + BigInt(body.length) > BigInt(reuse.capBytes)) {
      stats.capReached = true;
      stats.reuseComplete = false;
      return result;
    }
    mkdirSync(reuse.dir, { recursive: true });
    const lock = join(reuse.dir, `${key}.lock`);
    let fd;
    try { fd = openSync(lock, 'wx'); }
    catch { stats.reuseComplete = false; return result; }
    try {
      if (existsSync(dataPath)) return result;
      /* Reserve bytes before writing so simultaneous decode workers share the
         same cap. A failed or oversized write gives the reservation back. */
      const old = Atomics.add(reuse.counter, 0, BigInt(body.length));
      if (old + BigInt(body.length) > BigInt(reuse.capBytes)) {
        Atomics.sub(reuse.counter, 0, BigInt(body.length));
        stats.capReached = true;
        stats.reuseComplete = false;
        return result;
      }
      const tmp = `${dataPath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
      try {
        writeFileSync(`${tmp}.json`, JSON.stringify({ length: body.length,
          status: response.status, headers: [...response.headers] }));
        writeFileSync(tmp, body);
        renameSync(`${tmp}.json`, metaPath);
        renameSync(tmp, dataPath);
        stats.bytesKept += body.length;
      } catch (e) {
        stats.reuseComplete = false;
        Atomics.sub(reuse.counter, 0, BigInt(body.length));
        rmSync(tmp, { force: true }); rmSync(`${tmp}.json`, { force: true });
        rmSync(metaPath, { force: true });
      }
    } finally { closeSync(fd); rmSync(lock, { force: true }); }
    return result;
  };
  fetch.stats = stats;
  return fetch;
}

export function clearAllReuse() {
  counters.clear();
  if (!existsSync(conversationsDir())) return;
  for (const name of readdirSync(conversationsDir())) {
    rmSync(join(conversationsDir(), name, 'reuse'), { recursive: true, force: true });
  }
}

export function sweepReuse({ olderThanMs = 7_200_000 } = {}) {
  if (!existsSync(conversationsDir())) return;
  for (const name of readdirSync(conversationsDir())) {
    const dir = join(conversationsDir(), name, 'reuse');
    if (!existsSync(dir)) continue;
    const files = readdirSync(dir);
    const newest = Math.max(...(files.length ? files.map((f) => statSync(join(dir, f)).mtimeMs)
      : [statSync(dir).mtimeMs]));
    if (Date.now() - newest > olderThanMs) {
      rmSync(dir, { recursive: true, force: true });
      counters.delete(dir);
    }
  }
}

/* A complete read earns its full component share; an incomplete one can still
   serve saved ranges and earn credit for the bytes it kept. */
function readKey(query, variable, index = 0) {
  const level = query.derived?.levels
    ? query.derived.levels[index]
    : SOURCE_FAMILIES.find((family) => family.id === (query.family ?? query.source))?.format === 'grib2'
      ? query.level : null;
  const material = [query.family ?? query.source ?? null, variable, level ?? null,
    (query.bbox ?? []).map((v) => Number(v).toFixed(4)),
    query.time?.start ?? null, query.time?.end ?? null,
    query.time?.step ?? 1,
    query.geometry ? createHash('sha256').update(JSON.stringify(query.geometry)).digest('hex') : null];
  return createHash('sha256').update(JSON.stringify(material)).digest('hex');
}

export function recordRead(reuse, { variable, bytes, bytesKept = 0, complete, ...query }) {
  if (!reuse) return;
  const index = query.derived?.from?.indexOf(variable) ?? 0;
  const path = join(reuse.dir, `${readKey(query, variable, index)}.read.json`);
  const previous = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
  if (previous?.complete) return;
  mkdirSync(reuse.dir, { recursive: true });
  writeFileSync(path, JSON.stringify({ complete: !!complete, bytes,
    bytesKept: Math.min(bytes, (previous?.bytesKept ?? 0) + bytesKept) }));
}

export function reusedComponents(reuse, query) {
  if (!reuse) return [];
  const times = query.windows?.length > 1
    ? query.windows.map((w) => ({ start: w.start, end: w.end, step: query.time?.step }))
    : [query.time];
  return (query.derived?.from ?? [query.variable]).filter((variable, index) => {
    const reads = times.map((time) => {
      try {
        return JSON.parse(readFileSync(join(reuse.dir,
          `${readKey({ ...query, time }, variable, index)}.read.json`), 'utf8'));
      } catch { return null; }
    });
    return reads.every((read) => read?.complete === true)
      || reads.some((read) => (read?.bytesKept ?? 0) > 0);
  });
}

export function subtractReused(stats, reuse, query,
  { indexRequests = 0, readWindows = null } = {}) {
  if (!reuse) return stats;
  const names = query.derived?.from ?? [query.variable];
  const times = readWindows ?? (query.windows?.length > 1
    ? query.windows.map((w) => ({ start: w.start, end: w.end, step: query.time?.step }))
    : [query.time]);
  const componentShare = (stats.efficiency?.bytesToFetch ?? stats.bytesCompressed) / names.length;
  const components = [], partial = [];
  let bytes = 0;
  for (const [index, variable] of names.entries()) {
    const reads = times.map((time) => {
      try { return JSON.parse(readFileSync(join(reuse.dir,
        `${readKey({ ...query, time }, variable, index)}.read.json`), 'utf8')); }
      catch { return null; }
    });
    let whole = null;
    if (times.length > 1) {
      try { whole = JSON.parse(readFileSync(join(reuse.dir,
        `${readKey(query, variable, index)}.read.json`), 'utf8')); }
      catch { /* No earlier whole-range read. */ }
    }
    const complete = reads.every((read) => read?.complete === true) || whole?.complete === true;
    const kept = complete ? componentShare : Math.min(componentShare,
      Math.max(reads.reduce((sum, read) => sum + (read?.complete
        ? (read.bytes ?? 0) : (read?.bytesKept ?? 0)), 0), whole?.bytesKept ?? 0));
    if (kept <= 0) continue;
    components.push(variable);
    if (!complete && kept < componentShare) partial.push(variable);
    bytes += kept;
  }
  if (!components.length) return stats;
  const basis = stats.efficiency?.bytesToFetch ?? stats.bytesCompressed;
  const share = basis > 0 ? bytes / basis : 0;
  stats.bytesCompressed *= 1 - share;
  stats.requests -= (stats.requests - indexRequests) * share;
  stats.chunksTouched -= stats.chunksTouched * share;
  if (stats.efficiency) {
    const bytesToFetch = Math.max(0, stats.efficiency.bytesToFetch - bytes);
    stats.efficiency = { ...stats.efficiency, bytesToFetch,
      saved: stats.efficiency.bytesWhole > 0
        ? 1 - bytesToFetch / stats.efficiency.bytesWhole : 0 };
  }
  stats.reused = { components, bytes, partial };
  return stats;
}
