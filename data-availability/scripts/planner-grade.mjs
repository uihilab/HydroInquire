function stagesMatch(actual, expected) {
  if (!expected) return !actual || (Array.isArray(actual) && actual.length === 0);
  return Array.isArray(actual) && actual.length === expected.length &&
    expected.every((stage, i) => {
      const got = actual[i];
      return got?.kind === stage.kind && got.op === stage.op &&
        (stage.kind === 'resample' ? got.every === stage.every : got.by === stage.by) &&
        (!('q' in stage) || got.q === stage.q);
    });
}

/* A name alone can match the wrong place (London, Ontario for London). A label may
   also say where the place is: placeCountry, matched against the resolved
   name ("..., United Kingdom"), or placeBox, which the plan's box centre must
   fall inside. Either one suffices -- stored planner records keep the region
   name but not the box. Labels with neither are graded on the name. */
function placeMatch(region, place, bbox, label) {
  if (!(typeof region === 'string' && region.toLowerCase().includes(place.toLowerCase())))
    return false;
  const { placeCountry, placeBox } = label;
  if (!placeCountry && !placeBox) return true;
  if (placeCountry && region.toLowerCase().includes(placeCountry.toLowerCase())) return true;
  if (!placeBox || !Array.isArray(bbox) || bbox.length !== 4) return false;
  const [west, south, east, north] = placeBox;
  const lon = (bbox[0] + bbox[2]) / 2, lat = (bbox[1] + bbox[3]) / 2;
  return lon >= west && lon <= east && lat >= south && lat <= north;
}

function finish(fields) {
  return { ...fields, all: Object.values(fields).every(Boolean) };
}

export function grade(query, draft, label) {
  const final = {
    source: !!query && label.sources.includes(query.source),
    variable: !!query && query.variable === label.variable,
    place: !!query && placeMatch(query.region, label.place, query.bbox, label),
    time: !!query &&
      query.time?.start?.slice(0, 10) === label.time.start.slice(0, 10) &&
      query.time?.end?.slice(0, 10) === label.time.end.slice(0, 10),
    scope: !!query && (Array.isArray(query.reduce?.over) && query.reduce.over.includes('lat')
      ? 'one-number' : 'map') === label.scope,
    ...(!label.stages && { stat: !!query && query.reduce?.op === label.op &&
      (!('q' in label) || query.reduce?.q === label.q) }),
    stages: !!query && stagesMatch(query.stages, label.stages),
  };
  const first = {
    source: !!draft && label.sources.includes(draft.source),
    variable: !!draft && draft.variable === label.variable,
    place: !!draft && placeMatch(draft.region, label.place, draft.bbox, label),
    scope: !!draft && (draft.over === 'whole-area' ? 'one-number' :
      draft.over === 'per-cell' ? 'map' : null) === label.scope,
    ...(!label.stages && { stat: !!draft && draft.op === label.op &&
      (!('q' in label) || draft.q === label.q) }),
    stages: !!draft && stagesMatch(draft.stages, label.stages),
  };
  return { final: finish(final), draft: finish(first) };
}
