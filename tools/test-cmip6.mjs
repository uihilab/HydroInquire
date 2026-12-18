#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCatalog, decodeCmipTime, globalMean, annualMeans, runCost, readRun, readRuns, sphericalPolygonArea } from '../lib/cmip6.mjs';
const dir = new URL('./fixtures/cmip6/', import.meta.url);
const fixture = (name) => readFileSync(new URL(name, dir));
const csv = 'experiment_id,table_id,variable_id,source_id,member_id,grid_label,version,zstore\n' +
  ['historical,Amon,tas,A,r2i1p1f1,gn,v1,s3://cmip6-pds/a2',
   'historical,Amon,tas,A,r1i1p1f1,gr,v2,s3://cmip6-pds/a1gr',
   'historical,Amon,tas,A,r1i1p1f1,gn,v1,s3://cmip6-pds/a1gn',
   'historical,Amon,tas,B,r1i1p1f2,gn,v1,s3://cmip6-pds/b',
   'ssp245,Amon,tas,C,r1i1p1f1,gn,v1,s3://cmip6-pds/c',
   'historical,Amon,pr,D,r1i1p1f1,gn,v1,s3://cmip6-pds/d'].join('\n');
const chosen = parseCatalog(csv, { experiment: 'historical', table: 'Amon', variable: 'tas' });
assert(chosen.length > 0, 'catalog selection must be non-empty');
assert.deepEqual(chosen.map((e) => [e.model, e.member, e.grid]), [['A','r1i1p1f1','gn'],['B','r1i1p1f2','gn']]);
const cesm = JSON.parse(fixture('cesm2.zmetadata')).metadata;
const hadgem = JSON.parse(fixture('hadgem3.zmetadata')).metadata;
const { decodeChunkBytes } = await import('hydroslice');
async function time(meta, file) {
  const a = meta['time/.zarray'];
  const values = await decodeChunkBytes(fixture(file), { filters: { compressor: a.compressor, filters: a.filters },
    dtype: { TA: a.dtype === '<f8' ? Float64Array : BigInt64Array, bytes: 8, littleEndian: true } });
  return decodeCmipTime(values, meta['time/.zattrs'].units, meta['time/.zattrs'].calendar);
}
const ctime = await time(cesm, 'cesm2-time-0');
const boundsMeta = cesm['lat_bnds/.zarray'];
const bounds = await decodeChunkBytes(fixture('cesm2-lat_bnds-0.0'), {
  filters: { compressor: boundsMeta.compressor, filters: boundsMeta.filters },
  dtype: { TA: Float32Array, bytes: 4, littleEndian: true },
});
assert(bounds.length > 0, 'latitude bounds selection must be non-empty');
assert.equal(bounds[0], -90);
assert.equal(bounds.at(-1), 90);
assert(ctime.length > 0, 'CESM time selection must be non-empty');
assert.deepEqual(ctime[0], { year: 1850, month: 1 });
assert.deepEqual(ctime.at(-1), { year: 2014, month: 12 });
const htime = await time(hadgem, 'hadgem3-time-0');
assert(htime.length > 0, 'HadGEM time selection must be non-empty');
assert.equal(new Set(htime.map((d) => `${d.year}-${d.month}`)).size, 1980);
assert.deepEqual(htime[0], { year: 1850, month: 1 });
assert.deepEqual(htime.at(-1), { year: 2014, month: 12 });
assert.deepEqual(decodeCmipTime([15, 46], 'days since 1850-01-01', 'gregorian'),
  [{year:1850,month:1},{year:1850,month:2}]);
assert.deepEqual(decodeCmipTime([0, 24*31], 'hours since 1850-01-16 12:00:00', 'standard'),
  [{year:1850,month:1},{year:1850,month:2}]);
