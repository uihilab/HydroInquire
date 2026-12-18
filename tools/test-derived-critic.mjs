#!/usr/bin/env node
// tools/test-derived-critic.mjs - quantity checks without an HTTP listener.
import assert from 'node:assert/strict';
import { critique } from '../lib/critic.mjs';

const options = { inferImpl: async () => ({ expected_statistic: 'mean',
  expected_scope: 'one-number', expected_quantity: 'HINDEX' }) };
const dataset = { title: 'heat index', units: 'K' };
const query = { reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } };
const good = await critique('mean heat index in Houston', { ...query, variable: 'HINDEX' },
  dataset, options);
assert.equal(good.verdict, 'ok');
const bad = await critique('mean heat index in Houston', { ...query, variable: 'TMP' },
  dataset, options);
assert.equal(bad.wrong_field, 'variable');
assert.match(bad.reason, /heat index.*TMP/i);
let gustPrompt;
const gust = await critique('highest wind gust in Phoenix',
  { ...query, variable: 'GUST', reduce: { ...query.reduce, op: 'max' } },
  { title: 'wind gust', units: 'm/s' },
  { inferImpl: async prompt => {
    gustPrompt = prompt;
    return { expected_statistic: 'max', expected_scope: 'one-number', expected_quantity: 'GUST' };
  } });
assert.equal(gust.verdict, 'ok');
assert.match(gustPrompt, /GUST.*gust/i, 'reviewer must be taught the gust quantity');
assert.match(gustPrompt, /quantity planned.*quantity asked/i,
  'reviewer must explicitly compare the planned and asked quantities');
console.log('derived critic OK');
