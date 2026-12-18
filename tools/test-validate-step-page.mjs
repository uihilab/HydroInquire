#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const page = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const postSource = page.slice(page.indexOf('async function stepsPost('),
  page.indexOf('function stepsArchiveTitle('));
assert(postSource.startsWith('async function stepsPost('));
let sent;
const postContext = { sci: { uploads: [] }, conversationId: 'conversation-a',
  fetch: async (_path, options) => { sent = JSON.parse(options.body);
    return { json: async () => ({ conversation: 'conversation-a', ok: true }) }; } };
vm.createContext(postContext);
vm.runInContext(`${postSource}\nthis.post = stepsPost;`, postContext);
await postContext.post('/api/steps/prepare', { step: { id: 's2' } });
assert.equal(sent.uploads, undefined, 'stepsPost omits uploads when none is picked');
postContext.sci.uploads = ['file-a'];
await postContext.post('/api/steps/prepare', { step: { id: 's2' } });
assert.deepEqual(sent.uploads, ['file-a'], 'stepsPost sends the picked upload');

const source = page.slice(page.indexOf('function stepsValidationHtml('),
  page.indexOf('function stepsResultHtml('));
assert(source.startsWith('function stepsValidationHtml('), 'validation answer builder exists');
const context = { esc: (value) => String(value), fmtNum: (value) => String(value),
  stepsLines: (series, options) => {
    assert.equal(series.length, 2, 'both series are charted');
    assert.equal(options.timeAxis, 'period', 'the chart uses periods rather than years');
    return '<svg>both series</svg>';
  } };
vm.createContext(context);
vm.runInContext(`${source}\nthis.render = stepsValidationHtml;`, context);
const step = { id: 's4', kind: 'compare', of: ['s2', 's3'], reference: 1 };
const rows = Array.from({ length: 31 }, (_, i) => ({ label: `2022-07-${String(i + 1).padStart(2, '0')}`,
  start: `2022-07-${String(i + 1).padStart(2, '0')}`, a: 21 + i, b: 20.58 + i, diff: 0.42 }));
const result = { series: [
  { series: rows.map(row => ({ start: row.start, value: row.a })) },
  { series: rows.map(row => ({ start: row.start, value: row.b })) }],
  difference: { sign: 'file-minus-reference', bias: 0.42, rmse: 0.88,
    r: 0.97, n: 31, step: 'day', method: 'hourly values averaged to days',
    units: 'degC', rows, missing: [] }, converted: ['K→°C'] };
const html = context.render(step, result, ['tmp.nc', 'ERA5'], 'Phoenix');
assert.match(html, /Your file tmp\.nc is 0\.42 °C warmer than ERA5 on average over 31 days in Phoenix \(1–31 July 2022\)/);
assert.match(html, /RMSE 0\.88 °C, correlation 0\.97/);
assert.match(html, /Hourly values averaged to days/);
assert.match(html, /K→°C/);
assert.match(html, /<svg>both series<\/svg>/);
assert.equal((html.match(/<tr>/g) ?? []).length, 32, 'one table row per matched period');
const reversed = context.render({ ...step, reference: 0 }, result, ['ERA5', 'tmp.nc'], 'Phoenix');
assert.match(reversed, /Your file tmp\.nc is 0\.42 °C warmer than ERA5/);
const rain = context.render(step, { ...result, converted: [], difference: { ...result.difference,
  bias: -2.1, units: 'mm', method: 'matched daily values by start' } }, ['tmp.nc', 'ERA5'], 'Phoenix');
assert.match(rain, /Your file tmp\.nc is 2\.10 mm lower than ERA5/, 'a non-temperature says higher or lower');
assert.doesNotMatch(rain, /warmer|cooler/);
console.log('validation step page: OK');
