#!/usr/bin/env node
// tools/test-period.mjs - pure validation of the caller's explicit UTC dates.

import { deepStrictEqual } from 'node:assert/strict';
import { checkPeriod } from '../lib/period.mjs';

let passed = 0, failed = 0;
const now = new Date('2026-11-25T12:00:00Z');
const date = (day, month, year) => ({ day, month, year });
const period = (start = date(1, 7, 2020), end = date(31, 7, 2020), extra = {}) =>
  ({ start, end, ...extra });

function test(name, fn) {
  if (process.env.TEST_ONLY && !name.includes(process.env.TEST_ONLY)) return;
  process.stdout.write(`  ${name} ... `);
  try { fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}
function check(input) { return checkPeriod(input, { now }); }
function error(input, prefix) {
  const result = check(input);
  if (result.ok !== false || !result.errors.some(e => e.startsWith(prefix)))
    throw new Error(`${prefix}: ${JSON.stringify(result)}`);
}

test('period_rule_1_required', () => {
  for (const input of [undefined, null, [], '2020'])
    error(input, 'period is required: { start: { day, month, year }, end: { day, month, year } }');
});
test('period_rule_2_ends_required', () => {
  error({ end: date(31, 7, 2020) }, 'period.start is required');
  error({ start: date(1, 7, 2020), end: [] }, 'period.end is required');
});
test('period_rule_3_fields_required', () => {
  for (const field of ['day', 'month', 'year']) {
    const start = date(1, 7, 2020); delete start[field];
    error(period(start), `period.start.${field} is required`);
  }
});
test('period_rule_4_whole_numbers', () => {
  for (const value of ['07', 1.5, null, true])
    error(period({ ...date(1, 7, 2020), day: value }),
      `period.start.day must be a whole number, got ${JSON.stringify(value)}`);
});
test('period_rule_5_four_digit_year', () =>
  error(period({ ...date(1, 7, 2020), year: 20 }),
    'period.start.year must have 4 digits (2020, not 20)'));
test('period_rule_6_year_bounds', () => {
  for (const year of [1849, 2101])
    error(period({ ...date(1, 7, 2020), year }),
      'period.start.year must be between 1850 and 2100');
});
test('period_rule_7_month_bounds', () => {
  for (const month of [0, 13])
    error(period(undefined, { ...date(31, 7, 2020), month }),
      'period.end.month must be between 1 and 12');
});
test('period_rule_8_calendar_day', () =>
  error(period(date(29, 2, 2023), date(1, 3, 2023)),
    'period.start.day 29 is not a day in February 2023 (it has 28)'));
test('period_rule_9_order', () =>
  error(period(date(9, 1, 2024), date(3, 1, 2024)),
    'period ends (2024-01-03) before it starts (2024-01-09)'));
test('period_rule_10_future_start', () =>
  error(period(date(1, 1, 2030), date(2, 1, 2030)),
    'period starts in the future (2030-01-01); no archive has observations yet'));
test('period_rule_11_future_end_allowed', () =>
  deepStrictEqual(check(period(date(25, 11, 2026), date(1, 1, 2030))).ok, true));
test('period_rule_12_months_distinct', () => {
  for (const months of [[], [7, 7], [0], [13], ['7'], [7.5], null])
    error(period(undefined, undefined, { months }),
      'period.months must be distinct whole numbers 1–12');
});
test('period_rule_13_months_overlap', () =>
  error(period(date(1, 3, 2024), date(10, 3, 2024), { months: [7] }),
    'no day from 2024-03-01 to 2024-03-10 falls in months [7]'));
test('period_rule_14_unknown_fields', () => {
  error(period({ ...date(1, 7, 2020), hour: 12 }),
    'period.start has unknown field "hour"');
  error(period(undefined, undefined, { timezone: 'UTC' }),
    'period has unknown field "timezone"');
});
test('period_whole_year_2020', () =>
  deepStrictEqual(check(period(date(1, 1, 2020), date(31, 12, 2020))), {
    ok: true, window: { start: '2020-01-01', end: '2020-12-31' },
    years: [2020, 2020], months: null, day: null,
  }));
test('period_one_day', () =>
  deepStrictEqual(check(period(date(3, 7, 2020), date(3, 7, 2020))).day,
    date(3, 7, 2020)));
test('period_across_years', () =>
  deepStrictEqual(check(period(date(29, 12, 2023), date(3, 1, 2024))).window,
    { start: '2023-12-29', end: '2024-01-03' }));
test('period_leap_day_2024_ok', () =>
  deepStrictEqual(check(period(date(29, 2, 2024), date(29, 2, 2024))).ok, true));
test('period_leap_day_2000_ok', () =>
  deepStrictEqual(check(period(date(29, 2, 2000), date(29, 2, 2000))).ok, true));
test('period_leap_day_1900_refused', () =>
  error(period(date(29, 2, 1900), date(1, 3, 1900)),
    'period.start.day 29 is not a day in February 1900 (it has 28)'));
test('period_31_april_refused', () =>
  error(period(date(31, 4, 2024), date(1, 5, 2024)),
    'period.start.day 31 is not a day in April 2024 (it has 30)'));
test('period_winter_months_across_years', () =>
  deepStrictEqual(check(period(date(1, 12, 2023), date(28, 2, 2024),
    { months: [12, 1, 2] })).months, [12, 1, 2]));
test('period_errors_reported_together', () => {
  const result = check(period({ ...date(1, 7, 2020), day: 1.5, month: 13, hour: 1 }));
  deepStrictEqual(result.errors.length, 3);
});
test('period_calendar_checks_valid_endpoint', () => {
  const result = check(period(date(31, 4, 2024), { ...date(1, 5, 2024), month: 13 }));
  deepStrictEqual(result.errors, [
    'period.end.month must be between 1 and 12',
    'period.start.day 31 is not a day in April 2024 (it has 30)',
  ]);
});

/* ── boundaries a mutant would slip through (review 2026-11-25) ───────── */

const ok = (input) => { const r = check(input); if (r.ok !== true) throw new Error(JSON.stringify(r)); return r; };

test('period_rule_5_digit_bounds', () => {
  for (const year of [0, 99]) error(period(date(1, 1, year), date(2, 1, 2020)), 'period.start.year must have 4 digits');
  error(period(date(1, 1, 100), date(2, 1, 2020)), 'period.start.year must be between 1850 and 2100');
});

test('period_rule_6_bounds_accepted', () => {
  ok(period(date(1, 1, 1850), date(31, 12, 1850)));
  ok(period(date(1, 1, 2020), date(31, 12, 2100)));
  error(period(date(31, 12, 1849), date(1, 1, 1850)), 'period.start.year must be between 1850 and 2100');
  error(period(date(1, 1, 2020), date(1, 1, 2101)), 'period.end.year must be between 1850 and 2100');
});

test('period_rule_4_more_non_integers', () => {
  for (const day of ['7', undefined, NaN, Infinity, [7], { d: 7 }]) {
    const r = check(period(date(day, 7, 2020)));
    if (r.ok !== false) throw new Error(`day ${String(day)} accepted`);
  }
  // A non-finite number is named as itself, not as JSON's "null".
  const nan = check(period(date(NaN, 7, 2020)));
  if (!nan.errors.some((e) => e.includes('NaN'))) throw new Error(JSON.stringify(nan.errors));
});

test('period_rule_8_on_the_end', () => {
  error(period(date(1, 4, 2020), date(31, 4, 2020)), 'period.end.day 31 is not a day in April 2020');
});

test('period_rule_10_tomorrow_and_midnight', () => {
  error(period(date(26, 11, 2026), date(26, 11, 2026)), 'period starts in the future');
  const late = checkPeriod(period(date(26, 11, 2026), date(26, 11, 2026)), { now: new Date('2026-11-25T23:59:59.999Z') });
  if (late.ok !== false) throw new Error('tomorrow accepted one ms before midnight UTC');
  const next = checkPeriod(period(date(26, 11, 2026), date(26, 11, 2026)), { now: new Date('2026-11-26T00:00:00Z') });
  if (next.ok !== true) throw new Error(JSON.stringify(next));
});

test('period_rule_12_months_not_an_array', () => {
  for (const months of [6, {}, '6']) error(period(date(1, 1, 2020), date(31, 12, 2020), { months }), 'period.months must be');
});

test('period_rule_13_across_the_year', () => {
  error(period(date(30, 12, 2023), date(2, 1, 2024), { months: [2] }), 'no day from 2023-12-30 to 2024-01-02 falls in months [2]');
  ok(period(date(30, 12, 2023), date(2, 1, 2024), { months: [1] }));
});

test('period_rule_13_not_added_to_rule_9', () => {
  const r = check(period(date(9, 1, 2024), date(3, 1, 2024), { months: [7] }));
  if (r.ok !== false || r.errors.some((e) => e.startsWith('no day from'))) throw new Error(JSON.stringify(r.errors));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