assert.deepEqual([...globalMean(new Float32Array(8).fill(7), [2,2,2], [1,3])], [7,7]);
assert(Math.abs(globalMean(new Float32Array([10,10,0,0]), [1,2,2], [1,3])[0] - 2.5) < 1e-9);
assert.equal(globalMean(new Float32Array([1e20,10,10,10]), [1,2,2], [1,1])[0], 10);
const monthly = Array.from({length:23}, (_,i) => ({year:1850+Math.floor(i/12),month:i%12+1,value:5}));
assert(annualMeans(monthly).length > 0, 'annual selection must be non-empty');
assert.deepEqual(annualMeans(monthly), [{year:1850,value:5}]);
const costFetch = async (url) => new Response('<ListBucketResult><Contents><Key>x</Key><Size>12</Size></Contents><Contents><Key>y</Key><Size>8</Size></Contents></ListBucketResult>');
const cost = await runCost(chosen, { fetchImpl: costFetch });
assert(cost.perModel.length > 0, 'cost selection must be non-empty');
assert.equal(cost.bytes, 40);
const meta = {metadata:{'time/.zarray':{shape:[12],chunks:[12],dtype:'<f8',compressor:null},'time/.zattrs':{units:'days since 1850-01-01',calendar:'noleap'},'lat/.zarray':{shape:[2],chunks:[2],dtype:'<f8',compressor:null},'lat/.zattrs':{bounds:'lat_bnds'},'lat_bnds/.zarray':{shape:[2,2],chunks:[2,2],dtype:'<f8',compressor:null},'tas/.zarray':{shape:[12,2,2],chunks:[12,2,2],dtype:'<f4',compressor:null},'tas/.zattrs':{units:'K',_ARRAY_DIMENSIONS:['time','lat','lon']}}};
const bytes = (a) => Buffer.from(a.buffer);
const chunks = {'time/0': bytes(new Float64Array(Array.from({length:12},(_,i)=>15+Array.from({length:i},(_,m)=>[31,28,31,30,31,30,31,31,30,31,30,31][m]).reduce((a,b)=>a+b,0)))),
 'lat/0':bytes(new Float64Array([-45,45])), 'lat_bnds/0.0':bytes(new Float64Array([-90,0,0,90])),
 'tas/0.0.0':bytes(new Float32Array(48).fill(280))};
const fake = async (url) => { const key = new URL(url).pathname.split('/').slice(2).join('/');
  if (key === '.zmetadata') return new Response(JSON.stringify(meta));
  if (chunks[key]) return new Response(chunks[key]);
  return new Response('', {status:404}); };
const entry = {model:'Synthetic',member:'r1i1p1f1',zstore:'s3://cmip6-pds/store'};
const run = await readRun(entry,{years:[1850,1850],baseline:[1850,1850],fetchImpl:fake});
assert(run.series?.length > 0, 'read run selection must be non-empty');
assert.equal(run.series[0].value,280);
assert.equal(run.defects,undefined);
const badMeta = structuredClone(meta);
badMeta.metadata['time/.zarray'].shape=[24];
badMeta.metadata['tas/.zarray'].shape=[24,2,2];
const badTas = new Float32Array(48).fill(280);
badTas.fill(0,0,4);
const badChunks = {...chunks,
  'time/1':bytes(new Float64Array(Array.from({length:12},(_,i)=>380+
    Array.from({length:i},(_,m)=>[31,28,31,30,31,30,31,31,30,31,30,31][m]).reduce((a,b)=>a+b,0)))),
  'tas/1.0.0':bytes(badTas)};
const badFetch = async (url) => { const key = new URL(url).pathname.split('/').slice(2).join('/');
  if (key === '.zmetadata') return new Response(JSON.stringify(badMeta));
  return badChunks[key]?new Response(badChunks[key]):new Response('',{status:404}); };
