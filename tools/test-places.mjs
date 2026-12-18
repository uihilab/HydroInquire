#!/usr/bin/env node
// tools/test-places.mjs - names to boxes, offline.
//
// The point of this file is that no test here touches the network. If one ever
// needs to, the place list has stopped doing its job.

import {
  findCity, findCities, findCountry, unionBbox, resolvePlaces, suggest,
} from '../lib/places.mjs';

let passed = 0, failed = 0, skipped = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { fn(); passed++; console.log('OK'); }
  catch (e) {
    if (e && e.skip) { skipped++; console.log(`SKIP (${e.message})`); return; }
    failed++; console.log('FAIL'); console.error('    ->', e.message);
  }
}

const built = !!findCity('Paris');
const needData = () => {
  if (!built) { const e = new Error('run tools/build-places.mjs'); e.skip = true; throw e; }
};

console.log('place lookup tests\n');

console.log('[cities]');

test('a city resolves to a real footprint, not a guess', () => {
  needData();
  const p = findCity('Paris');
  assert(p.country === 'FR', `got ${p.country}`);
  assert(p.extent === 'urban-footprint', `extent ${p.extent}`);
  assert(p.bbox[0] < p.lon && p.lon < p.bbox[2], 'the point must be inside the box');
  assert(p.bbox[1] < p.lat && p.lat < p.bbox[3], 'the point must be inside the box');
});

test('the same name in two countries is disambiguated by population, then by code', () => {
  needData();
  const all = findCities('Paris');
  assert(all.length > 1, `only ${all.length} Paris`);
  assert(all[0].country === 'FR', `the default Paris is ${all[0].country}`);
  const tx = findCities('Paris', { country: 'US' });
  assert(tx.length >= 1 && tx[0].country === 'US', 'Paris, Texas must be reachable');
  assert(tx[0].lon < -90, `that is not in Texas: ${tx[0].lon}`);
});

test('accents and case do not matter', () => {
  needData();
  assert(findCity('hanoi'), 'lowercase');
  assert(findCity('Hà Nội'), 'the actual spelling');
  assert(findCity('SÃO PAULO'), 'shouting, with a tilde');
});

test('a city with no measured footprint says so instead of inventing one', () => {
  needData();
  /* About half of cities15000 have no urban polygon. Whichever one this finds,
     it must report a point rather than a box. */
  const pointOnly = ['Adamstown', 'Alofi', 'Edinburgh of the Seven Seas']
    .map((n) => findCity(n)).find((c) => c && !c.bbox);
  if (!pointOnly) { const e = new Error('no point-only sample in this build'); e.skip = true; throw e; }
  assert(pointOnly.extent === 'point', `extent ${pointOnly.extent}`);
  assert(pointOnly.bbox === null, 'a missing footprint must be null, never a default box');
});

test('nothing matches an invented name', () => {
  needData();
  /* Not "Atlantis": that is a real town in South Africa, which is the sort of
     thing a made-up name in a test turns out to be. */
  assert(findCity('Zzyzxville Qqq') === null, 'a miss must be null');
  assert(findCities('Zzyzxville Qqq').length === 0, 'a miss must be empty');
});

console.log('\n[countries]');

test('a country resolves by name or by code', () => {
  needData();
  const byName = findCountry('Vietnam'), byCode = findCountry('VN');
  assert(byName && byCode, 'both spellings must work');
  assert(String(byName.bbox) === String(byCode.bbox), 'and give the same box');
  assert(byName.extent === 'country-outline', `extent ${byName.extent}`);
});

test('a country box actually contains its capital', () => {
  needData();
  const vn = findCountry('VN'), hanoi = findCity('Hà Nội');
  assert(hanoi.lon > vn.bbox[0] && hanoi.lon < vn.bbox[2], 'longitude');
  assert(hanoi.lat > vn.bbox[1] && hanoi.lat < vn.bbox[3], 'latitude');
});

console.log('\n[a region is a list of countries]');

test('south east asia unions to a box covering its members', () => {
  needData();
  /* The division of labour: a model names the countries -- something it is good
     at -- and the coordinates come from the file. */
  const named = ['Indonesia', 'Thailand', 'Vietnam', 'Singapore', 'Malaysia',
    'Philippines', 'Myanmar', 'Cambodia', 'Laos', 'Brunei'];
  const r = resolvePlaces(named);
  assert(r.missing.length === 0, `unresolved: ${r.missing}`);
  assert(r.found.every((f) => f.kind === 'country'), 'all of these are countries');

  const [w, s, e, n] = r.bbox;
  /* Roughly: Myanmar's west edge to Indonesia's east, Indonesia's south to
     Myanmar's north. Loose bounds -- this is a sanity check, not a border
     survey. */
  assert(w > 90 && w < 96, `west ${w}`);
  assert(e > 140 && e < 142, `east ${e}`);
  assert(s > -12 && s < -9, `south ${s}`);
  assert(n > 27 && n < 30, `north ${n}`);

  for (const c of ['Hà Nội', 'Singapore', 'Bangkok']) {
    const t = findCity(c);
    assert(t.lon > w && t.lon < e && t.lat > s && t.lat < n, `${c} is outside the region`);
  }
});

test('a name that resolves to nothing is reported, not dropped', () => {
  needData();
  const r = resolvePlaces(['Thailand', 'Zzyzxville Qqq', 'Vietnam']);
  assert(r.found.length === 2, `found ${r.found.length}`);
  assert(String(r.missing) === 'Zzyzxville Qqq', `missing ${r.missing}`);
  /* A union over two of three is not the region that was asked for, and the
     caller has to be able to see that. */
});

test('a country wins over a city of the same name', () => {
  needData();
  const r = resolvePlaces(['Singapore']);
  assert(r.found[0].kind === 'country', `resolved as ${r.found[0].kind}`);
});

test('a union of nothing is null, not a box around the origin', () => {
  assert(unionBbox([]) === null, 'empty');
  assert(unionBbox([null, null]) === null, 'all missing');
  assert(String(unionBbox([[1, 2, 3, 4], null, [-1, 0, 2, 9]])) === String([-1, 0, 3, 9]),
    'and a real union still works around the holes');
});

console.log('\n[picker]');

test('a prefix suggests the places someone probably means', () => {
  needData();
  const s = suggest('lond', 5);
  assert(s.length > 0, 'nothing suggested');
  assert(s[0].name.toLowerCase().startsWith('lond'), `got ${s[0].name}`);
  assert(s[0].country === 'GB', `the first London is ${s[0].country}`);
  for (let i = 1; i < s.length; i++)
    assert(s[i - 1].population >= s[i].population, 'must be most populous first');
});

test('an empty prefix suggests nothing rather than everything', () => {
  assert(suggest('').length === 0, 'an empty box must not list 34,000 cities');
});

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed > 0 ? 1 : 0);
