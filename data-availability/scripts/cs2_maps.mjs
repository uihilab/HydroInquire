// Storm days per cell for each storm-study city, computed by HydroInquire's own map
// function (lib/events.mjs eventMap) from the daily cell values the runs saved.
//
//   node scripts/cs2_maps.mjs <paper-dir> <hydroinquire-dir>
//
// A cell counts a storm day when its own 1 km AORC rain reached 20 mm and the
// gust of the 3 km HRRR cell containing it reached 15 m/s on the same day,
// the rule the app draws when asked to "show those storm days on a map".
// Writes results/cs2-cities/maps.json.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [paper, hydroinquire] = process.argv.slice(2);
process.chdir(hydroinquire);                         // the cache is relative to the app
const { profileKey, loadCellDays, eventMap } =
  await import(pathToFileURL(path.join(hydroinquire, 'lib/events.mjs')).href);
const RES = path.join(paper, 'results/cs2-cities');
const cities = JSON.parse(fs.readFileSync(path.join(RES, 'cities.json'), 'utf8'));

const out = {};
for (const c of cities) {
  const slug = c.city.toLowerCase().replaceAll(' ', '-');
  const api = JSON.parse(fs.readFileSync(path.join(RES, 'runs', `${slug}-api.json`), 'utf8'));
  const body = JSON.parse(api.find((x) => x.url.includes('/api/event/run')).request);
  const grids = Object.fromEntries(body.parts.map((p) =>
    [p.measure, loadCellDays(profileKey(p.query, p.measure, p.daily))]));
  const missing = Object.entries(grids).filter(([, g]) => !g).map(([m]) => m);
  if (missing.length) { console.log(c.city, 'no saved cells for', missing.join(', ')); continue; }
  const map = eventMap(grids, body.event);
  // eventMap counts a cell with no data on any day (AORC over the ocean) as 0
  // storm days; mark those so the figure leaves them uncolored.
  const fine = Object.values(grids).find((g) => g.cells === map.values.length);
  const hasData = Array.from({ length: fine.cells }, (_, c) => {
    for (let d = 0; d < fine.days.length; d++) if (Number.isFinite(fine.cellDays[d * fine.cells + c])) return 1;
    return 0;
  });
  const finite = map.values.filter((v) => v !== null);
  out[c.city] = { bbox: c.bbox, shape: map.shape, lats: map.lats, lons: map.lons, values: map.values,
    matchedFrom: map.matchedFrom ?? [], hasData };
  console.log(c.city, 'cells', finite.length, 'max', Math.max(...finite),
    'zero', finite.filter((v) => v === 0).length, 'no data', hasData.filter((h) => !h).length);
}
fs.writeFileSync(path.join(RES, 'maps.json'), JSON.stringify(out));
console.log('wrote', path.join(RES, 'maps.json'));
