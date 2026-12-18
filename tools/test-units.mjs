#!/usr/bin/env node
// tools/test-units.mjs - unit harmonisation.
import { normalizeUnit, unitInfo, convert, comparable, accumulationToRate, UnitError, zeroBaseline,
  withUnits }
  from '../lib/units.mjs';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}
const near = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));

console.log('unit harmonisation tests\n');

console.log('[spelling]');
test('folds the CF spellings of kg m-2 onto one form', () => {
  for (const s of ['kg/m^2', 'kg/m2', 'kg m**-2', 'kg m^-2', 'kg m-2'])
    assert(normalizeUnit(s) === 'kg m-2', `${s} -> ${normalizeUnit(s)}`);
});
test('folds mass-flux spellings', () => {
  for (const s of ['kg m-2 s-1', 'kg/m^2/s', 'kg m**-2 s**-1'])
    assert(normalizeUnit(s) === 'kg m-2 s-1', `${s} -> ${normalizeUnit(s)}`);
});
test('treats empty and unknown markers as absent', () => {
  for (const s of [null, '', '  ', 'unknown', 'n/a', '-'])
    assert(normalizeUnit(s) === null, `${JSON.stringify(s)} should be null`);
});
test('an unrecognised unit passes through rather than being guessed', () => {
  assert(normalizeUnit('furlongs per fortnight') === 'furlongs per fortnight',
    'must not invent a mapping');
  assert(unitInfo('furlongs per fortnight').kind === null, 'kind must be null');
});

console.log('\n[depth]');
test('kg m-2 is 1 mm of water', () => {
  assert(convert(1, 'kg/m^2', 'mm').value === 1, 'water equivalent is factor 1');
});
test('inches to mm', () => {
  assert(near(convert(1, 'in', 'mm').value, 25.4), 'inch');
});
test('m to mm', () => {
  assert(convert(0.05, 'm', 'mm').value === 50, 'metres');
});

console.log('\n[rate]');
test('kg m-2 s-1 to mm/day is 86400', () => {
  assert(near(convert(1, 'kg m-2 s-1', 'mm/day').value, 86400), 'mass flux');
});
test('mm/hr to mm/day is 24', () => {
  assert(near(convert(1, 'mm/hr', 'mm/day').value, 24), 'hourly rate');
});
test('the cross-file study rule holds: kg/m^2/day is mm/day, factor 1', () => {
  assert(convert(3.2, 'kg/m^2/day', 'mm/day').value === 3.2, 'factor must be 1');
});

console.log('\n[the trap]');
test('depth to rate is REFUSED, not silently multiplied', () => {
  let err = null;
  try { convert(1, 'kg m-2', 'mm/day'); } catch (e) { err = e; }
  assert(err instanceof UnitError, 'must throw a UnitError');
  assert(err.code === 'needs-interval', `expected needs-interval, got ${err.code}`);
  assert(/interval/.test(err.message), 'the message must name the missing information');
});
test('rate to depth is refused too', () => {
  let code = null;
  try { convert(1, 'mm/day', 'mm'); } catch (e) { code = e.code; }
  assert(code === 'needs-interval', `got ${code}`);
});
test('comparable() reports the refusal rather than throwing', () => {
  assert(comparable('kg m-2', 'mm') === true, 'both depths');
  assert(comparable('kg m-2', 'mm/day') === false, 'depth vs rate');
  assert(comparable('mm/day', 'K') === false, 'rate vs temperature');
});
test('resampling is possible but must state the interval', () => {
  /* AORC APCP_surface is kg m-2 accumulated over ONE HOUR. */
  const r = accumulationToRate(0.4024, 'kg/m^2', 'mm/day', 3600);
  assert(near(r.value, 0.4024 * 24), `expected ${0.4024 * 24}, got ${r.value}`);
});
test('resampling without an interval is refused', () => {
  let code = null;
  try { accumulationToRate(1, 'kg m-2', 'mm/day', 0); } catch (e) { code = e.code; }
  assert(code === 'bad-interval', `got ${code}`);
});

console.log('\n[temperature]');
test('K to degC subtracts 273.15', () => {
  assert(near(convert(300, 'K', 'degC').value, 26.85), 'kelvin to celsius');
});
test('degC to degF', () => {
  assert(near(convert(100, 'degC', 'degF').value, 212, 1e-6), 'boiling point');
  assert(near(convert(0, 'degC', 'degF').value, 32, 1e-6), 'freezing point');
});
test('degF to K round trips', () => {
  const k = convert(72, 'degF', 'K').value;
  assert(near(convert(k, 'K', 'degF').value, 72, 1e-6), 'round trip');
});
test('offsets are not applied as plain factors', () => {
  /* The classic bug: treating 0 degC as 0 K. */
  assert(convert(0, 'degC', 'K').value !== 0, '0 C must not be 0 K');
  assert(near(convert(0, 'degC', 'K').value, 273.15), '0 C is 273.15 K');
});

