import '../lib/env.mjs';
import assert from 'node:assert/strict';
import { searchItems, signAsset, resolveFamily } from '../lib/stac.mjs';

const apiRoot = 'https://catalog.example/stac/v1';
const assetHosts = ['data.example'];
const bbox = [-125, 24, -66, 50];
const assets = (tile) => Object.fromEntries(['LST_Day_1km', 'QC_Day', 'Clear_sky_days'].map((key) => [
  key, { href: `https://data.example/modis/${tile}/${key}.tif` },
]));
const item = (id, datetime, platform, tile, box = [-110, 30, -100, 40]) => ({
  type: 'Feature', stac_version: '1.0.0', id, collection: 'modis-11A2-061',
  bbox: box, geometry: null,
  properties: { datetime, platform, 'proj:epsg': 32767, 'proj:transform': [1000, 0, 0, 0, -1000, 0] },
  assets: assets(tile), links: [],
});
const response = (body, status = 200, headers = {}) => ({
  status, ok: status >= 200 && status < 300,
  headers: { get: (name) => headers[name.toLowerCase()] ?? null },
  json: async () => body,
  text: async () => JSON.stringify(body),
});

console.log('\nSTAC family discovery');
{
  const first = {
    type: 'FeatureCollection',
    features: [
      item('terra-a', '2010-01-01T00:00:00Z', 'terra', 'h10v04'),
      item('aqua', '2010-01-01T00:00:00Z', 'aqua', 'h10v04'),
      item('outside-window', '2011-01-01T00:00:00Z', 'terra', 'h10v04'),
    ],
    links: [{ rel: 'next', href: `${apiRoot}/search?page=2`, method: 'GET' }],
  };
  const second = { type: 'FeatureCollection', features: [
    item('terra-b', '2010-01-09T00:00:00Z', 'terra', 'h11v04', [-105, 32, -95, 42]),
  ], links: [] };
  const calls = [];
  const found = await searchItems({ family: 'MODIS', bbox, start: '2010-01-01', end: '2010-01-31' }, {
    apiRoot, allowedAssetHosts: assetHosts,
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return response(calls.length === 1 ? first : second);
    },
  });
  assert.deepEqual(found.map(({ id }) => id), ['terra-a', 'terra-b']);
  assert.equal(calls.length, 2);
  assert.equal(new URL(calls[0].url).pathname, '/stac/v1/search');
  const searchBody = JSON.parse(calls[0].init.body);
  assert.equal(searchBody.collections[0], 'modis-11A2-061');
  assert.deepEqual(searchBody.bbox, bbox);
  assert.deepEqual(searchBody.datetime, '2010-01-01T00:00:00.000Z/2010-01-31T23:59:59.999Z');
}

console.log('\nInterval items use start_datetime when datetime is null');
{
  const interval = item('terra-interval', '2010-01-01T00:00:00Z', 'terra', 'h10v04');
  interval.properties.datetime = null;
  interval.properties.start_datetime = '2010-01-01T00:00:00Z';
  interval.properties.end_datetime = '2010-01-08T23:59:59Z';
  const found = await searchItems({ family: 'MODIS', bbox, start: '2010-01-01', end: '2010-01-31' }, {
    apiRoot, allowedAssetHosts: assetHosts,
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async () => response({ type: 'FeatureCollection', features: [interval], links: [] }),
  });
  assert.equal(found[0].id, 'terra-interval');
}

