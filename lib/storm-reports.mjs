// Compare on UTC days because event profiles use UTC, while NOAA rows name local time.
export const NOAA_TYPES = ['Thunderstorm Wind', 'High Wind', 'Dust Storm', 'Heavy Rain',
  'Flash Flood', 'Hail', 'Tornado', 'Excessive Heat', 'Heat'];

export function defaultTypes(measures) {
  const types = [];
  for (const measure of measures) {
    const choices = ['GUST', 'WIND'].includes(measure) ? NOAA_TYPES.slice(0, 3)
      : measure === 'APCP' ? NOAA_TYPES.slice(3, 5)
      : ['TMP', 'HINDEX'].includes(measure) ? NOAA_TYPES.slice(7) : [];
    for (const type of choices) if (!types.includes(type)) types.push(type);
  }
  return types;
}

export function latestFiles(listingHtml, years) {
  const files = new Map();
  const names = [...String(listingHtml).matchAll(/StormEvents_details-ftp_v1\.0_d(\d{4})_c\d+\.csv\.gz/g)];
  for (const year of years) {
    const found = names.filter((match) => Number(match[1]) === year).map((match) => match[0]).sort();
    if (!found.length) throw new Error(`No NOAA Storm Events file listed for ${year}`);
    files.set(year, found.at(-1));
  }
  return files;
}

export function parseCsv(text) {
  const lines = []; let row = [], field = '', quoted = false;
  const input = String(text).replace(/^\uFEFF/, '');
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (c === '"') {
      if (quoted && input[i + 1] === '"') { field += '"'; i++; }
      else quoted = !quoted;
    } else if (c === ',' && !quoted) { row.push(field); field = ''; }
    else if ((c === '\n' || c === '\r') && !quoted) {
      if (c === '\r' && input[i + 1] === '\n') i++;
      row.push(field); if (row.some(Boolean)) lines.push(row);
      row = []; field = '';
    } else field += c;
  }
  if (field || row.length) { row.push(field); lines.push(row); }
  const [header = [], ...body] = lines;
  return body.map((values) => Object.fromEntries(header.map((key, i) => [key, values[i] ?? ''])));
}

export function utcDate(beginDateTime, czTimezone) {
  const match = /^(\d{1,2})-([A-Z]{3})-(\d{2,4}) (\d{2}):(\d{2}):(\d{2})$/i.exec(String(beginDateTime).trim());
  const zone = /([+-]\d{1,2})(?::?(\d{2}))?$/.exec(String(czTimezone).trim());
  if (!match || !zone) throw new Error(`Invalid NOAA date or timezone: ${beginDateTime}, ${czTimezone}`);
  const month = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'].indexOf(match[2].toUpperCase());
  if (month < 0) throw new Error(`Invalid NOAA month: ${match[2]}`);
  const year = Number(match[3]);
  const fullYear = match[3].length === 2 ? year + (year >= 70 ? 1900 : 2000) : year;
  const offset = Number(zone[1]) * 60 + Math.sign(Number(zone[1])) * Number(zone[2] ?? 0);
  const millis = Date.UTC(fullYear, month, Number(match[1]), Number(match[4]), Number(match[5]), Number(match[6])) - offset * 60000;
  return new Date(millis).toISOString().slice(0, 10);
}

