// lib/units.mjs
//
// Unit harmonisation for cross-dataset comparison. Two products only mean the
// same thing after their units agree, and the numbers are meaningless until
// then.
//
// Two rules, both borrowed from HydroSlice's own normaliseUnits:
//
//   1. Never guess. An unrecognised unit passes through and is reported, rather
//      than being rewritten into something plausible. A cosmetic problem beats
//      a wrong number.
//   2. Refuse conversions that need context the unit string does not carry.
//      Turning an hourly accumulation (kg m-2) into a daily rate (mm/day) is a
//      RESAMPLING, not a conversion: it needs the sampling interval, which
//      belongs to the dataset. Multiplying by 24 and calling it a unit fix is
//      exactly the kind of quiet error this whole project exists to avoid.

/* ── spelling ─────────────────────────────────────────────────────────────
   CF units arrive spelled half a dozen ways. Fold them onto one form first,
   so the conversion table has one key per real unit. */
const ALIASES = new Map(Object.entries({
  /* Celsius as files spell it: CF writes degC or degree_C, people write °C. */
  '°C': 'degC', '°c': 'degC', 'deg_C': 'degC', 'deg_c': 'degC', 'degree_C': 'degC',
  'degree_c': 'degC', 'degrees_C': 'degC', 'degrees_c': 'degC', 'deg C': 'degC', 'deg c': 'degC',
  'celsius': 'degC', 'C': 'degC',
  'kg/m^2': 'kg m-2',
  'kg/m2': 'kg m-2',
  'kg m**-2': 'kg m-2',
  'kg m^-2': 'kg m-2',
  'kg/m^2/s': 'kg m-2 s-1',
  'kg/m2/s': 'kg m-2 s-1',
  'kg m**-2 s**-1': 'kg m-2 s-1',
  'kg m^-2 s^-1': 'kg m-2 s-1',
  'kg/m^2/day': 'mm/day',
  'kg m-2 day-1': 'mm/day',
  'mm day-1': 'mm/day',
  'mm/d': 'mm/day',
  'mm hr-1': 'mm/hr',
  'mm/h': 'mm/hr',
  'mm/hour': 'mm/hr',
  'millimeter': 'mm',
  'millimetre': 'mm',
  'millimeters': 'mm',
  'metre': 'm',
  'meter': 'm',
  'meters': 'm',
  'inch': 'in',
  'inches': 'in',
  'degrees_c': 'degC',
  'degree_celsius': 'degC',
  'celsius': 'degC',
  'c': 'degC',
  'degrees_k': 'K',
  'kelvin': 'K',
  'degrees_f': 'degF',
  'fahrenheit': 'degF',
  'm s-1': 'm/s',
  'm s**-1': 'm/s',
  'm/sec': 'm/s',
  'metres per second': 'm/s',
  'knots': 'kt',
  'knot': 'kt',
  'km h-1': 'km/h',
  'kph': 'km/h',
  'millibar': 'hPa',
  'mbar': 'hPa',
  'mb': 'hPa',
  'pascal': 'Pa',
}));

export function normalizeUnit(raw) {
  if (raw == null) return null;
  let s = String(raw).replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
  if (!s || /^(unknown|undefined|none|-|n\/a)$/i.test(s)) return null;
  const lower = s.toLowerCase();
  if (ALIASES.has(s)) return ALIASES.get(s);
  if (ALIASES.has(lower)) return ALIASES.get(lower);
  return s;
}

/* ── the table ────────────────────────────────────────────────────────────
   `kind` is what makes two units comparable. Conversion within a kind is a
   scalar (plus an offset for temperature). Across kinds it is refused.

   depth      an amount of water that fell, base mm
   rate       an amount per unit time, base mm/day
   temp       base K
   speed      base m/s
   pressure   base Pa                                                        */
const UNITS = new Map(Object.entries({
  /* depth. 1 kg of water spread over 1 m^2 is a 1 mm layer, so kg m-2 is a
     depth for water and converts to mm with factor 1. */
  'mm': { kind: 'depth', toBase: 1 },
  'cm': { kind: 'depth', toBase: 10 },
  'm': { kind: 'depth', toBase: 1000 },
  'in': { kind: 'depth', toBase: 25.4 },
  'kg m-2': { kind: 'depth', toBase: 1, note: 'water equivalent depth' },

  /* rate */
  'mm/day': { kind: 'rate', toBase: 1 },
  'mm/hr': { kind: 'rate', toBase: 24 },
  'mm/s': { kind: 'rate', toBase: 86400 },
  'kg m-2 s-1': { kind: 'rate', toBase: 86400, note: 'mass flux, water equivalent' },
  'in/day': { kind: 'rate', toBase: 25.4 },

  /* temperature */
  'K': { kind: 'temp', toBase: 1, offset: 0 },
  'degC': { kind: 'temp', toBase: 1, offset: 273.15 },
  'degF': { kind: 'temp', toBase: 5 / 9, offset: 459.67 * 5 / 9 },

  /* speed */
  'm/s': { kind: 'speed', toBase: 1 },
  'km/h': { kind: 'speed', toBase: 1 / 3.6 },
  'kt': { kind: 'speed', toBase: 0.514444 },
  'mph': { kind: 'speed', toBase: 0.44704 },

  /* pressure */
  'Pa': { kind: 'pressure', toBase: 1 },
  'hPa': { kind: 'pressure', toBase: 100 },
  'kPa': { kind: 'pressure', toBase: 1000 },
}));