console.log('\nSTAC pagination rejects unsafe destinations before fetching them');
for (const href of [
  'http://catalog.example/stac/v1/search?page=2',
  'file:///etc/passwd',
  'https://127.0.0.1/stac/v1/search?page=2',
  'https://elsewhere.example/stac/v1/search?page=2',
]) {
  let calls = 0;
  await assert.rejects(searchItems({ family: 'MODIS', bbox, start: '2010-01-01', end: '2010-01-31' }, {
    apiRoot, allowedAssetHosts: assetHosts,
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async () => {
      calls += 1;
      return response({ type: 'FeatureCollection', features: [], links: [{ rel: 'next', href }] });
    },
  }), /next|pagination|origin|refused|unsafe/i);
  assert.equal(calls, 1, `must not fetch ${href}`);
}
{
  let calls = 0;
  await assert.rejects(searchItems({ family: 'MODIS', bbox, start: '2010-01-01', end: '2010-01-31' }, {
    apiRoot, allowedAssetHosts: assetHosts,
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async (url) => {
      calls += 1;
      if (calls === 1) return response({ type: 'FeatureCollection', features: [], links: [{ rel: 'next', href: `${apiRoot}/search?page=2` }] });
      return response(null, 302, { location: 'https://elsewhere.example/steal' });
    },
  }), /redirect|origin|host|unsafe/i);
  assert.equal(calls, 2, 'must reject the redirect before requesting its destination');
}

console.log('\nSTAC pagination follows a POST next link whose URL never changes');
{
  /* Planetary Computer's next link is POST .../search?collections=... with only
     body.token changing (verified live 2026-10-07). Keyed on the URL alone,
     page 3 looked like page 2 and a 2003-2020 search died in five seconds. */
  const query = { family: 'MODIS', bbox, start: '2010-01-01', end: '2010-12-31' };
  const sameUrl = `${apiRoot}/search?collections=modis-11A2-061`;
  const page = (n, token) => ({ type: 'FeatureCollection',
    features: [item(`terra-${n}`, `2010-0${n}-01T00:00:00Z`, 'terra', 'h10v04')],
    links: token ? [{ rel: 'next', href: sameUrl, method: 'POST', body: { token } }] : [] });
  const options = (pages, bodies = []) => ({ apiRoot, allowedAssetHosts: assetHosts,
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async (url, init) => {
      bodies.push(init.body);
      return response(pages(bodies.length));
    } });

  const bodies = [];
  const found = await searchItems(query, options((n) => [page(1, 't2'), page(2, 't3'), page(3, null)][n - 1], bodies));
  assert.deepEqual(found.map(({ id }) => id), ['terra-1', 'terra-2', 'terra-3'],
    'three pages on one URL with different tokens are all collected');
  assert.equal(bodies.length, 3);

  await assert.rejects(searchItems(query, options((n) => page(n, 'same-token'))),
    /pagination loop detected/, 'the same token twice is a true repeat');

  const getPages = [
    { type: 'FeatureCollection', features: [item('terra-1', '2010-01-01T00:00:00Z', 'terra', 'h10v04')],
      links: [{ rel: 'next', href: `${apiRoot}/search?page=2`, method: 'GET' }] },
    { type: 'FeatureCollection', features: [item('terra-2', '2010-02-01T00:00:00Z', 'terra', 'h10v04')],
      links: [] },
  ];
  const viaGet = await searchItems(query, options((n) => getPages[n - 1]));
  assert.deepEqual(viaGet.map(({ id }) => id), ['terra-1', 'terra-2'], 'a GET next link still works');
}

console.log('\nTwo production versions of one tile-date keep only the newer');
{
  const query = { family: 'MODIS', bbox, start: '2019-01-01', end: '2019-01-31' };
  const mk = (id, d) => item(id, d, 'terra', 'h07v05');
  const features = [
    mk('MOD11A2.A2019001.h07v05.061.2020352184056', '2019-01-01T00:00:00Z'),
    mk('MOD11A2.A2019001.h07v05.061.2022018132045', '2019-01-01T00:00:00Z'),
    mk('MOD11A2.A2019009.h07v05.061.2020352184057', '2019-01-09T00:00:00Z'),
    mk('MOD11A2.A2019001.h08v05.061.2022018132045', '2019-01-01T00:00:00Z'),
    mk('MOD11A2.A2019001.h08v05.061.2020352184056', '2019-01-01T00:00:00Z'),
  ];
  const found = await searchItems(query, { apiRoot, allowedAssetHosts: assetHosts,
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async () => response({ type: 'FeatureCollection', features, links: [] }) });
  assert.equal(found.length, 3, 'five items, two tile-dates doubled: three remain');
  assert.deepEqual(found.map(({ id }) => id).sort(), [
    'MOD11A2.A2019001.h07v05.061.2022018132045',
    'MOD11A2.A2019001.h08v05.061.2022018132045',
    'MOD11A2.A2019009.h07v05.061.2020352184057']);
}

