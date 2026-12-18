// tools/test-steps-gate.mjs - which questions get a step list, and which plan as today.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { needsSteps } from '../lib/steps-gate.mjs';

const steps = [
  'Find all weather stations within 100 km of the Alps, calculate their 1991–2020 temperature climatology, and determine how the climatological temperature changes with elevation.',
  'Using CMIP6 historical simulations, calculate the ensemble mean global mean surface temperature anomaly from 1850–2014. Compare it with observations and reproduce the historical warming pattern reported by IPCC AR6.',
  'Using ERA5 grid cells within 100 km of the Alps, calculate the 1991–2020 mean 2 m temperature and determine how it changes with elevation.',
  'Compare HRRR with ERA5 rainfall over Iowa in 2020',
  'How does mean temperature vary with elevation in Colorado from 2000 to 2010?',
  'Mean summer temperature as a function of elevation across Switzerland, 1991 to 2020',
  'Calculate the 1991-2020 climatology for each station in Nepal, then fit it against elevation',
];
for (const q of steps) {
  const r = needsSteps(q);
  assert.equal(r.steps, true, `should draft steps: ${q}`);
  assert(r.cue, `a gated question names its cue: ${q}`);
}
for (const q of ['How many thunderstorm days did Houston have each summer?',
  'dust storms in Phoenix', 'heat waves in Chicago'])
  assert.equal(needsSteps(q).cue, 'event');

/* Every example on the page, and the single-query questions the planner tests
   already plan, must keep planning exactly as today. */
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const examples = [...(html.match(/const EXAMPLES = \[([\s\S]*?)\];/)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
assert(examples.length > 0, 'page example selection must be non-empty');
const single = [
  ...examples,
  'Mean 2 m temperature in Paris in 2020',
  'average temperature in Paris in 2015',
  'Average temperature over CONUS in June 2022',
  'mean rainfall in Iowa in 2022',
  'mean wind speed in Iowa in 2022',
  'Compare temperature in Berlin and Madrid, 2018.',
  'How did the yearly mean temperature in Paris change from 1990 to 2020?',
  'Plot how it changes in Freedonia',
  'In Texas, where did summer temperature warm most from 2005 to 2020?',
  'Using ERA5 hourly 2-m temperature data, calculate the daily maximum for Paris from 1991-2020.',
  'Calculate the climatological distribution for Hanoi from 2000-2010.',
  'What was the highest wind gust in Phoenix each monsoon (July to September), 2021 to 2023?',
  'Determine the seasonal mean over Iowa from 2015 to 2020.',
];
for (const q of single) {
  const r = needsSteps(q);
  assert.equal(r.steps, false, `should plan as today, tripped on "${r.cue}": ${q}`);
}
assert.equal(needsSteps('').steps, false);
assert.equal(needsSteps(null).steps, false);
console.log('steps gate OK');
