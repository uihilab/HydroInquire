#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { encodeGrid } from 'hydroslice';
import { unzipSync, zipSync, strToU8 } from 'fflate';

const out = fileURLToPath(new URL('./uploads/', import.meta.url));
await mkdir(out, { recursive: true });

const width = 5;
const height = 5;
const steps = 48;
const start = Date.parse('2022-07-01T00:00:00Z');
const value = (time, cell) => 290 + time * 0.25 + cell * 0.01;
const latitudes = () => Float64Array.from({ length: height }, (_, y) =>
  34.0 - (y + 0.5) * 0.8 / height);
const longitudes = () => Float64Array.from({ length: width }, (_, x) =>
  -112.4 + (x + 0.5) * 0.8 / width);
const mean = (count) => {
  let sum = 0;
  for (let t = 0; t < count; t++) for (let cell = 0; cell < width * height; cell++) sum += value(t, cell);
  return sum / (count * width * height);
};
const grid = (time) => ({
  data: Float32Array.from({ length: width * height }, (_, cell) => value(time, cell)),
  width, height, bbox: [-112.4, 33.2, -111.6, 34.0],
  variable: 't2m', units: 'K', standard_name: 'air_temperature',
  time: new Date(start + time * 3_600_000).toISOString(),
});

function zarrSeries(oneSlice) {
  const files = unzipSync(oneSlice);
  const json = (name) => JSON.parse(Buffer.from(files[name]).toString('utf8'));
  const t2m = json('t2m/.zarray');
  t2m.shape = [steps, height, width];
  t2m.chunks = [1, height, width];
  files['t2m/.zarray'] = strToU8(JSON.stringify(t2m));
  const attrs = json('t2m/.zattrs');
  attrs._ARRAY_DIMENSIONS = ['time', 'lat', 'lon'];
  attrs.standard_name = 'air_temperature';
  files['t2m/.zattrs'] = strToU8(JSON.stringify(attrs));
  files['time/.zarray'] = strToU8(JSON.stringify({ ...t2m, shape: [steps], chunks: [steps], dtype: '<f8' }));
  files['time/.zattrs'] = strToU8(JSON.stringify({ _ARRAY_DIMENSIONS: ['time'], units: 'seconds since 1970-01-01', standard_name: 'time' }));
  const times = new Float64Array(Array.from({ length: steps }, (_, t) => (start + t * 3_600_000) / 1000));
  files['time/0'] = new Uint8Array(times.buffer);
  delete files['t2m/0.0'];
  for (let t = 0; t < steps; t++) files[`t2m/${t}.0.0`] = new Uint8Array(grid(t).data.buffer);
  return zipSync(files);
}

function netcdf3Series(oneSlice) {
  // encodeGrid supplies the single-slice baseline; CDF-1's fixed dimensions
  // let the fixture extend it to a time, latitude, longitude cube.
  if (Buffer.from(oneSlice).subarray(0, 4).toString('binary') !== 'CDF\x01') throw new Error('Expected CDF-1 from encodeGrid');
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const ncString = (s) => {
    const raw = Buffer.from(s);
    return Buffer.concat([u32(raw.length), raw, Buffer.alloc((4 - raw.length % 4) % 4)]);
  };
  const attributes = (attrs) => Buffer.concat([
    u32(12), u32(Object.keys(attrs).length),
    ...Object.entries(attrs).flatMap(([key, value]) => [ncString(key), u32(2), u32(value.length),
      Buffer.from(value), Buffer.alloc((4 - value.length % 4) % 4)]),
  ]);
  const dims = [['time', steps], ['lat', height], ['lon', width]];
  const variables = [
    { name: 'time', ids: [0], type: 6, attrs: { units: 'seconds since 1970-01-01', standard_name: 'time' },
      data: Float64Array.from({ length: steps }, (_, t) => (start + t * 3_600_000) / 1000) },
    { name: 'lat', ids: [1], type: 6, attrs: { units: 'degrees_north', standard_name: 'latitude' },
      data: latitudes() },
    { name: 'lon', ids: [2], type: 6, attrs: { units: 'degrees_east', standard_name: 'longitude' },
      data: longitudes() },
    { name: 't2m', ids: [0, 1, 2], type: 5, attrs: { units: 'K', standard_name: 'air_temperature' },
      data: Float32Array.from({ length: steps * height * width }, (_, i) => value(Math.floor(i / (height * width)), i % (height * width))) },
  ];
  const header = (begins) => Buffer.concat([
    Buffer.from([67, 68, 70, 1]), u32(0),
    u32(10), u32(dims.length), ...dims.flatMap(([name, size]) => [ncString(name), u32(size)]),
    u32(0), u32(0), u32(11), u32(variables.length),
    ...variables.flatMap((v, i) => [ncString(v.name), u32(v.ids.length), ...v.ids.map(u32),
      attributes(v.attrs), u32(v.type), u32(v.data.length * (v.type === 6 ? 8 : 4)), u32(begins[i] ?? 0)]),
  ]);
  const first = header([]);
  let offset = first.length;
  const begins = variables.map((v) => {
    const begin = offset;
    offset += v.data.length * (v.type === 6 ? 8 : 4);
    return begin;
  });
  const values = variables.map((v) => {
    const b = Buffer.alloc(v.data.length * (v.type === 6 ? 8 : 4));
    v.data.forEach((number, i) => v.type === 6 ? b.writeDoubleBE(number, i * 8) : b.writeFloatBE(number, i * 4));
    return b;
  });
  return Buffer.concat([header(begins), ...values]);
}