console.log('\nSTAC input and item validation');
for (const input of [
  { family: 'unknown', bbox, start: '2010-01-01', end: '2010-01-31' },
  { family: 'MODIS', bbox, start: '2010-02-01', end: '2010-01-01' },
]) {
  await assert.rejects(searchItems(input, { apiRoot, allowedAssetHosts: assetHosts, fetchImpl: async () => { throw new Error('should not fetch'); } }), /family|date|window|unsupported/i);
}
for (const invalid of [
  { ...item('no-qa', '2010-01-01T00:00:00Z', 'terra', 'h10v04'), assets: { LST_Day_1km: assets('h10v04').LST_Day_1km } },
  { type: 'FeatureCollection', features: [{ type: 'Feature', id: 'broken', assets: {} }] },
]) {
  await assert.rejects(searchItems({ family: 'MODIS', bbox, start: '2010-01-01', end: '2010-01-31' }, {
    apiRoot, allowedAssetHosts: assetHosts,
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async () => response(invalid),
  }), /asset|item|JSON|response|feature/i);
}
await assert.rejects(searchItems({ family: 'MODIS', bbox, start: '2010-01-01', end: '2010-01-31' }, {
  apiRoot, allowedAssetHosts: assetHosts,
  resolve: async () => [{ address: '93.184.216.34', family: 4 }],
  fetchImpl: async () => ({ ...response(null), json: async () => { throw new Error('invalid JSON'); } }),
}), /JSON|response|parse/i);

console.log('\nFamily names resolve through an alias table, never an inherited property');
{
  const resolve = async () => [{ address: '93.184.216.34', family: 4 }];
  const empty = { type: 'FeatureCollection', features: [], links: [] };
  /* The names a model actually gives for this one collection: its short id,
     its product code, the collection id itself, and the plain-language phrases
     it reaches for when asked what to search. */
  for (const name of ['modis', 'MOD11A2', 'mod11a2.061', 'modis-11A2-061', 'MODIS LST',
    'land surface temperature', '  Daytime Land Surface Temperature  ']) {
    let collections = null;
    await searchItems({ family: name, bbox, start: '2010-01-01', end: '2010-01-31' }, {
      apiRoot, allowedAssetHosts: assetHosts, resolve,
      fetchImpl: async (url, init) => { collections = JSON.parse(init.body).collections; return response(empty); },
    });
    assert.deepEqual(collections, ['modis-11A2-061'], `"${name}" must resolve to the MOD11A2 collection`);
  }
  for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'MOD11A1', '']) {
    await assert.rejects(searchItems({ family: name, bbox, start: '2010-01-01', end: '2010-01-31' }, {
      apiRoot, allowedAssetHosts: assetHosts,
      fetchImpl: async () => { throw new Error('should not fetch'); },
    }), /unsupported data family/, `"${name}" must stay refused`);
  }
}

console.log('\nFamily text resolves by whole-word key terms');
{
  const id = 'modis-11A2-061';
  for (const text of [
    'MODIS daytime land surface temperature 2023 seasonal means contiguous United States',
    'land surface temperature over Texas', 'MOD11A2 8-day composite', 'use modis, please',
  ]) assert.equal(resolveFamily(text), id, `"${text}" must resolve`);
  for (const text of ['MOD11A1 daily LST', 'MODIS MYD11A2 Aqua', 'myd11a2', 'MCD43A3 albedo MODIS'])
    assert.throws(() => resolveFamily(text), /MOD11A2 \(Terra 8-day LST\) only/, `"${text}" must be refused as another product`);
  for (const text of ['modisx', 'precipitation', '', '__proto__', 'constructor', 'toString', 'hasOwnProperty'])
    assert.equal(resolveFamily(text), null, `"${text}" must not resolve`);
  await assert.rejects(searchItems({ family: 'MOD11A1 daily LST', bbox, start: '2010-01-01', end: '2010-01-31' },
    { apiRoot, fetchImpl: async () => { throw new Error('should not fetch'); } }),
  /unsupported data family.*MOD11A2 \(Terra 8-day LST\) only/);
  await assert.rejects(searchItems({ family: 'modisx', bbox, start: '2010-01-01', end: '2010-01-31' },
    { apiRoot, fetchImpl: async () => { throw new Error('should not fetch'); } }), /unsupported data family/);
}

