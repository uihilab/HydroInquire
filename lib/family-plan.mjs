import { plan, preParse } from './planner.mjs';
import { searchItems } from './stac.mjs';
import { askViews } from './views.mjs';

const FAMILY = 'MODIS';
const COLLECTION = 'modis-11A2-061';
const PRODUCT = 'MOD11A2.061';
const CONUS_BBOX = [-124.848974, 24.396308, -66.885444, 49.384358];
const MODIS_SOURCE = 'https://planetarycomputer.microsoft.com/api/stac/v1/collections/modis-11A2-061';
const MINIMUM_SUMMER_YEARS = 8;
/* The only question this analysis can answer. A deterministic guard, because a
   model was never needed to decide it: the product is land-surface temperature
   or nothing. */
const SUBJECT = /\bland[- ]surface temperature\b|\bLST\b|\bMODIS\b|\bMOD11A2\b/i;

export function supportedRegion(question) {
  if (/\b(?:continental|contiguous)\s+(?:united\s+states|u\.?s\.?|usa)\b|\bconus\b|\blower\s+48\b/i.test(question))
    return { name: 'Contiguous United States', bbox: [...CONUS_BBOX] };
  throw new Error('This MODIS analysis currently needs a named contiguous-US extent (CONUS or lower 48).');
}

/* The main planner reads the operation and cadence; MODIS keeps its own item
   discovery and cost gate. The collection URL pins the planner to this archive. */
export async function planFamilyQuestion({ family, question }, opts = {}) {
  if (String(family ?? '').trim().toUpperCase() !== FAMILY)
    throw new Error(`unsupported source family "${family ?? ''}"; supported family: MODIS`);
  if (typeof question !== 'string' || !question.trim()) throw new Error('type an analysis question first');
  const asked = question.trim();
  const hints = preParse(asked);
  if (!hints.years || hints.years[0] == null || hints.years[1] == null)
    throw new Error('name a complete year range, such as 2010–2020');
  const [firstYear, lastYear] = hints.years;
  if (firstYear < 2000 || lastYear > new Date().getUTCFullYear() || firstYear > lastYear)
    throw new Error(`MODIS MOD11A2 supports years 2000–${new Date().getUTCFullYear()}`);
  if (!SUBJECT.test(asked))
    throw new Error('This MODIS analysis answers questions about daytime land-surface temperature.');
  let region = null;
  try { region = supportedRegion(asked); } catch { /* another named place */ }
  /* The planner's own default effort, as a typed question gets. scientist-
     guided never escalates past the fast model, and on 2026-10-13 that model
     dropped `over` from both of its drafts of "where did summer LST warm most
     in Texas, 2005-2020" -- refused, where the default planned it in 111 s. */
  const planned = await (opts.planImpl ?? plan)(asked,
    { source: MODIS_SOURCE,
      ...(region ? { bbox: region.bbox, bboxLabel: region.name } : {}) });
  if (!planned.ok || !planned.query) throw new Error(planned.error ?? planned.reason ?? 'MODIS planning failed');
  const query = planned.query;
  const op = query.reduce?.op;
  if (query.stages?.length)
    throw new Error('MODIS 8-day composites cannot answer a daily step or calendar curve; ask for mean, min, max, std, count, percentile, or trend over the composites.');
  if (op === 'sum')
    throw new Error('MODIS can answer mean, min, max, std, count, percentile, or trend of daytime land-surface temperature, but not sum.');
  const years = Number(query.time.end.slice(0, 4)) - Number(query.time.start.slice(0, 4)) + 1;
  if (op === 'trend' && years < MINIMUM_SUMMER_YEARS)
    throw new Error(`MODIS trend needs at least ${MINIMUM_SUMMER_YEARS} years; this window has ${years}. Ask for a longer span or a different operation.`);

  const bbox = region?.bbox ?? query.bbox;
  const geometry = region ? null : (query.geometry ?? null);
  const place = region?.name ?? query.region;
  const time = query.time;
  const viewQuery = { ...query, bbox, geometry, region: place };
  const views = await (opts.askViewsImpl ?? askViews)(asked, viewQuery);
  const items = await (opts.searchImpl ?? searchItems)({
    family: FAMILY, bbox, ...time, platform: 'terra',
  }, opts.stacOptions);
  if (!Array.isArray(items) || items.length === 0)
    throw new Error('the MODIS catalog found no matching Terra MOD11A2 items for this place and time');
  opts.onItems?.(items);

  return {
    family: FAMILY,
    collection: COLLECTION,
    product: PRODUCT,
    platform: 'Terra',
    variable: 'LST_Day_1km',
    qualityVariable: 'QC_Day',
    clearSkyVariable: 'Clear_sky_days',
    time,
    place,
    bbox,
    geometry,
    months: query.months ?? null,
    ...(query.windows ? { windows: query.windows } : {}),
    reduce: query.reduce,
    views,
    compositeDays: 8,
    resolutionMeters: 1000,
    itemCount: items.length,
    itemIds: items.map((item) => item.id),
  };
}

export const MODIS_FAMILY_INFO = Object.freeze({
  id: FAMILY,
  provider: 'NASA MODIS via Microsoft Planetary Computer',
  product: PRODUCT,
  platform: 'Terra',
  variable: 'LST_Day_1km',
  qualityVariable: 'QC_Day',
  compositeDays: 8,
  resolutionMeters: 1000,
  coverage: { start: '2000-01-01', end: null },
});
