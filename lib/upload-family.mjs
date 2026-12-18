const STANDARD_NAMES = {
  air_temperature: 'TMP',
  precipitation_amount: 'APCP',
  precipitation_flux: 'PRATE',
  dew_point_temperature: 'DPT',
  relative_humidity: 'RH',
  specific_humidity: 'SPFH',
  eastward_wind: 'UGRD',
  northward_wind: 'VGRD',
  wind_speed_of_gust: 'GUST',
  surface_air_pressure: 'PRES',
  air_pressure: 'PRES',
};
const MEASUREMENTS = new Set(Object.values(STANDARD_NAMES));
const COORDINATES = new Set(['lat', 'lon', 'latitude', 'longitude', 'time', 'x', 'y']);

export function mapVariable({ name = '', units = '', longName = '', standardName = '' }) {
  const standard = String(standardName ?? '').toLowerCase();
  if (STANDARD_NAMES[standard]) return STANDARD_NAMES[standard];
  const words = `${longName ?? ''} ${name ?? ''}`.toLowerCase().replace(/[_-]/g, ' ');
  const unit = String(units ?? '').trim().toLowerCase();
  if (/\b(dew ?point|dewpoint)\b/.test(words) && /^(k|kelvin|°c|degc|celsius)$/.test(unit)) return 'DPT';
  if (/\b(temperature|temp|t2m)\b/.test(words) && /^(k|kelvin|°c|degc|celsius)$/.test(unit)) return 'TMP';
  if (/\b(precipitation rate|precipitation flux|rain rate|prate)\b/.test(words) && /^(kg\s*m\^?-?2\s*s\^?-?1|mm\/s|mm\/h)$/.test(unit)) return 'PRATE';
  if (/\b(precipitation|rainfall|rain|apcp)\b/.test(words) && /^(mm|kg\s*m\^?-?2)$/.test(unit)) return 'APCP';
  if (/\b(relative humidity|rh)\b/.test(words) && /^(%|percent|1)$/.test(unit)) return 'RH';
  if (/\b(specific humidity|spfh)\b/.test(words) && /^(kg\/kg|kg kg-1|1)$/.test(unit)) return 'SPFH';
  if (/\b(eastward wind|u component|u wind|ugrd)\b/.test(words) && /^(m\/s|m s-1)$/.test(unit)) return 'UGRD';
  if (/\b(northward wind|v component|v wind|vgrd)\b/.test(words) && /^(m\/s|m s-1)$/.test(unit)) return 'VGRD';
  if (/\b(gust)\b/.test(words) && /^(m\/s|m s-1)$/.test(unit)) return 'GUST';
  if (/\b(pressure|pres)\b/.test(words) && /^(pa|hpa|mb)$/.test(unit)) return 'PRES';
  return null;
}

function isCoordinate(variable) {
  if (COORDINATES.has(variable.name.toLowerCase())) return true;
  const dimensions = variable.attrs?._ARRAY_DIMENSIONS ?? variable.dimensions;
  return Array.isArray(dimensions) && dimensions.length === 1 && dimensions[0] === variable.name;
}

function gridSize(scan, variable) {
  if (scan.width && scan.height) return { nx: scan.width, ny: scan.height, edgeBounds: true };
  if (variable?.nx && variable?.ny) return { nx: variable.nx, ny: variable.ny, edgeBounds: false };
  const shape = variable?.shape;
  const dimensions = Array.isArray(shape) ? shape : typeof shape === 'string' ? shape.split('x').map(Number) : [];
  return { nx: dimensions.at(-1) ?? null, ny: dimensions.at(-2) ?? null, edgeBounds: false };
}

function longitude(value) {
  if (value >= -180 && value <= 180) return value;
  return ((value + 180) % 360 + 360) % 360 - 180;
}

function normalizedBbox(bbox) {
  if (!Array.isArray(bbox) || bbox.length !== 4) return null;
  const [west, south, east, north] = bbox;
  if (east - west >= 360) return [-180, south, 180, north];
  const left = longitude(west), right = longitude(east);
  return left <= right ? [left, south, right, north] : [-180, south, 180, north];
}

