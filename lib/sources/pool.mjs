// lib/sources/pool.mjs
//
// The decode pool, for whatever format asks for it.
//
// This was inside grib2-file.mjs, keyed to a GRIB2-shaped unit of work -- one
// file per task -- which is why the Zarr reader folded every chunk on the main
// thread however many cores were idle. The registry next door already states
// the intent (lib/sources/index.mjs:5): a format should be an entry in an
// array, not a branch inside a reader. Threading was a branch inside a reader.
//
// What a caller supplies is a worker module and a list of work items. What
// comes back is whatever each worker posted on `finish`, or null when the pool
// could not run -- so every caller keeps its inline reader as the fallback and
// a question is never lost to an infrastructure problem.
//
// Measured on a week of hourly HRRR (168 files) on an M3 Pro, 6 performance and
// 6 efficiency cores:
//
//     serial 25.7s   4 threads 16.2s   6 threads 10.9s
//     11 threads 6.7s   12 threads 6.0s   16 threads 5.2s
//     24 threads 4.8s   32 threads 4.6s
//
// The knee is nearer 16-24 than 11. It is not the default because each thread
// holds one decoded message -- 7.6 MB for HRRR -- and budget.mjs's memory
// ceiling counts one; see peakMemoryBytes. 11 is the share that is safe without
// teaching the gate to count; the rest is available to anyone who measures.

import '../env.mjs';

/**
 * The configured pool width, before any per-series floor.
 *
 * Exported so an operator can be told the setting at startup without the
 * default being worked out in two places -- a hand-copied rule is how the
 * planner prompt ended up contradicting the catalog.
 *
 * Read per call, not once at import. Captured in a module-level const these
 * were fixed at load time, so a caller that set the variable afterwards was
 * silently ignored -- which made a test comparing threaded against serial
 * compare threaded against threaded and pass.
 */
export async function decodeThreads() {
  const env = process.env.HYDROINQUIRE_DECODE_THREADS;
  if (env !== undefined && env !== '') {
    const n = Number(env);
    return { threads: Number.isFinite(n) && n > 0 ? n : 0, pinned: true };
  }
  const os = await import('node:os');
  const cores = os.availableParallelism ? os.availableParallelism() : os.cpus().length;
  return { threads: Math.max(1, cores - 1), pinned: false, cores };
}

/**
 * How wide to run, or 0 to stay on the main thread.
 *
 * @param items    how many units of work there are
 * @param minItems the floor below which threading costs more than it saves
 */
export async function poolWidth(items, minItems) {
  if (items < minItems) return 0;
  const { threads } = await decodeThreads();
  if (threads <= 0) return 0;
  const width = Math.min(threads, items);
  return width >= 2 ? width : 0;
}

/**
 * Run `items` across `width` workers and collect what each posts back.
 *
 * The protocol is three messages. A worker posts `{ ready: true }` when it can
 * take work; the pool answers with `{ item }` or, when the queue is empty,
 * `{ finish: true }`; the worker then posts `{ done: true, ... }` with whatever
 * it accumulated. Only that last payload crosses back -- a decoded HRRR message
 * is 7.6 MB and an accumulator is a few hundred bytes, so the fold has to happen
 * in the worker.
 *
 * A shared queue rather than a static slice of the list, because these cores are
 * not equal: the M3 Pro has 6 performance and 6 efficiency cores, and the
 * efficiency ones run this two to three times slower. Handed a fixed share each,
 * the slow threads finish last and set the total time. Pulling the next item on
 * finishing lets a fast core take two or three for every one a slow core takes,
 * and nobody waits at the end.
 *
 * @returns the workers' payloads, or null when threads could not be started or
 *          one died mid-run. Null means "use the inline reader": a thread that
 *          died leaves a partial answer nobody asked for, so the question is
 *          retried whole rather than answered from what survived.
 */
export async function runPool({ workerUrl, workerData, items, width, onItem }) {
  let Worker;
  try { ({ Worker } = await import('node:worker_threads')); } catch { return null; }

  const queue = items[Symbol.iterator]();
  const results = [];

  /* A worker inherits the parent's execArgv, and some of those flags describe
     how the PARENT was invoked rather than what a child should do. `node
     --input-type=module -e "..."` is the one that bit: the flag is only legal
     for string input, so every worker died on startup with
     ERR_INPUT_TYPE_NOT_ALLOWED and the pool fell back inline -- correctly, but
     silently, which made threading look broken when it was not.
     Stripped rather than cleared, so a genuinely useful flag (a heap size, a
     loader) still reaches the workers. */
  const execArgv = process.execArgv.filter((a) => !a.startsWith('--input-type'));

  let workers;
  try {
    workers = Array.from({ length: width },
      () => new Worker(workerUrl, { workerData, execArgv }));
  } catch { return null; }

  /* Each worker posts `ready` once on boot before it has read anything -- the
     handshake that asks for its first item. Counting that as a finished chunk
     would report progress before a byte had been fetched, so the first one
     from each worker is swallowed. */
  const primed = new Set();

  try {
    await Promise.all(workers.map((w) => new Promise((resolve, reject) => {
      w.on('message', (msg) => {
        if (msg.ready) {
          if (primed.has(w)) onItem?.(); else primed.add(w);
          const next = queue.next();
          if (next.done) w.postMessage({ finish: true });
          else w.postMessage({ item: next.value });
          return;
        }
        if (msg.done) { results.push(msg); resolve(); }
      });
      w.on('error', reject);
      w.on('exit', (code) => { if (code !== 0) reject(new Error(`decode thread exited ${code}`)); });
    })));
  } catch {
    await Promise.all(workers.map((w) => w.terminate().catch(() => {})));
    return null;
  } finally {
    await Promise.all(workers.map((w) => w.terminate().catch(() => {})));
  }

  return results;
}
