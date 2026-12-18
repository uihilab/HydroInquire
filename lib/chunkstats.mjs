// lib/chunkstats.mjs
//
// Chunk arithmetic: what a selection costs, without opening the store.
//
// This is the half of the EXPLAIN card that has to be free. Costing a query by
// reading it defeats the point, so everything here is derived from the shape,
// the chunk grid and the dtype -- three numbers the catalog already carries.
//
// The cost that matters is not the size of the answer, it is the size of what
// must be decoded to produce it. A Zarr chunk is the smallest readable unit:
// asking for one cell of a chunk costs the whole chunk. When chunks span the
// globe, a query over one state pays for the globe, once per timestep, and the
// gap between those two numbers is the read amplification the card exists to
// show.
//
// Lives here rather than in hydroslice because it touches no I/O and no
// format -- it is arithmetic over metadata the caller already holds. Moving it
// into the toolkit later is a copy and a re-export; nothing here depends on
// HydroInquire.

import { blocksForRows, worthBlockReading, canReframe, rowAxisFor }
  from 'hydroslice';
import { rangeRuns } from './axis-runs.mjs';

/**
 * Assumed lossless compression ratio when the store does not publish chunk
 * sizes -- which, from this path, is always: we never open it.
 *
 * Measured on ERA5's blosc/lz4 chunks 2026-08-21: total_precipitation 2.25x,
 * 2m_temperature 1.76x. A temperature field compresses worst, so anything at
 * or above 1.76 would understate the download for it. 1.5 sits below the
 * measured floor deliberately -- a cost shown before the user agrees to pay it
 * should err upward, never down.
 *
 * Set `meta.compressionRatio` per variable once a store's real ratio is
 * measured; reduceRange reports the true figure after the fact regardless.
 */
export const DEFAULT_COMPRESSION_RATIO = 1.5;

/** Cap on materialised chunk keys, so `{ keys: true }` cannot exhaust memory. */
const MAX_KEYS = 100000;

const NAMED = {
  int8: 1, uint8: 1, int16: 2, uint16: 2, int32: 4, uint32: 4,
  int64: 8, uint64: 8, float16: 2, float32: 4, float64: 8, bool: 1,
};

/**
 * Bytes per value, accepting the spellings this project actually mixes:
 * numpy-style ('<f4', '>f8', '|u1'), the catalog's suffix form ('f4le',
 * 'i2le') and the long names ('float32').
 */
