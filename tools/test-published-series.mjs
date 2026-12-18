#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { HADCRUT5, parseYearValueCsv, readPublished } from '../lib/published-series.mjs';
const real = readFileSync(new URL('./fixtures/cmip6/hadcrut5-annual.csv',import.meta.url),'utf8');
const parsed = parseYearValueCsv(real);
assert(parsed.series.length > 0,'HadCRUT5 selection must be non-empty');
assert(parsed.series.length >= 176);
assert(Math.abs(parsed.series[0].value + .4177114)<1e-6);
assert.deepEqual(parsed.series[0].start,'1850-01-01');
const invalidAnomaly = parseYearValueCsv('Time,Anomaly (deg C),Lower confidence limit (2.5%)\n1850,not available,-0.5\n1851,0.2,0.1');
assert(invalidAnomaly.series.length > 0,'valid anomaly selection must be non-empty');
assert.deepEqual(invalidAnomaly.series.map((p)=>p.value),[0.2]);
const sparse = parseYearValueCsv('year,uncertainty,value\n1850,,1.5\n1851,no data,2\n1852,bad,\n1853,0.2,3');
assert(sparse.series.length > 0,'custom CSV selection must be non-empty');
assert.deepEqual(sparse.series.map((p)=>p.value),[1.5,2,0.2]);
const csv = 'Date,temperature\n2000-01-01,4\n2001,5\n2002,not available';
const custom = await readPublished('https://example.org/custom.csv',{fetchImpl:async()=>new Response(csv)});
assert(custom.series.length > 0,'linked selection must be non-empty');
assert.deepEqual(custom.series.map((p)=>p.value),[4,5]);
assert.equal(custom.bytes,Buffer.byteLength(csv));
const hadcrut = await readPublished('hadcrut5',{fetchImpl:async(url)=>{
  assert.equal(url,HADCRUT5.url); return new Response(real);
}});
assert(hadcrut.series.length > 0,'published selection must be non-empty');
assert.deepEqual(hadcrut.baseline,[1961,1990]);
console.log('published series OK');
