import { parentPort } from 'node:worker_threads';
import { decodeModisItem } from '../../lib/sources/modis-stac.mjs';

const decode = async (bytes) => {
  const kind = bytes[0];
  const data = kind === 1
    ? new Uint16Array(bytes.buffer.slice(bytes.byteOffset + 1, bytes.byteOffset + bytes.byteLength))
    : bytes.slice(1);
  return { width: 2, height: 2, data };
};

parentPort.on('message', async ({ id, task }) => {
  try {
    const result = await decodeModisItem(task.read, task.bbox, decode);
    parentPort.postMessage({ id, result });
  } catch (error) { parentPort.postMessage({ id, error: error.message }); }
});
parentPort.postMessage({ ready: true });
