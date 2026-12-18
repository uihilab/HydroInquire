#!/usr/bin/env node
// tools/test-character.mjs - the one model call in adaptive sampling.
//
// The inference URL is pointed at a dead port before the module is imported,
// so this file asserts the failing path and never depends on the lab service
// being up. tools/test-server-form.mjs makes the same promise the same way.

process.env.HYDROINQUIRE_INFER_URL = 'http://127.0.0.1:9';
process.env.HYDROINQUIRE_NO_WARMUP = '1';

import '../lib/env.mjs';
import { characterPrompt, CHARACTER_SCHEMA, characterOf } from '../lib/character.mjs';

let passed = 0, failed = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

console.log('variable character tests\n');

await test('an unreachable model gives null, not a thrown error', async () => {
  /* The pilot must run regardless. A measurement that needs a language service
     to finish is a measurement that stops working when a lab GPU does -- and
     that endpoint was returning HTTP 403 earlier today. A model that cannot be
     reached costs a refusal on the ambiguous cases and nothing on the clear
     ones, which is a cost the feature can carry. */
  const c = await characterOf('APCP', 'Tampa', [6, 7, 8], { timeoutMs: 300 });
  assert(c === null, `expected null, got ${JSON.stringify(c)}`);
});

await test('the prompt names the variable, the place and the season', () => {
  const p = characterPrompt('APCP', 'Tampa', [6, 7, 8]);
  assert(/APCP/.test(p), 'the prompt must carry the variable');
  assert(/Tampa/.test(p), 'the prompt must carry the place');
  assert(/June|Jun\b|\b6\b/.test(p), 'the prompt must carry the season');
});

await test('the prompt survives a question with no place and no season', () => {
  /* Both are optional on a query. A prompt that interpolated "undefined" would
     still get an answer from the model, and it would be an answer about
     nowhere. */
  const p = characterPrompt('TMP', null, null);
  assert(!/undefined|null/.test(p), `the prompt leaked a placeholder: ${p}`);
  assert(/TMP/.test(p), 'the variable must still be named');
});

await test('the prompt asks for no numbers', () => {
  /* AI.md: the model makes semantic judgements and code does everything that
     can be got wrong by arithmetic. sigma, rho and day counts belong to
     lib/pilot.mjs. A model asked for one answers fluently and wrongly, with a
     decimal point on it, and nothing downstream would catch that. */
  const p = characterPrompt('TMP', 'Paris', null).toLowerCase();
  for (const word of ['how many', 'sigma', 'standard deviation', 'sample size',
                      'percent', 'estimate the', 'compute']) {
    assert(!p.includes(word), `the prompt must not ask for "${word}"`);
  }
});

await test('the schema admits only the four characters and a boolean', () => {
  const props = CHARACTER_SCHEMA.properties;
  assert(JSON.stringify([...props.character.enum].sort()) ===
    JSON.stringify(['intermittent', 'smooth', 'spiky', 'synoptic']),
    `characters are ${JSON.stringify(props.character.enum)}`);
  assert(props.sampleable.type === 'boolean', 'sampleable must be a boolean');
  assert(JSON.stringify([...props.unit.enum].sort()) === JSON.stringify(['day', 'week']),
    `units are ${JSON.stringify(props.unit.enum)}`);
  assert(CHARACTER_SCHEMA.additionalProperties === false,
    'the schema must refuse fields nobody asked for');
});

await test('the schema asks for no quantity of any kind', () => {
  /* The other half of the same rule: even if the prompt behaved, a schema with
     a number field in it invites one. */
  for (const [name, prop] of Object.entries(CHARACTER_SCHEMA.properties)) {
    assert(prop.type !== 'number' && prop.type !== 'integer',
      `"${name}" is a ${prop.type}; the model must not return a quantity`);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
