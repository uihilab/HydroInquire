import { assertSafeUrl, checkUrl } from './sources/safety.mjs';

const API_ROOT = 'https://planetarycomputer.microsoft.com/api/stac/v1';
const SIGN_URL = 'https://planetarycomputer.microsoft.com/api/sas/v1/sign';
const TOKEN_URL = 'https://planetarycomputer.microsoft.com/api/sas/v1/token';
/* Every name a model (or a person) gives for the one collection this module
   serves. Asked which collection to search, a model answers "MOD11A2" or
   "daytime land surface temperature", not the exact key `modis`, and a lookup
   that accepts only that key refused both. A Map keyed by the normalised name,
   so membership is real membership: `__proto__`, `constructor` and `toString`
   are not keys here and stay refused. */
const COLLECTION_ID = 'modis-11A2-061';
const COLLECTIONS = new Map([
  'modis', 'mod11a2', 'mod11a2.061', COLLECTION_ID, 'modis lst',
  'land surface temperature', 'daytime land surface temperature',
].map((name) => [name.toLowerCase(), COLLECTION_ID]));
const DEFAULT_ASSET_HOSTS = ['modiseuwest.blob.core.windows.net'];
const REQUIRED_ASSETS = ['LST_Day_1km', 'QC_Day', 'Clear_sky_days'];
const signCache = new Map();

function fail(message) { throw new Error(message); }

/** A message with the query string of every http(s) URL replaced. A signed
    asset URL carries its SAS token there (st=, sig=), and an error from the
    reader quotes the URL it fetched; the path stays, since it names the asset. */
