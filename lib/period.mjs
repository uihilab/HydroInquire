const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validDateFields = value => isObject(value) &&
  Number.isInteger(value.day) && Number.isInteger(value.month) &&
  value.month >= 1 && value.month <= 12 && Number.isInteger(value.year) &&
  value.year >= 1850 && value.year <= 2100;
const iso = ({ year, month, day }) =>
  `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

export function checkPeriod(period, { now = new Date() } = {}) {
  if (!isObject(period)) return { ok: false, errors: [
    'period is required: { start: { day, month, year }, end: { day, month, year } }',
  ] };

  const errors = [];
  for (const end of ['start', 'end']) {
    const value = period[end];
    if (!isObject(value)) {
      errors.push(`period.${end} is required`);
      continue;
    }
    for (const field of ['day', 'month', 'year']) {
      const number = value[field];
      const name = `period.${end}.${field}`;
      if (!Object.hasOwn(value, field)) errors.push(`${name} is required`);
      else if (!Number.isInteger(number))
        // A non-finite number is named as itself: JSON would print NaN and Infinity as null.
        errors.push(`${name} must be a whole number, got ${typeof number === 'number' && !Number.isFinite(number) ? String(number) : JSON.stringify(number)}`);
      else if (field === 'year' && number >= 0 && number <= 99)
        errors.push(`${name} must have 4 digits (2020, not 20)`);
      else if (field === 'year' && (number < 1850 || number > 2100))
        errors.push(`${name} must be between 1850 and 2100`);
      else if (field === 'month' && (number < 1 || number > 12))
        errors.push(`${name} must be between 1 and 12`);
    }
  }
  if (Object.hasOwn(period, 'months') &&
      (!Array.isArray(period.months) || !period.months.length ||
       period.months.some(m => !Number.isInteger(m) || m < 1 || m > 12) ||
       new Set(period.months).size !== period.months.length))
    errors.push('period.months must be distinct whole numbers 1–12');
  for (const key of Object.keys(period))
    if (!['start', 'end', 'months'].includes(key))
      errors.push(`period has unknown field ${JSON.stringify(key)}`);
  for (const end of ['start', 'end'])
    if (isObject(period[end]))
      for (const key of Object.keys(period[end]))
        if (!['day', 'month', 'year'].includes(key))
          errors.push(`period.${end} has unknown field ${JSON.stringify(key)}`);
  for (const end of ['start', 'end']) {
    if (!validDateFields(period[end])) continue;
    const { day, month, year } = period[end];
    const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
    if (day < 1 || day > last)
      errors.push(`period.${end}.day ${day} is not a day in ${MONTH_NAMES[month - 1]} ${year} (it has ${last})`);
  }
  if (errors.length) return { ok: false, errors };

  const start = iso(period.start), end = iso(period.end);
  const today = now.toISOString().slice(0, 10);
  if (end < start) errors.push(`period ends (${end}) before it starts (${start})`);
  if (start > today)
    errors.push(`period starts in the future (${start}); no archive has observations yet`);
  if (period.months && end >= start) {
    let year = period.start.year, month = period.start.month, overlaps = false;
    while (year < period.end.year || (year === period.end.year && month <= period.end.month)) {
      if (period.months.includes(month)) { overlaps = true; break; }
      month++;
      if (month === 13) { month = 1; year++; }
    }
    if (!overlaps)
      errors.push(`no day from ${start} to ${end} falls in months ${JSON.stringify(period.months)}`);
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, window: { start, end },
    years: [period.start.year, period.end.year],
    months: period.months ?? null,
    day: start === end ? { ...period.start } : null };
}