async function netcdf4Series() {
  const { default: h5wasm } = await import('h5wasm');
  const { FS } = await h5wasm.ready;
  const lat = latitudes();
  const file = new h5wasm.File('/upload-series.nc', 'w');
  const latDs = file.create_dataset({ name: 'lat', data: lat, shape: [height], dtype: '<d' });
  latDs.create_attribute('units', 'degrees_north');
  latDs.create_attribute('standard_name', 'latitude');
  const lonDs = file.create_dataset({ name: 'lon', data: longitudes(), shape: [width], dtype: '<d' });
  lonDs.create_attribute('units', 'degrees_east');
  lonDs.create_attribute('standard_name', 'longitude');
  const times = Float64Array.from({ length: steps }, (_, t) => (start + t * 3_600_000) / 1000);
  const timeDs = file.create_dataset({ name: 'time', data: times, shape: [steps], dtype: '<d' });
  timeDs.create_attribute('units', 'seconds since 1970-01-01');
  timeDs.create_attribute('standard_name', 'time');
  const data = Float32Array.from({ length: steps * height * width }, (_, index) => value(Math.floor(index / (height * width)), index % (height * width)));
  const variable = file.create_dataset({ name: 't2m', data, shape: [steps, height, width], dtype: '<f' });
  variable.create_attribute('units', 'K');
  variable.create_attribute('standard_name', 'air_temperature');
  variable.create_attribute('coordinates', 'time lat lon');
  file.close();
  return FS.readFile('/upload-series.nc');
}

// encodeGrid accepts one 2D slice. GRIB2 can carry a series as concatenated messages.
for (const [name, format] of [
  ['tmp.nc', 'netcdf4'], ['tmp.nc3', 'netcdf3'],
  ['tmp.tif', 'geotiff'], ['tmp.zarr.zip', 'zarr'],
]) {
  try {
    const slice = await encodeGrid(grid(0), format);
    const encoded = format === 'zarr' ? zarrSeries(slice) :
      format === 'netcdf4' ? await netcdf4Series() :
      format === 'netcdf3' ? netcdf3Series(slice) : slice;
    await writeFile(new URL(name, `file://${out}/`), encoded);
    console.log(`${name}: ${encoded.length} bytes`);
  } catch (error) {
    if (format !== 'netcdf4') throw error;
    console.warn(`tmp.nc unavailable offline: ${error.message}`);
  }
}
const messages = [];
for (let t = 0; t < steps; t++) {
  messages.push(await encodeGrid(grid(t), 'grib2', {
    grib2: { discipline: 0, category: 0, number: 0 },
  }));
}
const grib = Buffer.concat(messages.map((message) => Buffer.from(message)));
await writeFile(new URL('tmp.grb2', `file://${out}/`), grib);
console.log(`tmp.grb2: ${grib.length} bytes`);
await writeFile(new URL('expected.json', `file://${out}/`), JSON.stringify({
  wholeAreaMean: mean(steps), first24Mean: mean(24),
  start: new Date(start).toISOString(), steps, width, height,
}, null, 2) + '\n');
