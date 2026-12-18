#!/usr/bin/env node
// tools/test-userfamily.mjs - archives declared by the person asking.
//
// The six families here are the ones this project has probed. Somebody who
// knows their own archive should be able to name it and have it treated the
// same way: ranked against the others, tiled across a window, costed, gated.
//
// A declaration is NOT trusted. It is validated, and every field it gets wrong
// is named -- a template with no placeholder, a coverage window that runs
// backwards, a box outside the world. The alternative is a family that plans
// beautifully and reads nothing, which is the failure this file exists to make
// impossible.
//
// Carried on the QUERY rather than in module state, deliberately: the server
// answers several people at once, and one person's archive must never appear
// in another's ranking.

import { validateFamily, familiesFor, candidatesFor } from '../lib/source-templates.mjs';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

/* A plausible declaration: a yearly Zarr store over the continental US. */
const good = () => ({
  id: 'my-archive',
  title: 'My archive',
  format: 'zarr',
  url: 'https://example.com/{YYYY}.zarr',
  cadenceHours: 1,
  coverage: { bbox: [-130, 20, -60, 55], resolutionDeg: 0.25,
    start: '2003-01-01', end: '2020-12-31' },
  variables: ['LST'],
});

console.log('user-declared source families\n');

console.log('[a declaration is checked, not believed]');
test('a complete declaration is accepted', () => {
  const errors = validateFamily(good());
  assert(errors.length === 0, `unexpected errors: ${errors.join('; ')}`);
});

test('every missing essential is named, not just the first', () => {
  const errors = validateFamily({ id: 'x' });
  for (const want of ['url', 'variable', 'coverage'])
    assert(errors.some((e) => e.toLowerCase().includes(want)),
      `nothing said about ${want}: ${errors.join('; ')}`);
});

test('a url with no date placeholder is allowed, as one whole store', () => {
  /* ERA5 is exactly this shape: one store for the entire record, no {YYYY}.
     Refusing it would refuse a real and common archive. */
  const errors = validateFamily({ ...good(), url: 'https://example.com/all.zarr' });
  assert(errors.length === 0, `a single-store archive is legitimate: ${errors.join('; ')}`);
});

test('a backwards coverage window is refused', () => {
  const errors = validateFamily({ ...good(),
    coverage: { ...good().coverage, start: '2020-01-01', end: '2003-01-01' } });
  assert(errors.some((e) => /start|end|before|after|order/i.test(e)),
    `nothing said about the window order: ${errors.join('; ')}`);
});

test('a box outside the world is refused', () => {
  const errors = validateFamily({ ...good(),
    coverage: { ...good().coverage, bbox: [-200, 20, -60, 55] } });
  assert(errors.some((e) => /bbox|longitude|range/i.test(e)),
    `nothing said about the box: ${errors.join('; ')}`);
});

test('a non-https url is refused, the same guard discovery applies', () => {
  const errors = validateFamily({ ...good(), url: 'ftp://example.com/{YYYY}.zarr' });
  assert(errors.some((e) => /http/i.test(e)), `scheme not checked: ${errors.join('; ')}`);
});

test('an id colliding with a built-in family is refused', () => {
  /* Shadowing "aorc" would make a plan mean two different things depending on
     who asked, and the cost card would name an archive nobody chose. */
  const errors = validateFamily({ ...good(), id: 'aorc' });
  assert(errors.some((e) => /aorc|already|built-in|taken/i.test(e)),
    `collision not caught: ${errors.join('; ')}`);
});

console.log('\n[it takes part in discovery like any other family]');
test('a declared family is ranked alongside the built-ins', () => {
  const q = {
    bbox: [-94, 41, -93, 42], variable: 'LST',
    time: { start: '2010-06-01', end: '2010-06-02' },
    extraFamilies: [good()],
  };
  const fams = familiesFor(q);
  assert(fams.some((f) => f.id === 'my-archive'),
    `declared family missing from ${fams.map((f) => f.id).join(', ') || '(none)'}`);
});

test('it is filtered on coverage like any other family', () => {
  /* Declared 2003-2020, asked about 1990: it must drop out rather than be
     offered because the person who declared it also asked the question. */
  const q = {
    bbox: [-94, 41, -93, 42], variable: 'LST',
    time: { start: '1990-06-01', end: '1990-06-02' },
    extraFamilies: [good()],
  };
  assert(!familiesFor(q).some((f) => f.id === 'my-archive'),
    'a declared family outside its own window must not be offered');
});

test('a variable it does not carry excludes it', () => {
  const q = {
    bbox: [-94, 41, -93, 42], variable: 'APCP',
    time: { start: '2010-06-01', end: '2010-06-02' },
    extraFamilies: [good()],
  };
  assert(!familiesFor(q).some((f) => f.id === 'my-archive'),
    'it declares LST only');
});

test('candidates are built from its template', () => {
  const q = {
    bbox: [-94, 41, -93, 42], variable: 'LST',
    time: { start: '2010-06-01', end: '2010-06-02' },
    extraFamilies: [good()],
  };
  const c = candidatesFor(q).find((x) => x.family === 'my-archive');
  assert(c, 'no candidate built for the declared family');
  assert(/2010\.zarr$/.test(c.urls[0]),
    `the template should resolve {YYYY}: got ${c.urls[0]}`);
});

test('one request\'s archive does not leak into another\'s', () => {
  /* The property that makes this safe to accept over HTTP. */
  const withIt = familiesFor({ bbox: [-94, 41, -93, 42], variable: 'LST',
    time: { start: '2010-06-01', end: '2010-06-02' }, extraFamilies: [good()] });
  const without = familiesFor({ bbox: [-94, 41, -93, 42], variable: 'LST',
    time: { start: '2010-06-01', end: '2010-06-02' } });
  assert(withIt.some((f) => f.id === 'my-archive'), 'should be there when declared');
  assert(!without.some((f) => f.id === 'my-archive'),
    'and gone when it was not -- no module-level state');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
