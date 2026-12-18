#!/usr/bin/env node
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const source = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
function helper(name) {
  const start = source.indexOf(`function ${name}(`);
  assert(start >= 0, `missing ${name}`);
  const open = source.indexOf(') {', start) + 2;
  let depth = 0, end = open;
  for (; end < source.length; end++) {
    if (source[end] === '{') depth++;
    if (source[end] === '}' && --depth === 0) break;
  }
  return source.slice(start, end + 1);
}

test('Task 6: difference maps choose RdBu with zero at the centre for asymmetric values', () => {
  const code = [helper('rampBounds'), helper('mapColorBounds'), helper('mapDefaultRamp')].join('\n') +
    '\n({ mapColorBounds, mapDefaultRamp })';
  const { mapColorBounds, mapDefaultRamp } = runInNewContext(code);
  const result = { difference: true, units: 'degC', values: [-.3, .8] };
  const bounds = mapColorBounds(result, { difference: true });
  assert.equal(bounds.lo, -.8);
  assert.equal(bounds.hi, .8);
  assert.equal(mapDefaultRamp(result, { difference: true }, bounds), 'RdBu');
  assert.equal((0 - bounds.lo) / (bounds.hi - bounds.lo), .5);
});

test('Task 6: the answer names both sources, cell count, statistics and regridding method', () => {
  const code = helper('stepsDifferenceMapHtml') + '\nstepsDifferenceMapHtml';
  const render = runInNewContext(code, {
    esc: (value) => String(value), viewMap: () => '<div class="mapwrap"></div>',
  });
  const step = { reference: 1 };
  const result = { units: 'degC', sign: 'file-minus-reference', coarseSide: 1,
    cellSize: .25, method: 'area-weighted average of finer cells onto the coarser grid',
    facts: { window: { start: '2022-07-01', end: '2022-07-01' } },
    stats: { bias: .42, rmse: .88, r: .91, n: 12 } };
  const text = render(step, result, ['tmp.nc', 'ERA5'], 'Phoenix');
  assert.match(text, /Your file tmp\.nc minus ERA5 in Phoenix.*mean 0\.42 °C over 12 cells/);
  assert.match(text, /1 July 2022/);
  assert.match(text, /RMSE 0\.88 °C, correlation 0\.91/);
  assert.match(text, /tmp\.nc averaged onto ERA5's 0\.25° grid/);
  assert.match(text, /mapwrap/);
  assert.match(helper('stepsShowAnswer'), /drawMap\(result, query/);
});