const badRun = await readRun(entry,{years:[1850,1851],baseline:[1850,1850],fetchImpl:badFetch});
assert.equal(badRun.series,undefined);
assert.match(badRun.excluded,/1851-01.*0 K/);
assert.deepEqual(badRun.defects,[{year:1851,month:1,value:0}]);
/* A broken month outside the asked window is never read into the answer. */
const keptRun = await readRun(entry,{years:[1850,1850],baseline:[1850,1850],fetchImpl:badFetch});
assert.equal(keptRun.series?.length,1);
assert.equal(keptRun.defects,undefined);
const splitMeta = structuredClone(meta);
splitMeta.metadata['lat/.zarray'].chunks=[1];
splitMeta.metadata['lat_bnds/.zarray'].chunks=[1,2];
splitMeta.metadata['tas/.zarray'].chunks=[12,1,2];
const splitChunks = {...chunks,'lat/0':bytes(new Float64Array([-45])),
  'lat/1':bytes(new Float64Array([45])),
  'lat_bnds/0.0':bytes(new Float64Array([-90,0])),
  'lat_bnds/1.0':bytes(new Float64Array([0,90])),
  'tas/0.0.0':bytes(new Float32Array(24).fill(280)),
  'tas/0.1.0':bytes(new Float32Array(24).fill(300))};
const splitFetch = async (url) => { const key=new URL(url).pathname.split('/').slice(2).join('/');
  if(key==='.zmetadata') return new Response(JSON.stringify(splitMeta));
  return splitChunks[key]?new Response(splitChunks[key]):new Response('',{status:404}); };
const splitRun = await readRun(entry,{years:[1850,1850],baseline:[1850,1850],fetchImpl:splitFetch});
assert(splitRun.series?.length > 0,'split latitude run selection must be non-empty');
assert.equal(splitRun.series[0].value,290);
/* Zarr v2 pads an edge chunk to the full chunk shape. Three longitudes in
   chunks of two: the second chunk holds one real column and one of padding
   (999), which a stride from the trimmed width would read as data. */
const edgeMeta = structuredClone(meta);
edgeMeta.metadata['tas/.zarray'].shape=[12,2,3];
edgeMeta.metadata['tas/.zarray'].chunks=[12,2,2];
const edgeTail = new Float32Array(48);
for (let i = 0; i < 48; i++) edgeTail[i] = i % 2 === 0 ? 310 : 999;
const edgeChunks = {...chunks,'tas/0.0.0':bytes(new Float32Array(48).fill(280)),'tas/0.0.1':bytes(edgeTail)};
const edgeFetch = async (url) => { const key=new URL(url).pathname.split('/').slice(2).join('/');
  if(key==='.zmetadata') return new Response(JSON.stringify(edgeMeta));
  return edgeChunks[key]?new Response(edgeChunks[key]):new Response('',{status:404}); };