console.log('\nSigning uses one collection token, host-checked and cached in memory');
{
  const resolve = async () => [{ address: '93.184.216.34', family: 4 }];
  const TOKEN_URL = 'https://signer.example/api/sas/v1/token';
  const SIGN_URL = 'https://signer.example/api/sas/v1/sign';
  const T0 = Date.parse('2026-10-07T12:00:00Z');
  const tokenBody = (expiryMs) => ({
    'msft:expiry': new Date(expiryMs).toISOString(),
    token: `st=2026-10-07T11%3A00%3A00Z&se=${encodeURIComponent(new Date(expiryMs).toISOString())}&sp=rl&sig=secret`,
  });
  const isToken = (url) => String(url).startsWith(TOKEN_URL);
  /* A fresh token cache per case, so one case's cached token is never another's hit. */
  const mk = (tokenSteps, extra = {}) => {
    const log = { token: 0, sign: 0, waits: [], urls: [] };
    const opts = {
      resolve, tokenUrl: TOKEN_URL, signUrl: SIGN_URL, allowedAssetHosts: assetHosts,
      tokenCache: new Map(), now: T0, sleep: async (ms) => { log.waits.push(ms); },
      fetchImpl: async (url) => {
        log.urls.push(String(url));
        if (isToken(url)) {
          const step = tokenSteps[Math.min(log.token++, tokenSteps.length - 1)];
          if (step instanceof Error) throw step;
          return step;
        }
        log.sign += 1;
        const href = new URL(url).searchParams.get('href');
        return response({ href: `${href}?se=${encodeURIComponent(new Date(T0 + 600_000).toISOString())}&sig=legacy` });
      },
      ...extra,
    };
    return { log, opts };
  };
  const asset = (n) => `https://data.example/modis/h10v04/${n}.tif`;

  {
    const { log, opts } = mk([response(tokenBody(T0 + 3_600_000))]);
    const signed = await Promise.all(Array.from({ length: 100 }, (_, i) => signAsset(asset(`a${i}`), opts)));
    assert.equal(log.token, 1, '100 concurrent signs make one token request');
    assert.equal(log.sign, 0, 'no per-href sign request when the token works');
    for (let i = 0; i < 100; i += 1) await signAsset(asset(`b${i}`), opts);
    assert.equal(log.token, 1, '100 more sequential signs still make one token request');
    assert.equal(log.urls[0], `${TOKEN_URL}/data/modis`,'keyed by account/container from the href');
    assert.equal(signed[0].expiresAt, T0 + 3_600_000);
  }
  {
    const { log, opts } = mk([response(tokenBody(T0 + 3_600_000))]);
    await signAsset(asset('x'), opts);
    await signAsset(asset('y'), { ...opts, now: T0 + 3_600_000 - 61_000 });
    assert.equal(log.token, 1, 'still cached 61 s before expiry');
    await signAsset(asset('z'), { ...opts, now: T0 + 3_600_000 - 60_000 });
    assert.equal(log.token, 2, 'refetched at expiry minus 60 s');
  }
  {
    const { log, opts } = mk([response({}, 429), response(tokenBody(T0 + 3_600_000))]);
    const signed = await signAsset(asset('t'), opts);
    assert.equal(log.token, 2, '429 then 200 on the token request succeeds');
    assert.equal(log.sign, 0);
    assert.deepEqual(log.waits, [500]);
    assert.ok(signed.href.includes('sig=secret'));
  }
  {
    const { log, opts } = mk([response({}, 504)]);
    const signed = await signAsset(asset('fb'), opts);
    assert.equal(log.token, 3, 'the token is tried three times');
    assert.equal(log.sign, 1, 'then the per-href /sign is used once for that href');
    assert.ok(signed.href.includes('sig=legacy'));
    assert.deepEqual(log.waits, [500, 1500]);
  }
  {
    const { opts } = mk([response(tokenBody(T0 + 3_600_000))]);
    const href = `${asset('keep')}?x=1`;
    const signed = await signAsset(href, opts);
    const url = new URL(signed.href);
    assert.equal(url.host, 'data.example');
    assert.equal(url.pathname, '/modis/h10v04/keep.tif');
    assert.equal(url.searchParams.get('x'), '1', 'an existing query param is kept');
    assert.equal(url.searchParams.get('sig'), 'secret');
    assert.ok(signed.href.includes('sig='));
    const clash = await signAsset(`${asset('clash')}?sig=mine`, opts);
    assert.equal(new URL(clash.href).searchParams.get('sig'), 'mine', 'an existing param is not clobbered');
  }
  {
    const { log, opts } = mk([response(tokenBody(T0 + 3_600_000))]);
    await assert.rejects(signAsset('https://elsewhere.example/asset.tif', opts), /host|asset|allow/i);
    assert.equal(log.token + log.sign, 0, 'a disallowed host is refused before any request');
  }
  {
    /* Negative cache: after a token failure the per-href /sign is used straight
       away for 30 s, without three more token attempts per asset. */
    const { log, opts } = mk([response({}, 504)]);
    await signAsset(asset('n1'), opts);
    assert.equal(log.token, 3);
    await signAsset(asset('n2'), { ...opts, now: T0 + 29_000 });
    assert.equal(log.token, 3, 'no new token attempt inside the 30 s window');
    assert.equal(log.sign, 2, 'each asset in the window uses /sign');
    await signAsset(asset('n3'), { ...opts, now: T0 + 30_000 });
    assert.equal(log.token, 6, 'the token is tried again after 30 s');
  }
  {
    const { log, opts } = mk([response({}, 403)]);
    const signed = await signAsset(asset('forbid'), opts);
    assert.equal(log.token, 1, 'a 4xx other than 429 is not retried');
    assert.equal(log.sign, 1, 'and falls back');
    assert.ok(signed.href.includes('sig=legacy'));
  }
  {
    const { log, opts } = mk([response({ token: 'sig=a' })]);
    await signAsset(asset('noexp'), opts);
    assert.equal(log.sign, 1, 'a token reply without a valid expiry is a failure and falls back');
  }
}

