// lib/sources/grib2-index.mjs
//
// The .idx sidecar: what is in a GRIB2 file, and exactly where.
//
// This is the whole reason a GRIB2 link can be costed honestly before anything
// is read. A full scan of a 134 MB HRRR file takes 13.5 seconds; its .idx is
// 8,995 bytes and answers in 0.19. Each line declares a message's byte offset,
// so a message's length is the next message's offset -- which makes the
// download figure exact rather than an estimate.
//
// Format, colon-separated:
//   1:0:d=2024010100:REFC:entire atmosphere:anl:
//   n offset date        var  level             kind

import { writeFileSync } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { UploadError } from '../uploads.mjs';

/** Build a local upload's sidecar from its GRIB2 message headers. */
export async function writeUploadGribIndex(path, scanResult) {
  const handle = await openFile(path, 'r');
  const lines = [];
  try {
    const size = (await handle.stat()).size;
    let offset = 0;
    while (offset + 16 <= size) {
      const head = Buffer.alloc(16);
      await handle.read(head, 0, 16, offset);
      if (head.toString('ascii', 0, 4) !== 'GRIB') throw new UploadError('unknown-type');
      const length = Number(head.readBigUInt64BE(8));
      if (!Number.isSafeInteger(length) || length < 20 || offset + length > size)
        throw new UploadError('unknown-type');
      let section = offset + 16, reference = null, forecastMs = 0;
      let category = null, number = null, level = 'surface';
      while (section + 5 <= offset + length - 4) {
        const header = Buffer.alloc(5);
        await handle.read(header, 0, 5, section);
        const bytes = header.readUInt32BE(0);
        if (bytes < 5 || section + bytes > offset + length - 4) break;
        if (header[4] === 1 && bytes >= 19) {
          const data = Buffer.alloc(19);
          await handle.read(data, 0, 19, section);
          reference = Date.UTC(data.readUInt16BE(12), data[14] - 1, data[15], data[16], data[17], data[18]);
        }
        if (header[4] === 4 && bytes >= 22) {
          const data = Buffer.alloc(Math.min(bytes, 34));
          await handle.read(data, 0, data.length, section);
          category = data[9]; number = data[10];
          const step = data.readUInt32BE(18);
          forecastMs = step * ({ 0: 60_000, 1: 3_600_000, 2: 86_400_000,
            10: 10_800_000, 11: 21_600_000, 12: 43_200_000, 13: 1_000 }[data[17]] ?? 0);
          if (data[22] === 103 && data.length >= 28) {
            const height = data.readUInt32BE(24) * 10 ** -data[23];
            level = `${height} m above ground`;
          }
        }
        section += bytes;
      }
      const variable = scanResult.variables?.find(v =>
        v.discipline === head[6] && v.cat === category && v.num === number)
        ?? scanResult.variables?.[0];
      if (variable?.name === 'Temperature' && level === 'surface') level = '2 m above ground';
      const when = Number.isFinite(reference) ? new Date(reference + forecastMs)
        : new Date(scanResult.times?.values?.[lines.length] ?? 0);
      const stamp = when.toISOString().slice(0, 13).replace(/[-T:]/g, '');
      lines.push(`${lines.length + 1}:${offset}:d=${stamp}:${variable?.name ?? 'unknown'}:${level}:anl:`);
      offset += length;
    }
    if (offset !== size || !lines.length) throw new UploadError('unknown-type');
    writeFileSync(`${path}.idx`, `${lines.join('\n')}\n`);
  } finally { await handle.close(); }
}

/**
 * @returns Message[] -- `length` is null for the final message, whose end is
 *          the end of the file and is not recorded anywhere in the index.
 */
export function parseIdx(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    const f = line.trim().split(':');
    /* n, offset, d=..., var, level, kind -- anything shorter is not a record. */
    if (f.length < 6) continue;
    const n = Number(f[0]), offset = Number(f[1]);
    if (!Number.isFinite(n) || !Number.isInteger(offset)) continue;
    out.push({
      n, offset,
      length: null,
      date: f[2].startsWith('d=') ? f[2].slice(2) : f[2],
      variable: f[3],
      level: f[4],
      kind: f[5],
    });
  }
  for (let i = 0; i < out.length; i++) {
    let next = i + 1;
    while (next < out.length && out[next].offset === out[i].offset) next++;
    out[i].length = next < out.length ? out[next].offset - out[i].offset : null;
    out[i].shared = (i > 0 && out[i - 1].offset === out[i].offset)
      || (i + 1 < out.length && out[i + 1].offset === out[i].offset);
  }
  return out;
}