function describeVariables(fileVariables) {
  const variables = [];
  const variableMap = {};
  for (const variable of fileVariables) {
    const measurement = variable.measurement;
    const key = measurement ?? variable.name;
    if (!variables.includes(key)) variables.push(key);
    if (measurement) variableMap[measurement] = variable.name;
  }
  return { variables, variableMap };
}

export function familyFromScan(scan, { id, name, url, format }) {
  const byName = new Map((scan.variables ?? []).map((variable) => [variable.name, variable]));
  const fileVariables = (scan.variable_names ?? []).map((fileName, index) => {
    const variable = byName.get(fileName) ?? { name: fileName, units: scan.units?.[index] };
    const units = variable.units ?? variable.attrs?.units ?? null;
    const longName = variable.long_name ?? variable.attrs?.long_name ?? null;
    const standardName = variable.standard_name ?? variable.attrs?.standard_name ?? null;
    return { name: fileName, units, longName, standardName,
      measurement: mapVariable({ name: fileName, units, longName, standardName }),
      source: variable };
  }).filter((variable) => !isCoordinate(variable.source)).map(({ source, ...variable }) => variable);
  const first = byName.get(fileVariables[0]?.name);
  const { nx, ny, edgeBounds } = gridSize(scan, first);
  const dx = nx && scan.bbox ? Math.abs(scan.bbox[2] - scan.bbox[0]) / (edgeBounds ? nx : nx - 1) : null;
  const dy = ny && scan.bbox ? Math.abs(scan.bbox[3] - scan.bbox[1]) / (edgeBounds ? ny : ny - 1) : null;
  const bbox = normalizedBbox(scan.bbox && !edgeBounds && dx && dy
    ? [Math.floor((scan.bbox[0] - dx / 2) * 1e6) / 1e6,
      Math.floor((scan.bbox[1] - dy / 2) * 1e6) / 1e6,
      Math.ceil((scan.bbox[2] + dx / 2) * 1e6) / 1e6,
      Math.ceil((scan.bbox[3] + dy / 2) * 1e6) / 1e6]
    : scan.bbox);
  const resolutionDeg = Math.max(dx || 0, dy || 0) || null;
  const times = scan.times?.values;
  const stepMs = Array.isArray(times) && times.length > 1 ? Date.parse(times[1]) - Date.parse(times[0]) : NaN;
  const cadenceHours = Number.isFinite(stepMs) && stepMs > 0 ? stepMs / 3_600_000 : null;
  const start = scan.timeRange?.start ?? scan.times?.start ?? null;
  const end = scan.timeRange?.end ?? scan.times?.end ?? null;
  const dateNote = start && end ? `${start}–${end}` : 'the file has no dates';
  return {
    id: 'upload-' + id, title: 'Your file: ' + name, format, url, singleFile: true, upload: id,
    /* Coverage dates are days, like every built-in family's: the checks
       compare them as strings, and "2022-07-01" sorts before
       "2022-07-01T00:00:00Z", so a full timestamp refused the file's own
       first day. The exact first and last times stay in timeRange. */
    cadenceHours, coverage: { bbox, resolutionDeg,
      start: start ? String(start).slice(0, 10) : null, end: end ? String(end).slice(0, 10) : null },
    timeRange: start && end ? { start, end } : null,
    ...describeVariables(fileVariables), fileVariables,
    levels: ['surface', '2 m above ground', '10 m above ground'],
    note: `Uploaded by you. ${nx}×${ny} cells, ${dateNote}.`,
  };
}

export function applyMapping(family, mapping) {
  const names = new Set(family.fileVariables.map((variable) => variable.name));
  for (const [name, measurement] of Object.entries(mapping)) {
    if (!names.has(name)) throw new Error(`The file has no variable named ${name}.`);
    if (measurement !== null && !MEASUREMENTS.has(measurement)) throw new Error(`Unknown measurement: ${measurement}.`);
  }
  const fileVariables = family.fileVariables.map((variable) => ({
    ...variable, measurement: Object.hasOwn(mapping, variable.name) ? mapping[variable.name] : variable.measurement,
  }));
  return { ...family, ...describeVariables(fileVariables), fileVariables };
}