const edgeRun = await readRun(entry,{years:[1850,1850],baseline:[1850,1850],fetchImpl:edgeFetch});
assert(edgeRun.series?.length > 0, 'edge-chunk run selection must be non-empty');
assert(Math.abs(edgeRun.series[0].value - 290) < 1e-4, `edge chunk padding read as data: ${edgeRun.series[0].value}`);
/* MCM-UA-1-0 names its axes latitude/longitude; it is a regular grid and must be read. */
const longMeta = structuredClone(meta);
longMeta.metadata['latitude/.zarray'] = longMeta.metadata['lat/.zarray'];
longMeta.metadata['latitude/.zattrs'] = longMeta.metadata['lat/.zattrs'];
delete longMeta.metadata['lat/.zarray']; delete longMeta.metadata['lat/.zattrs'];
longMeta.metadata['tas/.zattrs']._ARRAY_DIMENSIONS = ['time','latitude','longitude'];
const longChunks = Object.fromEntries(Object.entries(chunks).map(([k,v]) => [k.replace(/^lat\//,'latitude/'), v]));
const longFetch = async (url) => { const key=new URL(url).pathname.split('/').slice(2).join('/');
  if(key==='.zmetadata') return new Response(JSON.stringify(longMeta));
  return longChunks[key]?new Response(longChunks[key]):new Response('',{status:404}); };
const longRun = await readRun(entry,{years:[1850,1850],baseline:[1850,1850],fetchImpl:longFetch});
assert(longRun.series?.length > 0, `latitude/longitude run must be read: ${longRun.excluded}`);
const plain = await readRun(entry,{years:[1850,1850],baseline:[1850,1850],fetchImpl:fake});
assert.equal(longRun.series[0].value, plain.series[0].value);
/* Spherical areas: one octant is pi/2 steradians, and eight tile the sphere. */
const octant = sphericalPolygonArea([0,0,90],[0,90,0]);
assert(Math.abs(octant - Math.PI/2) < 1e-12, `octant area ${octant}`);
let sphere = 0;
for (const lat of [90,-90]) for (const lon of [0,90,180,270]) sphere += sphericalPolygonArea([0,0,lat],[lon,lon+90,0]);
assert(Math.abs(sphere - 4*Math.PI) < 1e-9, `sphere area ${sphere}`);
/* An unstructured grid (ICON-ESM-LR): tas is [time, cell], each cell weighted by
   its own triangle's area. Cell 0 is a whole octant (pi/2) at 280 K; cell 1 a
   small triangle at 300 K. Equal weights would give 290; area weights must not. */
const smallTri = [[0,0,10],[0,10,0]];
const smallArea = sphericalPolygonArea(...smallTri);
const triMeta = {metadata:{'time/.zarray':meta.metadata['time/.zarray'],'time/.zattrs':meta.metadata['time/.zattrs'],
  'vertices_latitude/.zarray':{shape:[2,3],chunks:[2,3],dtype:'<f8',compressor:null},
  'vertices_longitude/.zarray':{shape:[2,3],chunks:[2,3],dtype:'<f8',compressor:null},
  'tas/.zarray':{shape:[12,2],chunks:[12,2],dtype:'<f4',compressor:null},
  'tas/.zattrs':{units:'K',_ARRAY_DIMENSIONS:['time','i']}}};
const triTas = new Float32Array(24); for (let m = 0; m < 12; m++) { triTas[m*2] = 280; triTas[m*2+1] = 300; }
const triChunks = {'time/0':chunks['time/0'],
  'vertices_latitude/0.0':bytes(new Float64Array([0,0,90, ...smallTri[0]])),
  'vertices_longitude/0.0':bytes(new Float64Array([0,90,0, ...smallTri[1]])),
  'tas/0.0':bytes(triTas)};
const triFetch = async (url) => { const k=new URL(url).pathname.split('/').slice(2).join('/');
  if(k==='.zmetadata') return new Response(JSON.stringify(triMeta));
  return triChunks[k]?new Response(triChunks[k]):new Response('',{status:404}); };
const triRun = await readRun({...entry, model:'ICON-ESM-LR'},{years:[1850,1850],baseline:[1850,1850],fetchImpl:triFetch});
assert(triRun.series?.length > 0, `unstructured run must be read: ${triRun.excluded}`);
const triExpected = (280*Math.PI/2 + 300*smallArea) / (Math.PI/2 + smallArea);
assert(Math.abs(triRun.series[0].value - triExpected) < 1e-4, `area-weighted ${triRun.series[0].value} vs ${triExpected}`);
assert(triRun.series[0].value < 285, 'cells must be weighted by area, not counted equally');
/* A model known to be broken in the archive is excluded before any fetch. */
const known = await readRun({...entry, model:'E3SM-1-1-ECA'},{years:[1850,1850],baseline:[1850,1850],
  fetchImpl:async()=>{throw new Error('must not fetch a known-unusable model');}});
assert.match(known.excluded ?? '', /0 K/);
const excluded = await readRun(entry,{years:[1850,1851],baseline:[1850,1850],fetchImpl:fake});
assert.match(excluded.excluded, /covers|baseline|missing/i);
const many = await readRuns([entry],{years:[1850,1850],baseline:[1850,1850],fetchImpl:fake});
assert(many.runs.length > 0, 'runs selection must be non-empty');
console.log('cmip6 OK');