export function itemsize(dtype) {
  let s = String(dtype ?? '').trim().toLowerCase();
  if (!s) throw new Error('dtype is required to size a chunk');

  /* Byte order is irrelevant to size, but must come off before parsing. */
  s = s.replace(/^[<>|=]/, '');

  /* Named forms first: 'double' ends in 'le' and would lose its tail below. */
  if (s in NAMED) return NAMED[s];

  s = s.replace(/(le|be)$/, '');
  if (s in NAMED) return NAMED[s];

  const m = /^([fiub])(\d+)$/.exec(s);
  if (m) return m[1] === 'b' ? 1 : Number(m[2]);

  throw new Error(`unrecognised dtype: ${dtype}`);
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * Cost a hyper-rectangular selection against a chunked array.
 *
 * @param {object} meta   { shape, chunks, dtype, dimension_separator?,
 *                          compressionRatio? }
 * @param {Array<{i0:number,i1:number,step?:number}|null>} ranges  inclusive
 *        index range per axis, in axis order. A null range selects nothing.
 * @param {object} [opts] { keys: boolean } to also list the chunk keys.
 * @returns {{ stats: object, keys: string[]|null }}
 *
 * Counts are a product over axes, never a scan of the chunk grid: a 31-year
 * ERA5 query touches 271,560 chunks and this must stay cheap enough to run on
 * every keystroke. Only a stride shorter than a chunk scans selected indices
 * on one axis; keys are never enumerated unless asked for.
 */
export function selectChunks(meta, ranges, opts = {}) {
  const { spans, empty } = chunkSpans(meta, ranges);

  if (empty) return { stats: emptyStats(), keys: opts.keys ? [] : null };

  const size = itemsize(meta.dtype);
  let chunksTouched = 1, valuesDecoded = 1, valuesNeeded = 1;

  for (const s of spans) {
    const nChunks = chunksOnAxis(s);
    const nNeeded = s.runs.reduce((total, run) => total +
      (s.step <= 1 ? run.i1 - run.i0 + 1
        : Math.floor((run.i1 - run.i0) / s.step) + 1), 0);
    chunksTouched *= nChunks;
    /* Edge chunks are stored at full chunk shape and padded, per the Zarr
       spec, so a partial edge chunk still decodes a whole chunk's values. */
    valuesDecoded *= nChunks * s.chunk;
    valuesNeeded *= nNeeded;
  }

  const bytesDecoded = valuesDecoded * size;
  const ratio = meta.compressionRatio || DEFAULT_COMPRESSION_RATIO;

  const stats = {
    chunksTouched,
    /* One object per chunk: a Zarr chunk is a separate key, so there is
       nothing to coalesce the way a byte-range read of one file would. */
    requests: chunksTouched,
    bytesDecoded,
    valuesNeeded,
    valuesDecoded,
    readAmplification: valuesDecoded / valuesNeeded,
    bytesCompressed: Math.round(bytesDecoded / ratio),
    /* Always an estimate from this path: a caller may sample stored sizes,
       but only reduceRange measures every chunk actually read. */
    bytesCompressedIsEstimate: true,
  };

  return { stats, keys: opts.keys ? chunkKeys(spans, meta) : null };
}

/**
 * What a block read saves against fetching each touched chunk whole.
 *
 * Counted, never modelled: the blocks a selection needs are enumerated per
 * chunk and summed, because a question over the tropics touches as many blocks
 * as a global one and a single fraction would flatter both. The axes other than
 * the row axis multiply the two totals equally, so they cancel and are left out.
 *
 * An estimate, and labelled one. Blosc decides per chunk whether to compress at
 * all, so this reads the layout of a chunk nobody has fetched yet and assumes
 * the rest match -- which is why `memcpyed` is assumed false here. Twelve ERA5
 * chunks across 1940-2023 and both variables report one layout, with cbytes
 * running 16,749 to 2,349,108 and nothing else varying, so the assumption is a
 * measured one rather than a hopeful one. It can only ever over-promise: the
 * reader probes every chunk on its own and falls back per chunk, so a chunk that
 * cannot be block read costs what it always did.
 *
 * `null` means the block path cannot apply at all, and the card then says
 * nothing rather than show a figure it cannot stand behind.
 */
export function savingVsWholeChunk({ meta, ranges, blocksize, axes }) {
  if (meta.compressor?.id !== 'blosc' || !Number.isInteger(blocksize)
    || blocksize <= 0 || !axes) return null;
  const rowAxis = rowAxisFor({ chunks: meta.chunks, axes });
  if (rowAxis === null) return null;
  const { spans, empty } = chunkSpans(meta, ranges);
  if (empty) return null;

  const nbytes = meta.chunks.reduce((n, c) => n * c, itemsize(meta.dtype));
  const nblocks = Math.ceil(nbytes / blocksize);
  if (nblocks < 2 || nblocks > 256) return null;
  const header = { nbytes, blocksize, nblocks, memcpyed: false };
  const row = spans[rowAxis], rowSize = meta.chunks[rowAxis];
  const rowBytes = meta.chunks.at(-1) * itemsize(meta.dtype);
  let blocksFetched = 0, blocksWhole = 0;
  for (const ci of axisChunkList(row)) {
    const origin = ci * rowSize;
    const parts = row.runs.filter((run) => run.i0 <= origin + rowSize - 1
      && run.i1 >= origin);
    if (parts.length > 1) { blocksWhole += nblocks; blocksFetched += nblocks; continue; }
    const y0 = Math.max(parts[0].i0, origin) - origin;
    const y1 = Math.min(parts[0].i1, origin + rowSize - 1) - origin;
    const { first, last } = blocksForRows({ y0, y1, rowBytes,
      blocksize, nblocks });
    blocksWhole += nblocks;
    blocksFetched += worthBlockReading({ header, first, last })
      && canReframe({ header, first, last }) ? last - first + 1 : nblocks;
  }
  return { blocksFetched, blocksWhole, saved: 1 - blocksFetched / blocksWhole,
    /* From one chunk's layout, before any chunk is read -- the same standing as
       bytesCompressedIsEstimate, and the card prints the word for both. */
    isEstimate: true };
}

/**
 * What the same question would cost if the whole grid had to come down.
 *
 * The comparison the cost card is built on. Without byte ranges a scientist
 * fetches the file and subsets locally, so the honest baseline is every chunk
 * the FULL spatial grid would need over the same timesteps -- not the whole
 * archive, which no workflow downloads, and not the selection, which is what
 * we are measuring against.
 *
 * Time is left exactly as asked. Widening it would compare against a download
 * nobody would do and flatter the figure.
 */
export function wholeGridBytes(meta, ranges, { timeAxis = 0 } = {}) {
  const full = ranges.map((r, i) => (i === timeAxis
    ? r
    : { i0: 0, i1: meta.shape[i] - 1 }));
  return selectChunks(meta, full).stats.bytesCompressed;
}

/**
 * The saving, as one figure, from what we will fetch against the whole file.
 *
 * One function so every adapter reports this the same way. The figure is a
 * RATIO, which is why it survives both sides being estimates: a zarr cost
 * applies the same compression ratio to the selection and to the whole grid,
 * so the ratio cancels and the fraction is exact even though neither byte
 * count is. A GRIB2 index declares every length, so both sides are exact
 * outright -- short only by the final message, whose length the index omits,
 * which understates the saving rather than overstating it.
 *
 * `bytesToFetch` is what the reader will actually ask for, block reads
 * included. For ERA5 that is the whole point: its chunks span the globe, so
 * ranges alone save nothing and every bit of the saving comes from blocks.
 *
 * `null` rather than a number whenever the comparison does not describe a real
 * download: nothing to compare against, an empty selection, or a selection
 * somehow larger than the file. A minus sign on this figure would mean the
 * baseline is wrong, not that the reader is slow.
 */
export function rangeEfficiency({ bytesSelected, bytesWhole, blockSaving = null,
  isEstimate = false }) {
  if (!(bytesWhole > 0) || !(bytesSelected >= 0)) return null;
  /* The block saving applies HERE, not in each adapter: it is part of what the
     reader will fetch, and two adapters multiplying it themselves is how the
     figure drifts from the read it describes. */
  const bytesToFetch = Math.round(bytesSelected * (1 - (blockSaving?.saved ?? 0)));
  if (bytesToFetch > bytesWhole) return null;
  return { bytesToFetch, bytesWhole, saved: 1 - bytesToFetch / bytesWhole,
    isEstimate: isEstimate || (blockSaving?.isEstimate ?? false) };
}

/**
 * The bounding chunk index range on each axis, shared by the cost estimate
 * and the reader so both can apply the same stride to the selected indices.
 *
 * @returns {{ spans: Array<{first,last,i0,i1,chunk,size,step}>, empty: boolean }}
 */
export function chunkSpans(meta, ranges) {
  const { shape, chunks } = meta;

  if (!Array.isArray(shape) || !Array.isArray(chunks))
    throw new Error('meta.shape and meta.chunks must be arrays');
  if (shape.length !== chunks.length)
    throw new Error(`shape has ${shape.length} axes but chunks has ${chunks.length}`);
  if (!Array.isArray(ranges) || ranges.length !== shape.length)
    throw new Error(`expected ${shape.length} ranges, got ${ranges?.length}`);

  const spans = [];
  for (let d = 0; d < shape.length; d++) {
    const n = shape[d], c = chunks[d], r = ranges[d];
    if (!(n > 0) || !(c > 0))
      throw new Error(`axis ${d}: shape and chunk size must be positive`);
    if (!r) return { spans: [], empty: true };

    const runs = rangeRuns(r).map((run) => ({
      i0: clamp(Math.min(run.i0, run.i1), 0, n - 1),
      i1: clamp(Math.max(run.i0, run.i1), 0, n - 1),
    }));
    const i0 = Math.min(...runs.map((run) => run.i0));
    const i1 = Math.max(...runs.map((run) => run.i1));
    if (i1 < i0) return { spans: [], empty: true };

    spans.push({
      first: Math.floor(i0 / c), last: Math.floor(i1 / c),
      i0, i1, runs, chunk: c, size: n,
      /* The bounds can include a chunk with no selected index. Keep the
         stride here so counting and key listing skip that chunk alike. */
      step: Math.max(1, Math.floor(r.step ?? 1)),
    });
  }
  return { spans, empty: false };
}

/** Count distinct chunks holding a selected index on one axis. */
export function chunksOnAxis(span) {
  if (span.runs.length > 1) return axisChunkList(span).length;
  if (span.step <= 1) return span.last - span.first + 1;
  /* At least one chunk width apart means every selected index has a distinct
     chunk, even when step is not a multiple of the chunk width. */
  if (span.step >= span.chunk)
    return Math.floor((span.i1 - span.i0) / span.step) + 1;
  let n = 0, seen = -1;
  /* Only this short-stride case walks selected indices on one axis; walking
     the full chunk grid here would make a cost card slow on every keystroke. */
  for (let i = span.i0; i <= span.i1; i += span.step) {
    const c = Math.floor(i / span.chunk);
    if (c !== seen) { n++; seen = c; }
  }
  return n;
}

/** The zero-cost stats, so callers can fold an empty selection unconditionally. */
export function emptyStats() {
  return {
    chunksTouched: 0, requests: 0, bytesDecoded: 0, valuesNeeded: 0,
    valuesDecoded: 0, readAmplification: 0, bytesCompressed: 0,
    bytesCompressedIsEstimate: false,
  };
}

/** Cartesian product of the touched chunk indices, as store keys. */
function chunkKeys(spans, meta) {
  const sep = meta.dimension_separator ?? '.';
  const total = spans.reduce((n, s) => n * chunksOnAxis(s), 1);
  if (total > MAX_KEYS)
    throw new Error(
      `selection touches ${total.toLocaleString()} chunks; refusing to list ` +
      `more than ${MAX_KEYS.toLocaleString()} keys`);

  let out = [''];
  const axes = spans.map(axisChunkList);
  for (let d = 0; d < axes.length; d++) {
    const next = [];
    for (const prefix of out)
      for (const i of axes[d])
        next.push(d === 0 ? String(i) : prefix + sep + i);
    out = next;
  }
  return out;
}

export function axisChunkList(s) {
  const out = [], seen = new Set();
  for (const run of s.runs) {
    if (s.step <= 1) {
      for (let c = Math.floor(run.i0 / s.chunk); c <= Math.floor(run.i1 / s.chunk); c++)
        if (!seen.has(c)) { out.push(c); seen.add(c); }
    } else {
      for (let i = run.i0; i <= run.i1; i += s.step) {
        const c = Math.floor(i / s.chunk);
        if (!seen.has(c)) { out.push(c); seen.add(c); }
      }
    }
  }
  return out;
}
