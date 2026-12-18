#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseStations, parseInventory, stationIndex, stationsIn, stationCost,
  readStation, stationClimatology, stationSeasonSeries, stationsCanAnswer } from '../lib/ghcn.mjs';

const stationLine = (id, lat, lon, elevation, name) =>
  `${id.padEnd(11)} ${lat.toFixed(4).padStart(8)} ${lon.toFixed(4).padStart(9)} ${elevation.toFixed(1).padStart(6)}    ${name.padEnd(30)}`;
const inventoryLine = (id, lat, lon, element, first, last) =>
  `${id.padEnd(11)} ${lat.toFixed(4).padStart(8)} ${lon.toFixed(4).padStart(9)} ${element} ${first} ${last}`;
const stationText = [stationLine('SZ000006717', 46.8700, 9.5300, 556.0, 'CHUR'),
  stationLine('MISS0000001', 46.0000, 10.0000, -999.9, 'MISSING'),
  stationLine('OUT00000001', 46.0000, 12.0000, 1200.0, 'OUTSIDE')].join('\n');
const inventoryText = [
  inventoryLine('SZ000006717', 46.87, 9.53, 'TMAX', 1864, 2026),
  inventoryLine('SZ000006717', 46.87, 9.53, 'TMIN', 1864, 2026),
  inventoryLine('MISS0000001', 46, 10, 'TMAX', 1991, 2020),
  inventoryLine('MISS0000001', 46, 10, 'TMIN', 1991, 2020),
  inventoryLine('OUT00000001', 46, 12, 'TMAX', 1991, 2020),
  inventoryLine('OUT00000001', 46, 12, 'TMIN', 1991, 2020),
  inventoryLine('OLD00000001', 46, 9, 'TMAX', 1949, 1949),
  inventoryLine('OLD00000001', 46, 9, 'TMIN', 1949, 1949),
].join('\n');
const parsedStations = parseStations(stationText);
assert(parsedStations.size > 0, 'parsed stations must be non-empty');
assert.equal(parsedStations.get('SZ000006717').name, 'CHUR');
assert.equal(parsedStations.get('MISS0000001').elevation, -999.9);
const parsedInventory = parseInventory(inventoryText);
assert(parsedInventory.size > 0, 'parsed inventory must be non-empty');
assert.deepEqual(parsedInventory.get('SZ000006717').TMAX, [1864, 2026]);
const exampleInventory = parseInventory('ACW00011604  17.1167  -61.7833 TMAX 1949 1949');
assert(exampleInventory.size > 0, 'sample inventory selection must be non-empty');
assert.deepEqual(exampleInventory.get('ACW00011604').TMAX, [1949, 1949]);
const polygon = { type: 'Polygon', coordinates: [[[9, 45], [11, 45], [11, 47], [9, 47], [9, 45]]] };
const selected = stationsIn({ stations: parsedStations, inventory: parsedInventory }, polygon,
  [9, 45, 13, 47], { years: [1991, 2020], elements: ['TMAX', 'TMIN'] });
assert(selected.length > 0, 'selected stations must be non-empty');
assert.deepEqual(selected.map((s) => s.id), ['SZ000006717', 'MISS0000001']);

let fetched = 0;
const fakeFetch = async (url, opts = {}) => {
  if (url.endsWith('ghcnd-stations.txt')) { fetched++; return new Response(stationText); }
  if (url.endsWith('ghcnd-inventory.txt')) { fetched++; return new Response(inventoryText); }
  if (opts.method === 'HEAD') return new Response(null, { headers: { 'content-length': '1234' } });
  return new Response(['ID,DATE,ELEMENT,DATA_VALUE,M_FLAG,Q_FLAG,S_FLAG,OBS_TIME',
    'SZ000006717,19910101,TMAX,200,,,S,', 'SZ000006717,19910101,TMIN,100,,,S,',
    'SZ000006717,19910102,TMAX,400,,X,S,', 'SZ000006717,19910102,TMIN,100,,,S,'].join('\n'));
};
const cacheDir = mkdtempSync(join(tmpdir(), 'hydroinquire-ghcn-'));
const index = await stationIndex({ fetchImpl: fakeFetch, cacheDir, now: Date.now() });
assert(index.stations.size > 0, 'indexed stations must be non-empty');
assert.equal(fetched, 2);
assert(index.bytesFetched > 0);
const cached = await stationIndex({ fetchImpl: fakeFetch, cacheDir, now: Date.now() });
assert(cached.stations.size > 0, 'cached stations must be non-empty');
assert.equal(cached.bytesFetched, 0);
assert.equal(fetched, 2);
const cost = await stationCost(['SZ000006717'], { fetchImpl: fakeFetch });
assert.equal(cost.files, 1);
assert.equal(cost.bytes, 1234);
const read = await readStation('SZ000006717', { fetchImpl: fakeFetch, years: [1991, 1991] });
assert(read.daily.size > 0, 'daily selection must be non-empty');
assert.equal(read.daily.get('19910101').tmax, 20);
assert.equal(read.daily.get('19910102').tmax, undefined);

const daily = new Map();
for (const year of [1991, 1992, 1993]) {
  const days = year === 1993 ? 255 : (year === 1992 ? 366 : 365);
  for (let d = 0; d < days; d++) {
    const date = new Date(Date.UTC(year, 0, d + 1)).toISOString().slice(0, 10).replaceAll('-', '');
    daily.set(date, { tmax: 20, tmin: 10 });
  }
}
const climate = stationClimatology(daily, [1991, 1993], { minYears: 0.8 });
assert.equal(climate.completeYears, 2);
assert.equal(climate.ok, false);
assert.equal(climate.value, 15);
const summers = new Map();
for (const year of [2022, 2023]) {
  for (let day = Date.UTC(year, 5, 1); day <= Date.UTC(year, 7, 31); day += 86_400_000) {
    const date = new Date(day).toISOString().slice(0, 10).replaceAll('-', '');
    if (year === 2023 && day > Date.UTC(year, 7, 3)) continue;
    summers.set(date, { tmax: 30, tmin: 20 });
  }
}
const seasonal = stationSeasonSeries(summers, [2022, 2023], { months: [6, 7, 8] });
assert.equal(seasonal.series.length, 2);
assert.equal(seasonal.series[0].value, 25);
assert.deepEqual(seasonal.series[1], { label: '2023', start: '2023-06-01', end: '2023-08-31', value: null });
assert.equal(seasonal.completeYears, 1);
const ten = Array.from({ length: 10 }, (_, i) => ({ elevation: i * 1000 / 9 }));
assert(ten.length > 0, 'candidate stations must be non-empty');
const tooFew = stationsCanAnswer('relate', Array.from({ length: 9 }, (_, i) => ({ elevation: i * 150 })),
  { years: [1991, 2020], minYears: .8 });
assert.equal(tooFew.ok, false);
assert.match(tooFew.reason, /9 stations/);
assert.doesNotMatch(tooFew.reason, /span only/);
assert.equal(stationsCanAnswer('relate', ten, { years: [1991, 2020], minYears: .8 }).ok, true);
assert.equal(stationsCanAnswer('other', [{ elevation: -999.9 }],
  { years: [1991, 2020], minYears: .8 }).ok, true);
const short = ten.map((s, i) => ({ ...s, elevation: i * 999 / 9 }));
const insufficient = stationsCanAnswer('relate', short, { years: [1991, 2020], minYears: .8 });
assert.equal(insufficient.ok, false);
assert.match(insufficient.reason, /10 stations/);
assert.match(insufficient.reason, /0–999 m/);
console.log('GHCN parsing, selection, cost, quality and sufficiency OK');
