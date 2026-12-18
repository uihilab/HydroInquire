// lib/sources/zarr-worker.mjs
//
// One decode thread for a Zarr store. Fetches a chunk, decompresses it, folds
// it into a private accumulator, and asks for the next chunk index.
//
// Why a thread at all, honestly: it depends on the store. Measured 2026-09-15
// on an M3 Pro, per chunk:
//
//   AORC  [144,128,256] i2/zstd       fetch 110 ms  zstd 9 ms  fold 21 ms
//   ERA5  [1,721,1440]  f4/blosc-lz4  fetch 667 ms  blosc 26 ms  fold 0.1 ms
//
// So decode is 22% of the wall clock on AORC, which is spatially tiled and folds
// 4.7M values a chunk, and 4% on ERA5, which chunks the whole planet per hour
// and folds 338 cells of 1,038,240. This thread is worth roughly 1.3x on the
// first and nothing much on the second. It is built anyway because the pool is
// what lets the next format use the cores at all -- but nobody should expect
// ERA5 to get faster, and the design doc says so.
//
// Only the accumulator crosses back: a decoded AORC chunk is 9 MB and the
// partial result is a few hundred bytes, so the fold happens here.
//
// The selection is NOT re-derived here. ERA5's time coordinate is 1,323,648
// values -- 10.6 MB -- and eleven workers each fetching it would cost more than
// the threading saves. The main thread resolves the ranges once and sends them.

import { parentPort, workerData } from 'node:worker_threads';
import { openStore } from 'hydroslice';
import { makeAcc, makeBucketAcc } from '../fold.mjs';
import { makeChunkFolder, rowsFor } from '../fold-chunk.mjs';
import { combineChunks } from '../derived.mjs';
import { itemsize } from '../chunkstats.mjs';
import { reuseFetch } from '../reuse.mjs';
import { makeMonthly } from '../monthly-store.mjs';

const { url, info, plan, op, cells, bucketCount, resampleOp, infos, derived }
  = workerData;

const fetchImpl = workerData.reuse ? reuseFetch(workerData.reuse) : null;
const store = openStore(url, fetchImpl ? { fetchImpl } : {});
const foldChunk = makeChunkFolder(plan);

const stats = {
  chunksTouched: 0, requests: 0, bytesDecoded: 0, valuesDecoded: 0,
  bytesCompressed: 0,
};
/* One accumulator, or one per day when the read is resampled. Both shapes are
   plain objects of typed arrays, so either structured-clones back unchanged and
   the pool needs to know nothing about the difference. */
const acc = plan.buckets
  ? makeBucketAcc(resampleOp, cells, bucketCount)
  : makeAcc(op, cells);
if (plan.monthlySpec)
  acc.monthly = makeMonthly(plan.monthlySpec.shape, plan.monthlySpec.blockSize);

parentPort.on('message', async (msg) => {
  if (msg.item !== undefined) {
    /* No retry, deliberately: the inline reader has none either, and a chunk
       that cannot be read must fail the same way on both paths. The error
       propagates, the pool returns null, and the question is answered inline
       rather than from a partial fold. */
    const rows = rowsFor(plan, msg.item);
    const chunk = await store.chunk(info, msg.item, rows ? { rows } : undefined);
    /* A derived variable is stored inputs folded into one value per cell.
       The SAME row window to all of them -- they share a chunk grid, checked on
       the main thread before dispatch -- so index i of each names one cell.
       combineChunks is shared with the inline reader rather than repeated here:
       this is the arithmetic that decides what the number means. */
    if (derived && chunk) {
      const chunks = [chunk];
      for (let i = 1; i < infos.length; i++) {
        const other = await store.chunk(infos[i], msg.item, rows ? { rows } : undefined);
        if (!other) { chunks.length = 0; break; }
        chunks.push(other);
        stats.bytesDecoded += other.values.length * itemsize(infos[i].dtype);
      }
      foldChunk(msg.item, chunks.length ? combineChunks(chunks, infos, derived) : null, acc, stats);
      parentPort.postMessage({ ready: true });
      return;
    }
    foldChunk(msg.item, chunk, acc, stats);
    parentPort.postMessage({ ready: true });
    return;
  }
  if (msg.finish) parentPort.postMessage({ done: true, acc,
    stats: { ...stats, ...fetchImpl?.stats } });
});

parentPort.postMessage({ ready: true });
