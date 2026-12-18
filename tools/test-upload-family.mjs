#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scan } from 'hydroslice';
import { familyFromScan, mapVariable, applyMapping } from '../lib/upload-family.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/uploads/', import.meta.url));
const fixture = (name) => join(fixtures, name);
let passed = 0, failed = 0;
function assert(condition, message = 'assertion failed') { if (!condition) throw new Error(message); }
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (error) { failed++; console.log('FAIL'); console.error('    ->', error.stack ?? error); }
}
const options = { id: 'abc', name: 'tmp.nc', url: 'http://127.0.0.1/uploads/abc/tmp.nc', format: 'netcdf4' };
const base = {
  variable_names: ['t2m'], variables: [{ name: 't2m', units: 'K', shape: '48x5x5' }],
  bbox: [-112.32, 33.28, -111.68, 33.92],
  times: { values: ['2022-07-01T00:00:00Z', '2022-07-01T01:00:00Z'] },
  timeRange: { start: '2022-07-01T00:00:00Z', end: '2022-07-02T23:00:00Z' },
};

console.log('upload family tests\n');
await test('t2m maps to TMP and describes the Phoenix file', () => {
  const family = familyFromScan({ ...base, variables: [{ ...base.variables[0], standard_name: 'air_temperature' }] }, options);
  assert(family.id === 'upload-abc' && family.title === 'Your file: tmp.nc');
  assert(family.url === options.url && family.format === 'netcdf4' && family.singleFile === true && family.upload === 'abc');
  assert(family.variableMap.TMP === 't2m' &&(family.variables.includes('TMP')));
  assert(family.fileVariables[0].measurement === 'TMP');
  assert(family.coverage.bbox[0] < -112 && family.coverage.bbox[2] > -112);
  assert(family.coverage.bbox[1] < 33.5 && family.coverage.bbox[3] > 33.5);
  assert(family.coverage.resolutionDeg > 0 && family.cadenceHours === 1);
  assert(family.coverage.start === '2022-07-01' && family.coverage.end === '2022-07-02');
  assert(family.timeRange.start === '2022-07-01T00:00:00Z' && family.timeRange.end === '2022-07-02T23:00:00Z');
  assert(family.note.includes('5×5 cells'));
});
await test('0–360 longitudes are normalised for Phoenix coverage', () => {
  const family = familyFromScan({ ...base, bbox: [247, 33, 248, 34], width: 5, height: 5 },
    { ...options, format: 'tiff' });
  assert(JSON.stringify(family.coverage.bbox) === JSON.stringify([-113, 33, -112, 34]));
});
await test('NetCDF fixture coverage reaches cell edges', async () => {
  const result = await scan(await readFile(fixture('tmp.nc')));
  const family = familyFromScan(result, options);
  const expected = [-112.4, 33.2, -111.6, 34.0];
  assert(JSON.stringify(family.coverage.bbox) === JSON.stringify(expected),
    JSON.stringify(family.coverage.bbox));
});
await test('a file without time has null dates and cadence', () => {
  const family = familyFromScan({ variable_names: ['band_1'], bbox: [-113, 33, -112, 34], width: 5, height: 5 }, options);
  assert(family.coverage.start === null && family.coverage.end === null && family.cadenceHours === null);
  assert(family.note.includes('the file has no dates'));
});
await test('unknown variable stays under its own name', () => {
  const family = familyFromScan({ ...base, variable_names: ['foo'], variables: [{ name: 'foo', units: 'm', shape: '48x5x5' }] }, options);
  assert(family.variables.includes('foo') && family.fileVariables[0].measurement === null);
  assert(family.fileVariables[0].units === 'm' && !Object.values(family.variableMap).includes('foo'));
});
await test('applyMapping refuses a file name that is absent', () => {
  const family = familyFromScan(base, options);
  let threw = false;
  try { applyMapping(family, { absent: 'TMP' }); } catch { threw = true; }
  assert(threw);
});
await test('applyMapping refuses an unknown measurement and accepts a correction or null', () => {
  const family = familyFromScan(base, options);
  let threw = false;
  try { applyMapping(family, { t2m: 'NOT_A_MEASUREMENT' }); } catch { threw = true; }
  assert(threw);
  const cleared = applyMapping(family, { t2m: null });
  assert(cleared.fileVariables[0].measurement === null && cleared.variables.includes('t2m'));
  assert(!('TMP' in cleared.variableMap) && family.variableMap.TMP === 't2m');
  const corrected = applyMapping(cleared, { t2m: 'TMP' });
  assert(corrected.variableMap.TMP === 't2m');
});
await test('units and words map temperature names including the GRIB long name', () => {
  assert(mapVariable({ name: 'temp', units: 'K', longName: '2 metre temperature' }) === 'TMP');
  assert(mapVariable({ name: 'Temperature', units: 'K' }) === 'TMP');
  assert(mapVariable({ name: 'foo', units: 'm' }) === null);
});
await test('CF standard names map the pinned measurements', () => {
  for (const [standardName, measurement] of [
    ['air_temperature', 'TMP'], ['precipitation_amount', 'APCP'], ['precipitation_flux', 'PRATE'],
    ['dew_point_temperature', 'DPT'], ['relative_humidity', 'RH'], ['specific_humidity', 'SPFH'],
    ['eastward_wind', 'UGRD'], ['northward_wind', 'VGRD'], ['wind_speed_of_gust', 'GUST'],
    ['surface_air_pressure', 'PRES'], ['air_pressure', 'PRES'],
  ]) assert(mapVariable({ name: 'field', units: '?', standardName }) === measurement, standardName);
});
await test('Zarr coordinate variables and one-dimensional dimension arrays are excluded', () => {
  const result = familyFromScan({ ...base, variable_names: ['lat', 'lon', 'time', 'height', 't2m'], variables: [
    { name: 'lat', shape: [5], attrs: { _ARRAY_DIMENSIONS: ['lat'], standard_name: 'latitude' } },
    { name: 'lon', shape: [5], attrs: { _ARRAY_DIMENSIONS: ['lon'], standard_name: 'longitude' } },
    { name: 'time', shape: [48], attrs: { _ARRAY_DIMENSIONS: ['time'], standard_name: 'time' } },
    { name: 'height', shape: [2], attrs: { _ARRAY_DIMENSIONS: ['height'] } },
    { name: 't2m', shape: [48, 5, 5], attrs: { units: 'K', standard_name: 'air_temperature', _ARRAY_DIMENSIONS: ['time', 'lat', 'lon'] } },
  ] }, options);
  assert(JSON.stringify(result.fileVariables.map((v) => v.name)) === '["t2m"]');
  assert(result.fileVariables[0].units === 'K' && result.fileVariables[0].standardName === 'air_temperature');
  assert(result.variableMap.TMP === 't2m');
});
await test('real fixture scans produce the expected family variables and formats', async () => {
  for (const [name, format, fileName, measurement] of [
    ['tmp.nc', 'netcdf4', 't2m', 'TMP'], ['tmp.nc3', 'netcdf3', 't2m', 'TMP'],
    ['tmp.grb2', 'grib2', 'Temperature', 'TMP'], ['tmp.zarr.zip', 'zarr', 't2m', 'TMP'],
    ['tmp.tif', 'tiff', 'band_1', null],
  ]) {
    const result = await scan(await readFile(fixture(name)));
    const family = familyFromScan(result, { ...options, name, format });
    assert(family.format === format, `${name}: format ${family.format}`);
    assert(JSON.stringify(family.fileVariables.map((v) => v.name)) === JSON.stringify([fileName]), `${name}: file variables`);
    assert(family.fileVariables[0].measurement === measurement, `${name}: measurement`);
    assert(family.variables.includes(measurement ?? fileName), `${name}: variables`);
    assert(family.coverage.resolutionDeg > 0, `${name}: resolution`);
    if (name === 'tmp.tif') assert(family.coverage.start === null && family.coverage.end === null);
    else assert(family.cadenceHours === 1, `${name}: cadence`);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