console.log('\n[other kinds]');
test('wind speeds', () => {
  assert(near(convert(1, 'kt', 'm/s').value, 0.514444), 'knots');
  assert(near(convert(36, 'km/h', 'm/s').value, 10), 'km/h');
});
test('pressure', () => {
  assert(convert(1013.25, 'hPa', 'Pa').value === 101325, 'hPa to Pa');
  assert(convert(1, 'mb', 'hPa').value === 1, 'millibar is hPa');
});
test('crossing kinds is refused with a clear reason', () => {
  let msg = '';
  try { convert(1, 'K', 'm/s'); } catch (e) { msg = e.message; }
  assert(/cannot convert temp .* to speed/.test(msg), `got "${msg}"`);
});

console.log('\n[real store units seen so far]');
test('AORC APCP_surface reports kg/m^2 and is a depth', () => {
  const i = unitInfo('kg/m^2');
  assert(i.canonical === 'kg m-2' && i.kind === 'depth', JSON.stringify(i));
});
test('the demo store reports mm/day and is a rate', () => {
  const i = unitInfo('mm/day');
  assert(i.canonical === 'mm/day' && i.kind === 'rate', JSON.stringify(i));
});
test('so AORC and the demo store cannot be compared without an interval', () => {
  assert(comparable('kg/m^2', 'mm/day') === false,
    'this pairing is exactly why the interval must be declared');
});

console.log('\n[does a bar from zero tell the truth?]');

test('zero is a baseline for amounts, not for temperature or pressure', () => {
  /* The chart form follows this, and getting it wrong is the classic
     deception: bar length encodes magnitude from a baseline. Iowa at 300.74 K
     and 300.81 K drawn from zero are indistinguishable; from a truncated axis
     they turn 0.07 K into a cliff. */
  for (const u of ['mm', 'cm', 'm', 'in', 'kg m-2'])
    assert(zeroBaseline(u), `${u} is a depth and starts at zero`);
  for (const u of ['mm/day', 'mm/hr', 'mm/s', 'in/day', 'kg m-2 s-1'])
    assert(zeroBaseline(u), `${u} is a rate and starts at zero`);
  for (const u of ['m/s', 'km/h', 'kt', 'mph'])
    assert(zeroBaseline(u), `${u} is a speed and starts at zero`);
  for (const u of ['K', 'degC', 'degF'])
    assert(!zeroBaseline(u), `${u} is an interval scale; zero is not its bottom`);
  /* Pressure has an absolute zero, but every weather value sits near 101 kPa,
     so a bar from zero carries no information. */
  for (const u of ['Pa', 'hPa', 'kPa'])
    assert(!zeroBaseline(u), `${u} is charted by position`);
});

test('an unknown unit is charted by position, never by length', () => {
  /* The safe direction: a dot plot cannot misstate a proportion, so anything
     this module does not classify gets one. A hand-rolled regex over unit
     spellings used to live in the client and got degC, degF, hPa, kt, cm, in
     and mm/hr wrong -- some as bars, some as dots, silently. */
  for (const u of [null, undefined, '', '%', 'W m-2', 'kg/kg', 'nonsense'])
    assert(!zeroBaseline(u), `${JSON.stringify(u)} must not be drawn as bars`);
  /* And a spelling this module does normalize is classified on its meaning, not
     its punctuation -- which is the whole reason this is derived from the unit
     table instead of matched against a list of strings. */
  assert(zeroBaseline('mm day-1'), 'mm day-1 is mm/day, a rate, so bars are honest');
});

console.log('\n[reporting a unit that was actually measured]');
test('a measured unit is printed with the number', () => {
  assert(withUnits('282.54', 'K') === '282.54 K', withUnits('282.54', 'K'));
  assert(withUnits('0.037', 'm') === '0.037 m', withUnits('0.037', 'm'));
});
test('no measured unit prints no unit, never the word undefined', () => {
  /* tools/ask.mjs printed `${value} ${q.units_out}`, and units_out is not in
     the planner's schema, so every planner-built answer read "282.54
     undefined". Printing nothing is the honest form of not knowing. */
  for (const missing of [undefined, null, '']) {
    const out = withUnits('282.54', missing);
    assert(out === '282.54', `expected bare number, got "${out}"`);
    assert(!/undefined|null/.test(out), `leaked a placeholder: "${out}"`);
  }
});
test('a declared unit cannot be smuggled in as a second argument', () => {
  /* The rule this function exists to enforce: only what the reader measured.
     ERA5 publishes precipitation in metres; a query carrying units_out "mm"
     once made the CLI print 0.00 mm for 3.7e-5 m -- the wrong name AND a
     factor of a thousand. See tools/test-effort.mjs, which pins r.units === 'm'
     for exactly that query. */
  assert(withUnits('0.000037', 'm') === '0.000037 m',
    'the measured unit is the only one that may appear');
  assert(withUnits.length === 2,
    'withUnits must take (text, measured) only -- a third "declared" argument ' +
    'would reintroduce the fallback this replaces');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
