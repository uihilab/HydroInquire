import { parentPort } from 'node:worker_threads';
import { decodeModisItem } from '../../lib/sources/modis-stac.mjs';

const decode = async (bytes) => ({ width: 2, height: 2,
  data: bytes[0] === 1
    ? new Uint16Array(bytes.buffer.slice(bytes.byteOffset + 1, bytes.byteOffset + bytes.byteLength))
    : bytes.slice(1) });

parentPort.on('message', async ({ id, task }) => {
  if (task.itemId.includes('die')) process.exit(7);
  try {
    const result = await decodeModisItem(task.read, task.bbox, decode);
    parentPort.postMessage({ id, result });
  } catch (error) { parentPort.postMessage({ id, error: error.message }); }
});
parentPort.postMessage({ ready: true });
