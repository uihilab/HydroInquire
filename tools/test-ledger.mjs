#!/usr/bin/env node
// tools/test-ledger.mjs - five questions per dataset, and what spends one.
//
// Two rules this file exists to hold. A refusal must be free: charging
// somebody for the tool's own limits punishes the wrong party, and a person who
// cannot tell in advance which questions are answerable would be paying to find
// out. And the thread handed to the model carries questions and typed intents
// but never the model's own prose, because a narration fed back becomes
// established fact by turn five with no schema able to catch it.

import '../lib/env.mjs';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'hydroinquire-ledger-'));
process.env.HYDROINQUIRE_CACHE_DIR = dir;

const { CAP, loadLedger, recordAsk, remaining, thread } =
  await import('../lib/question-ledger.mjs');

let passed = 0, failed = 0, skipped = 0;
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) {
    if (e && e.skip) { skipped++; console.log(`SKIP (${e.message})`); return; }
    failed++; console.log('FAIL'); console.error('    ->', e.message);
  }
}

const intent = (op) => ({ op, over: 'space', viz: 'map' });

console.log('question ledger tests\n');

await test('a dataset nobody has asked about starts with all five', () => {
  assert(CAP === 5, `CAP is ${CAP}`);
  assert(remaining('fresh0000') === 5, `remaining ${remaining('fresh0000')}`);
  const l = loadLedger('fresh0000');
  assert(l.answered === 0 && l.asked.length === 0, 'a fresh ledger is not empty');
});

await test('an answered question spends one', () => {
  recordAsk('spend0001', { question: "where's it wettest?", intent: intent('max'),
    outcome: 'answered' });
  assert(remaining('spend0001') === 4, `remaining ${remaining('spend0001')}`);
});

await test('a refusal is free', () => {
  recordAsk('free0001', { question: 'what caused it?', intent: null, outcome: 'refused' });
  assert(remaining('free0001') === 5, `remaining ${remaining('free0001')}`);
  /* Recorded but not charged: the thread still needs to know it was asked, so
     the model does not propose the same impossible thing twice. */
  assert(loadLedger('free0001').asked.length === 1, 'the refusal was not recorded');
});

await test('a cost proposal the person declined is free', () => {
  recordAsk('free0002', { question: 'biggest trend?', intent: intent('trend'),
    outcome: 'proposed' });
  assert(remaining('free0002') === 5, `remaining ${remaining('free0002')}`);
});

await test('the cap holds and does not go negative', () => {
  for (let i = 0; i < 8; i++)
    recordAsk('cap00001', { question: `q${i}`, intent: intent('mean'), outcome: 'answered' });
  assert(remaining('cap00001') === 0, `remaining ${remaining('cap00001')}`);
});

await test('the count survives a reload, because it is on disk', () => {
  recordAsk('disk0001', { question: 'q', intent: intent('max'), outcome: 'answered' });
  recordAsk('disk0001', { question: 'q2', intent: intent('min'), outcome: 'answered' });
  /* Read back through a fresh load rather than from anything held in memory:
     the browser reloads and the count must not reset with it. */
  assert(loadLedger('disk0001').answered === 2, 'the count did not persist');
});

await test('the thread carries questions and intents, and no prose at all', () => {
  recordAsk('thread01', { question: 'first', intent: intent('max'), outcome: 'answered',
    /* A caller passing a narration must not get it back out. The model's own
       sentences are never input to its next judgement. */
    narration: 'Iowa is the wettest part of the basin, averaging 4.2 mm/day.' });
  recordAsk('thread01', { question: 'second', intent: intent('min'), outcome: 'answered' });
  const t = thread('thread01');
  assert(t.length === 2, `thread length ${t.length}`);
  assert(t[0].question === 'first', `oldest first: got ${t[0].question}`);
  const serialised = JSON.stringify(t);
  assert(!serialised.includes('wettest part of the basin'), 'a narration reached the thread');
  assert(!serialised.includes('narration'), 'the narration field reached the thread');
  assert(t[0].intent.op === 'max', 'the intent did not survive');
});

await test('a narration never even reaches the file on disk', () => {
  /* Belt and braces on the rule above: if it is not stored, it cannot leak
     through some later reader that forgets to strip it. */
  const l = loadLedger('thread01');
  assert(!JSON.stringify(l).includes('wettest part of the basin'),
    'a narration was written to disk');
});

await test('the thread is bounded, keeping the most recent turns', () => {
  for (let i = 0; i < 9; i++)
    recordAsk('thread02', { question: `q${i}`, intent: intent('mean'), outcome: 'answered' });
  const t = thread('thread02', 4);
  assert(t.length === 4, `thread length ${t.length}`);
  assert(t[3].question === 'q8', `newest is ${t[3].question}`);
  assert(t[0].question === 'q5', `oldest kept is ${t[0].question}`);
});

await test('two keys are two budgets', () => {
  recordAsk('keyA0001', { question: 'q', intent: intent('max'), outcome: 'answered' });
  assert(remaining('keyB0001') === 5, `key B leaked: ${remaining('keyB0001')}`);
});

await test('a corrupt ledger reads as empty rather than throwing', () => {
  mkdirSync(join(dir, 'questions'), { recursive: true });
  writeFileSync(join(dir, 'questions', 'bad00001.q.json'), '{not json');
  const l = loadLedger('bad00001');
  assert(l.answered === 0, 'a corrupt file was trusted');
  /* Losing a count is a small wrong; a 500 on every follow-up because one file
     was truncated by a crash is a large one. */
  assert(remaining('bad00001') === 5, 'a corrupt file blocked the dataset');
});

rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed > 0 ? 1 : 0);