console.log('\nThe /sign fallback retries throttling and transient errors, and nothing else');
{
  const expires = new Date(Date.now() + 60_000).toISOString();
  const resolve = async () => [{ address: '93.184.216.34', family: 4 }];
  const TOKEN_URL = 'https://signer.example/api/sas/v1/token';
  /* The token endpoint is made to fail outright, so what is under test is the
     fallback's own retry policy. */
  const base = { resolve, signUrl: 'https://signer.example/api/sas/v1/sign', allowedAssetHosts: assetHosts,
    tokenUrl: TOKEN_URL };
  const hrefFor = (name) => `https://data.example/modis/retry/${name}.tif`;
  const ok = (href) => response({ href: `${href}?se=${encodeURIComponent(expires)}&sig=secret` });
  const scripted = (steps) => {
    const log = { calls: 0, waits: [] };
    return {
      log,
      opts: {
        ...base, tokenCache: new Map(),
        sleep: async (ms) => { log.waits.push(ms); },
        fetchImpl: async (url) => {
          if (String(url).startsWith(TOKEN_URL)) return response({}, 403);
          const step = steps[log.calls++];
          if (step instanceof Error) throw step;
          return step;
        },
      },
    };
  };

  {
    const href = hrefFor('throttled');
    const { log, opts } = scripted([response({}, 429), ok(href)]);
    const signed = await signAsset(href, opts);
    assert.ok(signed.href.startsWith(href));
    assert.equal(log.calls, 2, '429 then 200 succeeds on the second call');
    assert.deepEqual(log.waits, [500]);
  }
  {
    const href = hrefFor('network');
    const { log, opts } = scripted([new TypeError('fetch failed'), ok(href)]);
    await signAsset(href, opts);
    assert.equal(log.calls, 2, 'a network error is retried');
  }
  {
    const { log, opts } = scripted([response({}, 504), response({}, 504), response({}, 504), response({}, 504)]);
    await assert.rejects(signAsset(hrefFor('down'), opts), /504.*3 attempts|3 attempts.*504/);
    assert.equal(log.calls, 3, 'three attempts in all, never a fourth');
    assert.deepEqual(log.waits, [500, 1500]);
  }
  {
    const { log, opts } = scripted([response({}, 403), ok(hrefFor('forbidden'))]);
    await assert.rejects(signAsset(hrefFor('forbidden'), opts), /403/);
    assert.equal(log.calls, 1, 'a 4xx other than 429 is not retried');
  }
  {
    const href = hrefFor('retry-after');
    const { log, opts } = scripted([response({}, 429, { 'retry-after': '2' }), ok(href)]);
    await signAsset(href, opts);
    assert.deepEqual(log.waits, [2000], 'Retry-After seconds are honoured');
  }
  {
    const href = hrefFor('retry-after-capped');
    const { log, opts } = scripted([response({}, 429, { 'retry-after': '120' }), ok(href)]);
    await signAsset(href, opts);
    assert.deepEqual(log.waits, [5000], 'a long Retry-After is capped at 5 s');
  }
  {
    const { opts } = scripted([]);
    await assert.rejects(signAsset('https://data.example/modis/h10v04/QC_Day.tif', {
      ...opts, fetchImpl: async (url) => String(url).startsWith(TOKEN_URL) ? response({}, 403)
        : response({ href: `https://elsewhere.example/file?se=${encodeURIComponent(expires)}` }),
    }), /host|asset|allow/i);
  }
}