/** Pair each input within one cycle; an absent field never becomes a partial reading. */
export function selectInputs(messages, { from, levels, time }) {
  const groups = new Map();
  for (const m of messages) {
    if (time && !withinTime(m, time)) continue;
    const key = `${m.date}|${m.kind}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(m);
  }
  const byFile = [], shared = new Set();
  for (const group of groups.values()) {
    const picked = from.map((name, i) => group.find(m => m.variable === name
      && (!levels?.[i] || m.level === levels[i])));
    if (picked.some(m => !m)) continue;
    for (const m of picked) if (m.shared) shared.add(m.variable);
    byFile.push({ date: picked[0].date, kind: picked[0].kind, messages: picked });
  }
  return { byFile, shared: [...shared] };
}

export function sharedMessageReason(messages, groups) {
  const offsets = new Set(groups.flatMap(group => group.messages)
    .filter(m => m.shared).map(m => m.offset));
  if (!offsets.size) return null;
  const names = [...new Set(messages.filter(m => offsets.has(m.offset))
    .map(m => m.variable))];
  return `this source stores ${names.join(' and ')} in one GRIB message, ` +
    'which the decoder cannot split yet';
}

/** A GRIB message's native cells must occupy the same grid as its inputs. */
export function sameDecodedGrid(a, b) {
  if (a.nx !== b.nx || a.ny !== b.ny || a.curvilinear !== b.curvilinear)
    return false;
  for (const axis of ['lats', 'lons']) {
    if (a[axis]?.length !== b[axis]?.length) return false;
    for (let i = 0; i < a[axis].length; i++)
      if (a[axis][i] !== b[axis][i]) return false;
  }
  return true;
}

/** Distinct variable short names, sorted. */
export function indexVariables(messages) {
  return [...new Set(messages.map((m) => m.variable))].sort();
}

/**
 * Fetch and parse the sidecar for a GRIB2 URL.
 * @returns Message[], or null when the file has no .idx.
 */
export async function fetchIdx(url, { fetchImpl = globalThis.fetch, signal } = {}) {
  const r = await fetchImpl(`${url}.idx`, { signal });
  if (!r.ok) return null;
  return parseIdx(await r.text());
}

/**
 * What a selection costs, from the index alone.
 *
 * A GRIB2 message is this format's chunk: the smallest thing that can be
 * fetched and decoded on its own. So `chunksTouched` counts messages and
 * `requests` equals it -- one HTTP range per message.
 *
 * `bytesCompressed` is exact here, which is unusual: the index declares every
 * length, so the download figure on the EXPLAIN card is a fact rather than a
 * compression-ratio guess. The final message has no recorded length and
 * contributes 0 rather than NaN; it is the only figure in this file that is
 * ever short, and it is short by at most one message.
 */
export function costFromIndex(messages, { variable, level, time, grid, derived }) {
  const matched = derived ? selectInputs(messages, { from: derived.from,
    levels: derived.levels, time }).byFile.flatMap(group => group.messages)
    : messages.filter((m) => {
    if (variable && m.variable !== variable) return false;
    if (level && m.level !== level) return false;
    if (time && !withinTime(m, time)) return false;
    return true;
  });

  /* Two different things get published twice, and they need different
     treatment.
   *
     GFS publishes APCP twice with the SAME interval, byte-identical. Those are
     one field as far as anything here can know, and the first is kept -- a max
     or a mean survives keeping both, a sum or a count comes back doubled.
   *
     NAM publishes APCP over two DIFFERENT intervals in one file: "0-6 hour acc
     fcst" and "3-6 hour acc fcst", the second being the last half of the
     first. Those are not duplicates, and folding both averages a six-hour
     total together with a three-hour subset of itself. Measured against AORC
     over the same month and box, that read 1.442 mm/day where the analysis
     says 2.681. The index says plainly which is which, and we were ignoring
     it: only the message covering the whole cycle is kept. */
  const spanOf = (m) => {
    const acc = /(\d+)\s*-\s*(\d+)\s+hour\s+acc/i.exec(m.kind ?? '');
    return acc ? Number(acc[2]) - Number(acc[1]) : null;
  };

  /* Longest span per variable, level and cycle -- which for every family here
     is the one starting at zero, the accumulation the cycle is responsible
     for. Fields carrying no interval at all are untouched: an instantaneous
     temperature is not an accumulation. */
  const widest = new Map();
  for (const m of matched) {
    const span = spanOf(m);
    if (span === null) continue;
    const key = `${m.variable}|${m.level}|${m.date}`;
    if (!widest.has(key) || span > widest.get(key)) widest.set(key, span);
  }

  const seen = new Set();
  const selected = matched.filter((m) => {
    const span = spanOf(m);
    if (span !== null &&
        span !== widest.get(`${m.variable}|${m.level}|${m.date}`)) return false;
    const key = `${m.variable}|${m.level}|${m.kind}|${m.date}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const cells = grid.nx * grid.ny;
  const bytesDecoded = selected.length * cells * grid.itemsize;
  const bytesCompressed = selected.reduce((a, m) => a + (m.length ?? 0), 0);

  return {
    selected,
    stats: {
      chunksTouched: selected.length,
      requests: selected.length,
      bytesDecoded,
      /* Every native cell of every selected message is decoded; how many the
         caller keeps after a bbox is the reducer's business, and it fills in
         valuesNeeded once it has resolved the axes. */
      valuesDecoded: selected.length * cells,
      valuesNeeded: 0,
      readAmplification: 0,
      bytesCompressed,
      bytesCompressedIsEstimate: false,
    },
  };
}

/**
 * A message's `d=YYYYMMDDHH` against an ISO window, inclusive at both ends.
 *
 * The planner emits date-only bounds (`2024-01-01`), which must cover that
 * whole day rather than only its midnight hour -- otherwise every message after
 * 00Z falls outside a single-day window. An end that already carries a time is
 * honoured as given.
 */
function withinTime(m, { start, end }) {
  const d = m.date;
  if (!/^\d{10}$/.test(d)) return true;   /* undated: do not exclude it */
  const iso = `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${d.slice(8, 10)}:00:00Z`;
  const t = Date.parse(iso);
  const endMs = end.includes('T') ? Date.parse(end) : Date.parse(`${end}T23:59:59Z`);
  return t >= Date.parse(start) && t <= endMs;
}
