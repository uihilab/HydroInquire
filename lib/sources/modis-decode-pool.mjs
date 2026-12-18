import { Worker } from 'node:worker_threads';

/** One answer per item, with a worker kept alive for the next item. */
export async function createModisDecodePool(width, workerUrl) {
  const workers = new Set(), idle = [], queue = [];
  const execArgv = process.execArgv.filter((arg) => !arg.startsWith('--input-type'));
  let closed = false, initializing = true, starting = 0, nextId = 0;

  function unavailable() {
    if (workers.size || starting) return;
    for (const entry of queue.splice(0)) {
      const error = new Error('decode threads unavailable');
      error.unavailable = true;
      entry.reject(error);
    }
  }

  function dispatch() {
    while (idle.length && queue.length) {
      const slot = idle.shift(), entry = queue.shift();
      if (slot.dead) { queue.unshift(entry); continue; }
      slot.current = entry;
      const transfer = Object.values(entry.task.read.bands).map(({ bytes }) => bytes.buffer);
      try { slot.worker.postMessage({ id: entry.id, task: entry.task }, transfer); }
      catch (error) {
        slot.current = null;
        entry.reject(error);
        slot.worker.terminate().catch(() => {});
      }
    }
  }

  function start() {
    starting += 1;
    return new Promise((resolve, reject) => {
      let slot;
      try { slot = { worker: new Worker(workerUrl, { execArgv }), current: null, dead: false, ready: false }; }
      catch (error) { starting -= 1; reject(error); unavailable(); return; }
      workers.add(slot);
      const died = () => {
        if (slot.dead) return;
        slot.dead = true;
        workers.delete(slot);
        const at = idle.indexOf(slot);
        if (at >= 0) idle.splice(at, 1);
        const error = new Error('decode thread exited');
        if (slot.current) { slot.current.reject(error); slot.current = null; }
        if (!slot.ready) { starting -= 1; reject(error); }
        if (!closed && !initializing && slot.ready) start().catch(() => unavailable());
        unavailable();
      };
      slot.worker.on('message', (message) => {
        if (message.ready && !slot.ready) {
          slot.ready = true;
          starting -= 1;
          idle.push(slot);
          resolve();
          dispatch();
          return;
        }
        const entry = slot.current;
        if (!entry || message.id !== entry.id) return;
        slot.current = null;
        if (message.error) {
          const { name, message: text } = typeof message.error === 'string'
            ? { message: message.error } : message.error;
          const error = new Error(text ?? '');
          if (name) error.name = name;
          entry.reject(error);
        }
        else entry.resolve(message.result);
        idle.push(slot);
        dispatch();
      });
      slot.worker.on('error', died);
      slot.worker.on('exit', died);
    });
  }

  try { await Promise.all(Array.from({ length: width }, () => start())); }
  catch {
    closed = true;
    await Promise.all([...workers].map((slot) => slot.worker.terminate().catch(() => {})));
    return null;
  }
  initializing = false;
  return {
    decode: (task) => new Promise((resolve, reject) => {
      queue.push({ id: nextId++, task, resolve, reject });
      dispatch();
      unavailable();
    }),
    close: async () => {
      closed = true;
      await Promise.all([...workers].map((slot) => slot.worker.terminate().catch(() => {})));
    },
  };
}