/* Live: the whole chain, search to temperature.

   The catalogue half always worked -- a real window returns real MOD11A2 items
   carrying LST_Day_1km, QC_Day and Clear_sky_days. The reading half used to
   throw a bare TypeError, because HydroSlice decoded TIFF Deflate as raw when the
   spec's is zlib. HydroSlice now reads both, so this requires a plausible
   temperature rather than tolerating a readable failure: a read that does not
   land is a regression, not a state to describe. Set HYDROINQUIRE_OFFLINE=1 to
   skip it. */
if (process.env.HYDROINQUIRE_OFFLINE === '1') {
  console.log('\n(live STAC test skipped: offline)');
} else {
  const { readModisItems } = await import('../lib/sources/modis-stac.mjs');
  const liveBbox = [-100, 30, -99, 31];
  const liveItems = await searchItems({ family: 'modis', bbox: liveBbox,
    start: '2018-07-01', end: '2018-07-31' });
  assert.ok(liveItems.length > 0, 'the catalogue must return items for a real window');
  for (const band of ['LST_Day_1km', 'QC_Day', 'Clear_sky_days'])
    assert.ok(liveItems[0].assets?.[band]?.href,
      `the collection must publish ${band}, which the reader requires`);

  const live = await readModisItems([liveItems[0]], { bbox: liveBbox,
    plan: { bbox: liveBbox, time: { start: '2018-07-01', end: '2018-07-31' },
      reduce: { op: 'mean', over: ['time'] } } });
  const kelvin = [...live.cells.values()]
    /* The reader folds days into the requested cell mean. */
    .flatMap((c) => [...c.accumulators.values()].map((g) => g.sum / g.weight));
  assert.ok(kelvin.length > 0,
    `the read must land; got ${live.stats.filesFailed} failed file(s): ${String(live.stats.failures[0]?.reason ?? 'no reason given').replace(/\?\S*/g, '?<redacted>')}`);
  /* 14750 fails this, and so does 295 degrees C: the two ways this can be
     wrong while still looking like a number. */
  assert.ok(kelvin[0] > 250 && kelvin[0] < 340,
    `a July land surface temperature in K, got ${kelvin[0]}`);
  console.log(`\nlive: ${liveItems.length} items, first cell ${kelvin[0].toFixed(2)} K`);
}

console.log('STAC tests passed');