export function unitInfo(raw) {
  const canonical = normalizeUnit(raw);
  if (!canonical) return null;
  const entry = UNITS.get(canonical);
  return entry ? { canonical, ...entry } : { canonical, kind: null };
}

/**
 * Is zero a useful baseline for a bar of this unit?
 *
 * A bar encodes magnitude as length from a baseline, so it tells the truth only
 * when that baseline is a real zero. Depths, rates and speeds have one: no rain
 * is 0 mm. Temperature does not -- Iowa at 300.74 K and 300.81 K drawn from zero
 * are indistinguishable, and drawn from a truncated axis they turn 0.07 K into a
 * cliff. Pressure technically has one, a vacuum, but every weather value sits
 * near 101 kPa so a bar from zero carries no information either; it is charted
 * by position too.
 *
 * Derived from the `kind` this module already assigns, so a unit spelled a new
 * way cannot quietly change how an answer is drawn.
 */
export function zeroBaseline(raw) {
  const kind = unitInfo(raw)?.kind ?? null;
  return kind === 'depth' || kind === 'rate' || kind === 'speed';
}

/**
 * A number and the unit that was MEASURED alongside it, as text.
 *
 * The rule: only a unit the reader took from the store may be printed. Not one
 * the question asked for, not one the query declared, not one a model
 * suggested. Nothing here converts -- if a source publishes Kelvin, the answer
 * says Kelvin.
 *
 * This exists because both report sites got it wrong in the same way.
 * `tools/ask.mjs` printed `${value} ${q.units_out}`, and `units_out` is not in
 * the planner's schema, so every planner-built answer read "282.54 undefined".
 * When it WAS set the result was worse: ERA5 publishes precipitation in metres,
 * and a query carrying units_out "mm" printed 0.00 mm for 3.7e-5 m -- the wrong
 * name and a factor of a thousand. tools/test-effort.mjs pins r.units === 'm'
 * for that exact query, so the reader was right and the printer was not.
 *
 * Deliberately two arguments. A third for "the unit we hoped for" is the
 * fallback this replaces, and it would grow back the moment it were possible.
 */
export function withUnits(text, measured) {
  return measured ? `${text} ${measured}` : `${text}`;
}

export class UnitError extends Error {
  constructor(message, code) { super(message); this.name = 'UnitError'; this.code = code; }
}

/**
 * Convert a value between units.
 *
 * @returns { value, from, to, factor, offset, note }
 * @throws  UnitError when the units are unknown, or when the conversion needs
 *          information a unit string cannot carry.
 */
export function convert(value, fromRaw, toRaw) {
  const from = unitInfo(fromRaw);
  const to = unitInfo(toRaw);

  if (!from) throw new UnitError(`no source unit given`, 'no-source');
  if (!to) throw new UnitError(`no target unit given`, 'no-target');
  if (from.canonical === to.canonical)
    return { value, from: from.canonical, to: to.canonical, factor: 1, offset: 0 };

  if (from.kind === null)
    throw new UnitError(
      `unit "${from.canonical}" is not in the conversion table, so it is left ` +
      `alone rather than guessed at`, 'unknown-unit');
  if (to.kind === null)
    throw new UnitError(
      `target unit "${to.canonical}" is not in the conversion table`, 'unknown-unit');

  /* The trap: depth and rate look interchangeable and are not. Going from an
     accumulation to a rate needs the accumulation interval, which lives on the
     dataset, not in the unit. */
  if ((from.kind === 'depth' && to.kind === 'rate') ||
      (from.kind === 'rate' && to.kind === 'depth'))
    throw new UnitError(
      `"${from.canonical}" is an ${from.kind === 'depth' ? 'amount' : 'a rate'} and ` +
      `"${to.canonical}" is ${to.kind === 'depth' ? 'an amount' : 'a rate'}. ` +
      `Converting between them needs the accumulation interval, which the unit ` +
      `does not carry. Declare the dataset's interval and resample explicitly.`,
      'needs-interval');

  if (from.kind !== to.kind)
    throw new UnitError(
      `cannot convert ${from.kind} ("${from.canonical}") to ${to.kind} ("${to.canonical}")`,
      'incompatible');

  if (from.kind === 'temp') {
    const kelvin = value * from.toBase + (from.offset || 0);
    const out = (kelvin - (to.offset || 0)) / to.toBase;
    return { value: out, from: from.canonical, to: to.canonical, factor: from.toBase / to.toBase, offset: from.offset - to.offset };
  }

  const factor = from.toBase / to.toBase;
  return {
    value: value * factor,
    from: from.canonical, to: to.canonical, factor, offset: 0,
    note: from.note || to.note || undefined,
  };
}

/** True when two units can be compared without extra context. */
export function comparable(a, b) {
  try { convert(1, a, b); return true; } catch { return false; }
}

/**
 * Resample an accumulation to a rate, which convert() deliberately refuses.
 * Explicit, visible, and requires the interval to be stated.
 *
 * @param intervalSeconds the period each stored value accumulates over
 */
export function accumulationToRate(value, fromRaw, toRaw, intervalSeconds) {
  const from = unitInfo(fromRaw);
  if (!from || from.kind !== 'depth')
    throw new UnitError(`accumulationToRate expects a depth unit, got "${fromRaw}"`, 'not-depth');
  if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0)
    throw new UnitError('accumulationToRate needs a positive interval in seconds', 'bad-interval');

  const mm = convert(value, from.canonical, 'mm').value;
  const mmPerDay = mm * (86400 / intervalSeconds);
  return convert(mmPerDay, 'mm/day', toRaw);
}

export const KNOWN_UNITS = [...UNITS.keys()];