const nameOf = (name) => String(name ?? '').toUpperCase().replace(/\s+COUNTY$/, '').trim();
export function selectReports(rows, { areas, state, counties = [], city, bbox, years, months, types }) {
  const countyNames = new Set(counties.map(nameOf));
  const areaCounties = new Map();
  for (const area of areas ?? []) {
    const key = nameOf(area.state);
    if (!areaCounties.has(key)) areaCounties.set(key, new Set());
    areaCounties.get(key).add(nameOf(area.county));
  }
  const cityName = nameOf(String(city ?? '').split(',')[0]);
  const selected = [], zones = new Set(), usedCounties = new Set(), usedAreas = new Map();
  for (const row of rows) {
    const rowState = nameOf(row.STATE);
    if (areas === undefined && rowState !== nameOf(state) || !types.includes(row.EVENT_TYPE)) continue;
    const cz = nameOf(row.CZ_NAME), zone = row.CZ_TYPE === 'Z';
    const lat = Number(row.BEGIN_LAT), lon = Number(row.BEGIN_LON);
    const hasPoint = String(row.BEGIN_LAT ?? '').trim() && String(row.BEGIN_LON ?? '').trim();
    const inBox = hasPoint && bbox && lon >= bbox[0] && lon <= bbox[2] && lat >= bbox[1] && lat <= bbox[3];
    const matchingCounties = areas === undefined ? countyNames : areaCounties.get(rowState) ?? new Set();
    const namedZone = zone && (areas === undefined || areaCounties.has(rowState)) &&
      ((cityName && cz.includes(cityName)) ||
      [...matchingCounties].some((county) => cz.includes(county)));
    if (!(zone ? namedZone || inBox : matchingCounties.has(cz) || inBox)) continue;
    let date;
    try { date = utcDate(row.BEGIN_DATE_TIME, row.CZ_TIMEZONE); } catch { continue; }
    if (!years.includes(Number(date.slice(0, 4))) || !months.includes(Number(date.slice(5, 7)))) continue;
    selected.push({ date, type: row.EVENT_TYPE, cz, czType: row.CZ_TYPE });
    if (zone) zones.add(cz);
    else {
      usedCounties.add(cz);
      usedAreas.set(`${rowState}\u0000${cz}`, { state: rowState, county: cz });
    }
  }
  return { reports: selected, zonesUsed: [...zones].sort(), countiesUsed: [...usedCounties].sort(),
    countyAreasUsed: [...usedAreas.values()] };
}

export function matchDays(eventResult, reportsResult) {
  const eventDays = eventResult.result?.days ?? eventResult.days ?? [];
  const eventSeasons = eventResult.result?.perSeason ?? eventResult.perSeason ?? [];
  const reports = reportsResult.reports ?? reportsResult.result?.reports ?? [];
  const labels = new Set([...eventSeasons.map((season) => String(season.label)),
    ...eventDays.map((day) => day.date.slice(0, 4)), ...reports.map((report) => report.date.slice(0, 4)),
    ...Object.keys(reportsResult.perYear ?? reportsResult.result?.perYear ?? {})]);
  const measures = [...new Set([...Object.keys(eventResult.result?.snapped ?? eventResult.snapped ?? {}),
    ...eventDays.flatMap((day) => Object.keys(day.parts ?? {}))])];
  const allReportDates = [...new Set(reports.map((report) => report.date))];
  const allFlagged = eventDays.filter((day) => day.event === true || Object.values(day.parts ?? {}).some(Boolean));
  const count = (label, tolerance) => {
    const days = eventDays.filter((day) => day.date.startsWith(label));
    const reportDates = [...new Set(reports.filter((report) => report.date.startsWith(label)).map((report) => report.date))];
    const matches = (date, candidates) => candidates.some((candidate) =>
      Math.abs(Date.parse(date) - Date.parse(candidate)) <= tolerance * 86400000);
    // A midnight UTC boundary can put a report in the next season year.
    const hitDates = tolerance ? allReportDates : reportDates;
    const storms = days.filter((day) => day.event === true);
    return { eventDays: storms.length, eventHit: storms.filter((day) => matches(day.date, hitDates)).length,
      partOnly: Object.fromEntries(measures.map((measure) => {
        const only = days.filter((day) => day.parts?.[measure] === true &&
          Object.entries(day.parts).every(([other, held]) => other === measure || held === false));
        return [measure, { days: only.length, hit: only.filter((day) => matches(day.date, hitDates)).length }];
      })), reportDays: reportDates.length,
      reportDaysFlagged: reportDates.filter((date) => matches(date, allFlagged.map((day) => day.date))).length };
  };
  const perSeason = [...labels].sort().map((label) => {
    const exact = count(label, 0);
    return { label, ...exact, plusMinusOne: count(label, 1) };
  });
  const total = (rows) => ({ eventDays: rows.reduce((n, row) => n + row.eventDays, 0),
    eventHit: rows.reduce((n, row) => n + row.eventHit, 0),
    partOnly: Object.fromEntries(measures.map((measure) => [measure, {
      days: rows.reduce((n, row) => n + row.partOnly[measure].days, 0),
      hit: rows.reduce((n, row) => n + row.partOnly[measure].hit, 0) }])),
    reportDays: rows.reduce((n, row) => n + row.reportDays, 0),
    reportDaysFlagged: rows.reduce((n, row) => n + row.reportDaysFlagged, 0) });
  return { perSeason, totals: { ...total(perSeason), plusMinusOne: total(perSeason.map((row) => row.plusMinusOne)) } };
}