export function redactUrls(message) {
  return String(message ?? '').replace(/(https?:\/\/[^\s?#"'<>]*)\?[^\s"'<>]*/gi, '$1?<redacted>');
}

function dateBoundary(value, end = false) {
  const raw = String(value ?? '');
  const date = /^\d{4}-\d{2}-\d{2}$/.test(raw)
    ? `${raw}T${end ? '23:59:59.999' : '00:00:00.000'}Z`
    : raw;
  const time = Date.parse(date);
  if (!Number.isFinite(time)) fail(`invalid ${end ? 'end' : 'start'} date: ${raw}`);
  return new Date(time).toISOString();
}

const OTHER_PRODUCT = /^(?:mod|myd|mcd|mxd)\d{2}[a-z]\d$/;

/** The collection id a family text names, or null. An exact alias wins; failing
    that, a whole-word key term in a longer sentence (a model puts its whole
    query in the family field). Throws when the text names a different MODIS
    product explicitly. Whole words only, so "modisx" does not match, and an
    inherited property name can never match. */
export function resolveFamily(text) {
  const name = String(text ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  const exact = COLLECTIONS.get(name);
  if (exact) return exact;
  const words = name.split(/[^a-z0-9]+/).filter(Boolean);
  const other = words.find((w) => OTHER_PRODUCT.test(w) && w !== 'mod11a2');
  if (other) fail(`unsupported data family "${text}": this project supports MOD11A2 (Terra 8-day LST) only`);
  if (words.includes('modis') || words.includes('mod11a2') || /\bland surface temperature\b/.test(name))
    return COLLECTION_ID;
  return null;
}

function validateQuery({ family, bbox, start, end, platform = 'terra' }) {
  const collection = resolveFamily(family);
  if (!collection) fail(`unsupported data family "${family ?? ''}"; supported families: MODIS`);
  if (!Array.isArray(bbox) || bbox.length !== 4 || bbox.some((n) => !Number.isFinite(Number(n))))
    fail('bbox must be [west, south, east, north]');
  const box = bbox.map(Number);
  if (box[0] >= box[2] || box[1] >= box[3] || box[1] < -90 || box[3] > 90)
    fail('bbox bounds are reversed or outside valid longitude/latitude ranges');
  const from = dateBoundary(start);
  const to = dateBoundary(end, true);
  if (Date.parse(from) > Date.parse(to)) fail('start date must not be after end date');
  const selectedPlatform = String(platform).toLowerCase();
  if (!['terra', 'aqua'].includes(selectedPlatform)) fail(`unsupported MODIS platform "${platform}"`);
  return { collection, bbox: box, datetime: `${from}/${to}`, from: Date.parse(from), to: Date.parse(to), platform: selectedPlatform };
}

function trustedUrl(raw, base, allowedHosts, label) {
  let url;
  try { url = new URL(raw, base); } catch { fail(`${label} is not a valid URL`); }
  const checked = checkUrl(url.href);
  if (!checked.ok) fail(`${label} was refused: ${checked.reason}`);
  if (url.protocol !== 'https:') fail(`${label} must use HTTPS`);
  if (!allowedHosts.includes(url.hostname)) fail(`${label} host is not allowlisted`);
  return url;
}

async function assertTrustedUrl(url, resolve) {
  await assertSafeUrl(url.href, resolve ? { resolve } : {});
}

function apiUrl(raw, root, label, base = root) {
  let url;
  try { url = new URL(raw, base); } catch { fail(`${label} is not a valid URL`); }
  const rootUrl = new URL(root);
  const checked = checkUrl(url.href);
  if (!checked.ok || url.protocol !== 'https:' || url.origin !== rootUrl.origin ||
      !url.pathname.startsWith(rootUrl.pathname.replace(/\/$/, '') + '/'))
    fail(`${label} must stay on the configured STAC API origin and path`);
  return url;
}

async function apiFetch(raw, { root, fetchImpl, resolve, method = 'GET', body, label = 'STAC request' }) {
  let url = apiUrl(raw, root, label);
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    await assertTrustedUrl(url, resolve);
    const init = { method, redirect: 'manual', headers: { accept: 'application/geo+json, application/json' } };
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const response = await fetchImpl(url.href, init);
    const location = response.headers?.get?.('location');
    if (response.status >= 300 && response.status < 400 && location) {
      if (redirects === 5) fail(`${label} exceeded the redirect limit`);
      url = apiUrl(location, root, `${label} redirect`, url.href);
      continue;
    }
    if (!response.ok) fail(`${label} returned HTTP ${response.status}`);
    try { return await response.json(); }
    catch { fail(`${label} returned invalid JSON`); }
  }
  fail(`${label} could not be fetched`);
}

function validItem(item, collection, allowedAssetHosts) {
  if (!item || item.type !== 'Feature' || item.collection !== collection || typeof item.id !== 'string')
    fail('STAC response contains an invalid item or unexpected collection');
  /* Planetary Computer MOD11A2 items are interval features: `datetime` is
     null, while start_datetime/end_datetime carry the 8-day period. */
  const datetime = Date.parse(item.properties?.datetime ?? item.properties?.start_datetime ?? '');
  if (!Number.isFinite(datetime)) fail(`STAC item ${item.id} has no valid datetime`);
  if (!item.properties?.platform) fail(`STAC item ${item.id} has no platform metadata`);
  for (const key of REQUIRED_ASSETS) {
    const href = item.assets?.[key]?.href;
    if (typeof href !== 'string') fail(`STAC item ${item.id} is missing required asset ${key}`);
    trustedUrl(href, undefined, allowedAssetHosts, `STAC asset ${key}`);
  }
  if (!Array.isArray(item.bbox) || item.bbox.length < 4 || item.bbox.some((n) => !Number.isFinite(Number(n))))
    fail(`STAC item ${item.id} has no valid bbox`);
  return { datetime, platform: String(item.properties.platform).toLowerCase(), bbox: item.bbox.map(Number) };
}

function intersects(a, b) {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

/* A reprocessed granule is listed beside the one it replaces, under the same
   product, date, tile and collection (MOD11A2.A2019001.h07v05.061.) and only the
   production timestamp after them differs. Reading both reads the tile-date twice
   and mixes old and new values, so keep the latest timestamp. An id of another
   shape is kept as it is. */
function latestVersions(items) {
  const best = new Map();
  const out = [];
  for (const item of items) {
    const parts = String(item.id).split('.');
    if (parts.length !== 5 || !/^[0-9]+$/.test(parts[4])) { out.push(item); continue; }
    const key = parts.slice(0, 4).join('.');
    const held = best.get(key);
    if (!held) { best.set(key, { item, stamp: parts[4] }); continue; }
    if (parts[4].length > held.stamp.length || (parts[4].length === held.stamp.length && parts[4] > held.stamp))
      best.set(key, { item, stamp: parts[4] });
  }
  return [...out, ...[...best.values()].map((v) => v.item)];
}

/** Discover compatible MODIS items. Signed credentials are deliberately not added here. */
export async function searchItems(query, opts = {}) {
  const checked = validateQuery(query);
  const root = opts.apiRoot ?? API_ROOT;
  const allowedAssetHosts = opts.allowedAssetHosts ?? DEFAULT_ASSET_HOSTS;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const searchUrl = apiUrl(`${root.replace(/\/$/, '')}/search`, root, 'STAC search URL');
  const body = {
    collections: [checked.collection], bbox: checked.bbox, datetime: checked.datetime,
    limit: 1000,
  };
  const items = [];
  const seenPages = new Set();
  let url = searchUrl.href, method = 'POST', nextBody = body;
  for (let pages = 0; url && pages < 100; pages += 1) {
    url = apiUrl(url, root, 'STAC pagination URL').href;
    /* A page is the request, not the URL: Planetary Computer's next link is a
       POST to one unchanging URL and only body.token moves. */
    const pageKey = `${method} ${url} ${JSON.stringify(nextBody ?? null)}`;
    if (seenPages.has(pageKey)) fail('STAC pagination loop detected');
    seenPages.add(pageKey);
    const page = await apiFetch(url, { root, fetchImpl, resolve: opts.resolve, method, body: nextBody, label: 'STAC search' });
    if (!page || page.type !== 'FeatureCollection' || !Array.isArray(page.features))
      fail('STAC search returned an invalid FeatureCollection response');
    for (const item of page.features) {
      const meta = validItem(item, checked.collection, allowedAssetHosts);
      if (meta.platform === checked.platform && meta.datetime >= checked.from && meta.datetime <= checked.to &&
          intersects(meta.bbox, checked.bbox)) items.push(item);
    }
    const next = page.links?.find((link) => link?.rel === 'next');
    if (!next) { url = null; break; }
    url = apiUrl(next.href, root, 'STAC next link', url).href;
    method = String(next.method ?? 'GET').toUpperCase();
    if (!['GET', 'POST'].includes(method)) fail(`unsupported STAC pagination method ${method}`);
    nextBody = method === 'POST' ? (next.body ?? body) : undefined;
  }
  if (url) fail('STAC pagination exceeded 100 pages');
  return latestVersions(items).sort((a, b) => {
    const startA = Date.parse(a.properties.datetime ?? a.properties.start_datetime);
    const startB = Date.parse(b.properties.datetime ?? b.properties.start_datetime);
    return startA - startB || a.id.localeCompare(b.id);
  });
}

/* Planetary Computer's signing endpoint throttles (429) and intermittently
   answers 5xx; one such answer used to fail a whole read, and test-stac's live
   block with it. Those, and a dropped connection, are worth waiting out; any
   other 4xx is a real refusal and retrying it only repeats it. Three attempts in
   all, 500 ms then 1500 ms apart -- or the server's own Retry-After, capped at
   5 s so a hostile or mistaken header cannot stall a read for minutes. */
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const SIGN_ATTEMPTS = 3;
const SIGN_WAITS_MS = [500, 1500];
const MAX_WAIT_MS = 5000;

function retryWait(response, attempt) {
  /* Number(null) is 0, so an absent header must be ruled out before converting. */
  const header = response?.headers?.get?.('retry-after');
  const seconds = header == null || header === '' ? NaN : Number(header);
  const wait = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : SIGN_WAITS_MS[attempt] ?? MAX_WAIT_MS;
  return Math.min(wait, MAX_WAIT_MS);
}

async function signRequest(url, opts) {
  const sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const send = opts.fetchImpl ?? globalThis.fetch;
  for (let attempt = 0; ; attempt += 1) {
    const last = attempt + 1 >= SIGN_ATTEMPTS;
    let response;
    try {
      response = await send(url, { method: 'GET', redirect: 'error', headers: { accept: 'application/json' } });
    } catch (e) {
      if (last) fail(`SAS signing failed after ${SIGN_ATTEMPTS} attempts: ${e.message}`);
      await sleep(retryWait(null, attempt));
      continue;
    }
    if (response.ok) return response;
    if (!RETRY_STATUS.has(response.status)) fail(`SAS signing returned HTTP ${response.status}`);
    if (last) fail(`SAS signing returned HTTP ${response.status} after ${SIGN_ATTEMPTS} attempts`);
    await sleep(retryWait(response, attempt));
  }
}

const TOKEN_CACHE = new Map();
const TOKEN_FAILURE_MS = 30_000;

/* One container SAS per storage container, not one signature per asset: a CONUS year
   is 2,250 assets, and the per-href endpoint throttled long before they were
   done. The token is appended to every asset href in that container, as the
   official planetary-computer client does. It is keyed by the href's own
   account and container, NOT by collection: /token/{collection} returns a SAS
   for the collection's msft:container (modis-061), while the assets live in
   modis-061-cogs, and reading with it gave 403. Cached until 60 s before expiry,
   and the in-flight request is shared so concurrent assets cost one call. */
async function collectionToken(source, opts = {}) {
  const account = source.hostname.split('.')[0];
  const container = source.pathname.split('/')[1] ?? '';
  if (!account || !container) fail('MODIS asset href has no storage container');
  const collection = `${account}/${container}`;
  const now = opts.now ?? Date.now();
  const cache = opts.tokenCache ?? TOKEN_CACHE;
  const hit = cache.get(collection);
  if (hit?.promise) return hit.promise;
  if (hit?.token && hit.expiresAt - 60_000 > now) return hit;
  if (hit?.failedAt && now - hit.failedAt < TOKEN_FAILURE_MS) fail(hit.error);

  const base = (opts.tokenUrl ?? TOKEN_URL).replace(/\/$/, '');
  const url = new URL(`${base}/${encodeURIComponent(account)}/${encodeURIComponent(container)}`);
  const checked = checkUrl(url.href);
  if (!checked.ok || url.protocol !== 'https:') fail('SAS token endpoint is not a safe HTTPS URL');

  const promise = (async () => {
    await assertTrustedUrl(url, opts.resolve);
    const response = await signRequest(url.href, opts);
    let body;
    try { body = await response.json(); } catch { fail('SAS token endpoint returned invalid JSON'); }
    const token = typeof body?.token === 'string' ? body.token.replace(/^\?/, '') : '';
    const expiresAt = Date.parse(body?.['msft:expiry'] ?? '');
    if (!token) fail('SAS token endpoint returned no token');
    if (!Number.isFinite(expiresAt) || expiresAt <= now) fail('SAS token has no valid future expiry');
    return { token, params: new URLSearchParams(token), expiresAt };
  })();
  cache.set(collection, { promise });
  try {
    const value = await promise;
    cache.set(collection, value);
    return value;
  } catch (e) {
    /* Remembered briefly so a down endpoint costs one set of retries, not one
       per asset. */
    cache.set(collection, { failedAt: now, error: e.message });
    throw e;
  }
}

/** Whether this href is on a host signAsset signs: an https URL whose host is on
    the allowed list. Anything else is read as it is. */
export function isSignableAsset(href, allowedAssetHosts = DEFAULT_ASSET_HOSTS) {
  try {
    const u = new URL(href);
    return u.protocol === 'https:' && allowedAssetHosts.includes(u.hostname);
  } catch { return false; }
}

/** Sign a catalog asset for immediate in-memory use; never persist this href. */
export async function signAsset(href, opts = {}) {
  const allowedAssetHosts = opts.allowedAssetHosts ?? DEFAULT_ASSET_HOSTS;
  const source = trustedUrl(href, undefined, allowedAssetHosts, 'MODIS asset');
  const key = source.href;
  const now = opts.now ?? Date.now();
  const cached = signCache.get(key);
  if (cached && cached.expiresAt > now + 30_000) return cached;

  let token = null;
  try {
    token = await collectionToken(source, opts);
  } catch {
    /* Fallback only: the per-href /sign endpoint below, used when the
       collection token could not be had after its retries. */
  }
  if (token) {
    const signed = new URL(source.href);
    for (const [name, value] of token.params) if (!signed.searchParams.has(name)) signed.searchParams.set(name, value);
    if (signed.hostname !== source.hostname) fail('signed MODIS asset changed to an unapproved host');
    return { href: signed.href, expiresAt: token.expiresAt };
  }

  const signUrl = opts.signUrl ?? SIGN_URL;
  const signer = new URL(signUrl);
  const checkedSigner = checkUrl(signer.href);
  if (!checkedSigner.ok || signer.protocol !== 'https:') fail('SAS signing endpoint is not a safe HTTPS URL');
  await assertTrustedUrl(signer, opts.resolve);
  signer.searchParams.set('href', key);
  const response = await signRequest(signer.href, opts);
  let result;
  try { result = await response.json(); } catch { fail('SAS signing returned invalid JSON'); }
  const signed = trustedUrl(result?.href, undefined, allowedAssetHosts, 'signed MODIS asset');
  if (signed.hostname !== source.hostname) fail('signed MODIS asset changed to an unapproved host');
  const rawExpiry = result.expiresAt ?? result.expires_at ?? signed.searchParams.get('se');
  const expiresAt = typeof rawExpiry === 'number' ? rawExpiry : Date.parse(rawExpiry ?? '');
  if (!Number.isFinite(expiresAt) || expiresAt <= now) fail('signed MODIS asset has no valid future expiry');
  const signedAsset = { href: signed.href, expiresAt };
  signCache.set(key, signedAsset);
  return signedAsset;
}
