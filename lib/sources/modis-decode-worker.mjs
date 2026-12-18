import { parentPort } from 'node:worker_threads';
import { extractGrid } from 'hydroslice';
import { decodeModisItem } from './modis-stac.mjs';

parentPort.on('message', async ({ id, task }) => {
  try {
    const result = await decodeModisItem(task.read, task.bbox, extractGrid);
    parentPort.postMessage({ id, result });
  } catch (error) {
    /* The name crosses too: a live COG once threw a TypeError with no message,
       and "TypeError with no message" is the only clue such a failure gives. */
    parentPort.postMessage({ id, error: { name: error?.name, message: error?.message ?? String(error) } });
  }
});
parentPort.postMessage({ ready: true });
