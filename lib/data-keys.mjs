import { AsyncLocalStorage } from 'node:async_hooks';

export const CDS_BASE = 'https://cds.climate.copernicus.eu/api';
const current = new AsyncLocalStorage();

export function parseDataKeys(raw) {
  if (!raw) return null;
  let value;
  try { value = JSON.parse(decodeURIComponent(raw)); }
  catch { throw new Error('Invalid data keys'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || typeof value.cds !== 'string') throw new Error('Invalid data keys');
  return { cds: value.cds };
}

export function withDataKeys(keys, fn) {
  return current.run({ keys, cdsDownloads: new Map() }, fn);
}
export function dataKeys() { return current.getStore()?.keys ?? null; }
export function cdsDownloads() { return current.getStore()?.cdsDownloads ?? null; }

export async function checkCdsKey(key, { fetchImpl = fetch, base = CDS_BASE } = {}) {
  try {
    const response = await fetchImpl(`${base}/profiles/v1/account/verification/pat`, {
      method: 'POST', headers: { 'PRIVATE-TOKEN': key },
    });
    if (response.status === 200) return 'accepted';
    if (response.status === 401 || response.status === 403) return 'rejected';
  } catch { /* Transport errors may contain request headers; never echo them. */ }
  return 'unreachable';
}
