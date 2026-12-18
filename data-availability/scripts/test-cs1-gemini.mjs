import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractPython, parseFinalJson, scrub, callUsd, capMs, hydroinquireMs, spentFrom,
  runAll, runPython, worstUsd, parseArgs, SYSTEM_PROMPT} from './cs1-gemini.mjs';

const KEY = 'AQ.test-secret-key-123';
const Q = [{ id: 'q1', question: 'Average 2 m temperature in London in July 2019' },
  { id: 'q2', question: 'Highest temperature in London during July 2019' }];

function dir() { return mkdtempSync(join(tmpdir(), 'cs1-gemini-test-')); }

/* A fake Gemini: each call returns the next reply; records the request bodies. */
function fakeGemini(replies, usage = { promptTokenCount: 1000, candidatesTokenCount: 500, thoughtsTokenCount: 500 }) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const reply = replies[calls.length - 1];
    if (reply instanceof Error) throw reply;
    if (reply?.status) return new Response(reply.text, { status: reply.status });
    return new Response(JSON.stringify({ modelVersion: 'gemini-test-flash',
      usageMetadata: usage,
      candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [
        { text: 'thinking...', thought: true }, { text: reply }] } }] }), { status: 200 });
  };
  return { fetchImpl, calls };
}
const code = (body) => 'Here you go:\n```python\n' + body + '\n```\n';
const ok = (answer = 291.8) => ({ code: 0, stdout: `log line\n{"answer": ${answer}, "units": "K", "region": "box", "notes": ""}\n`, stderr: '', ms: 10, timedOut: false });

function setup({ hydroinquire = [{ id: 'q1', autoRung: true, status: 'ok', totalMs: 60_000 },
  { id: 'q2', autoRung: true, status: 'ok', totalMs: 60_000 }], extra = [] } = {}) {
  const d = dir();
  const hydroinquirePath = join(d, 'hydroinquire.jsonl');
  writeFileSync(hydroinquirePath, hydroinquire.map(r => JSON.stringify(r)).join('\n') + '\n');
  const opts = parseArgs(['--hydroinquire', hydroinquirePath, '--out', join(d, 'out.jsonl'), ...extra]);
  return { d, opts, scriptsDir: join(d, 'scripts'), read: () => readFileSync(opts.out, 'utf8').trim().split('\n').map(l => JSON.parse(l)) };
}

test('extracts the python block and the final JSON line', () => {
  assert.equal(extractPython('x\n```python\nprint(1)\n```\ny'), 'print(1)\n');
  assert.equal(extractPython('```\nprint(2)\n```'), 'print(2)\n');
  assert.equal(extractPython('no code'), null);
  assert.deepEqual(parseFinalJson('a\n{"answer": 1, "units": "K"}\n\n'), { answer: 1, units: 'K' });
  assert.deepEqual(parseFinalJson('{"answer": 1}\ndone'), { answer: 1 });
  assert.equal(parseFinalJson('{"units": "K"}'), null);
});

test('cap is HydroInquire time plus the margin, or --cap-s', () => {
  const recs = [{ id: 'q1', autoRung: true, status: 'failed', totalMs: 5 },
    { id: 'q1', autoRung: true, status: 'ok', totalMs: 120_000 }];
  assert.equal(hydroinquireMs(recs, 'q1'), 120_000);
  assert.equal(hydroinquireMs(recs, 'q2'), null);
  assert.equal(capMs(120_000, { marginMin: 10, capS: null }), 720_000);
  assert.equal(capMs(null, { marginMin: 10, capS: 30 }), 30_000);
  assert.equal(capMs(null, { marginMin: 10, capS: null }), null);
});

test('cost counts thinking tokens as output', () => {
  const usd = callUsd({ promptTokenCount: 1e6, candidatesTokenCount: 5e5, thoughtsTokenCount: 5e5 },
    { usdIn: 1.5, usdOut: 7.5 });
  assert.equal(usd, 1.5 + 7.5);
  assert.equal(spentFrom([{ rounds: [{ usd: 0.1 }, { usd: 0.2 }] }, { rounds: [{}] }]).toFixed(2), '0.30');
});

test('the key is scrubbed and never sent to the script', async () => {
  assert.equal(scrub(`bad key ${KEY} here`, KEY), 'bad key [GEMINI_API_KEY] here');
  const d = dir(); const script = join(d, 's.py');
  writeFileSync(script, 'import os, json\nprint(json.dumps({"answer": len(os.environ), "keys": sorted(os.environ)}))\n');
  process.env.GEMINI_API_KEY_TEST_LEAK = KEY;
  const run = await runPython(script, { timeoutMs: 20_000, python: 'python3', cdsapirc: '/nonexistent' });
  delete process.env.GEMINI_API_KEY_TEST_LEAK;
  assert.equal(run.code, 0, run.stderr);
  assert.ok(!run.stdout.includes(KEY));
  assert.ok(!JSON.parse(run.stdout).keys.some(k => k.includes('GEMINI')));
});

test('a real timeout kills the script', async () => {
  const d = dir(); const script = join(d, 's.py');
  writeFileSync(script, 'import time\ntime.sleep(30)\n');
  const run = await runPython(script, { timeoutMs: 500, python: 'python3', cdsapirc: '/nonexistent' });
  assert.equal(run.timedOut, true);
  assert.ok(run.ms < 5000);
});

test('an error goes back to Gemini and round 2 succeeds', async () => {
  const { opts, scriptsDir, read } = setup();
  opts.only.add('q1');
  const gemini = fakeGemini([code('raise SystemExit(1)'), code('print(1)')]);
  const runs = [{ code: 1, stdout: '', stderr: `Traceback: KeyError 't2m' ${KEY}`, ms: 5, timedOut: false }, ok()];
  await runAll({ opts, questions: Q, key: KEY, fetchImpl: gemini.fetchImpl,
    runScript: async () => runs.shift(), log: () => {}, scriptsDir });
  const [rec] = read();
  assert.equal(rec.status, 'ok');
  assert.equal(rec.rounds.length, 2);
  assert.equal(rec.answer.answer, 291.8);
  assert.equal(rec.modelVersion, 'gemini-test-flash');
  // round 2 saw round 1's code and its error, thoughts excluded from nothing it needs
  const second = gemini.calls[1].body.contents;
  assert.deepEqual(second.map(c => c.role), ['user', 'model', 'user']);
  assert.match(second[2].parts[0].text, /KeyError 't2m'/);
  assert.equal(gemini.calls[0].body.systemInstruction.parts[0].text, SYSTEM_PROMPT);
  assert.equal(gemini.calls[0].headers['x-goog-api-key'], KEY);
  assert.ok(!readFileSync(opts.out, 'utf8').includes(KEY), 'key leaked into the record');
  assert.ok(existsSync(join(scriptsDir, 'q1-r1.py')) && existsSync(join(scriptsDir, 'q1-r2.py')));
});

test('three failures end as failed; a missing code block is fed back', async () => {
  const { opts, scriptsDir, read } = setup();
  opts.only.add('q1');
  const gemini = fakeGemini(['I cannot', code('x'), code('y')]);
  await runAll({ opts, questions: Q, key: KEY, fetchImpl: gemini.fetchImpl,
    runScript: async () => ({ code: 1, stdout: '', stderr: 'boom', ms: 1, timedOut: false }), log: () => {}, scriptsDir });
  const [rec] = read();
  assert.equal(rec.status, 'failed');
  assert.equal(rec.rounds.length, 3);
  assert.equal(rec.rounds[0].error, 'no python code block in the reply');
  assert.match(gemini.calls[1].body.contents.at(-1).parts[0].text, /no ```python code block/);
});

test('a timeout ends the question with no further rounds', async () => {
  const { opts, scriptsDir, read } = setup();
  opts.only.add('q1');
  const gemini = fakeGemini([code('a'), code('b')]);
  let timeoutSeen;
  await runAll({ opts, questions: Q, key: KEY, fetchImpl: gemini.fetchImpl,
    runScript: async (_p, { timeoutMs }) => { timeoutSeen = timeoutMs; return { code: null, signal: 'SIGKILL', stdout: '', stderr: '', ms: timeoutMs, timedOut: true }; },
    log: () => {}, scriptsDir });
  const [rec] = read();
  assert.equal(rec.status, 'timed-out');
  assert.equal(gemini.calls.length, 1);
  assert.ok(timeoutSeen <= 60_000 + 10 * 60_000 && timeoutSeen > 600_000);
});

test('an API error is scrubbed and not counted as finished', async () => {
  const { opts, scriptsDir, read } = setup();
  opts.only.add('q1');
  const gemini = fakeGemini([{ status: 400, text: `bad request for key ${KEY}` }]);
  await runAll({ opts, questions: Q, key: KEY, fetchImpl: gemini.fetchImpl,
    runScript: async () => ok(), log: () => {}, scriptsDir });
  const [rec] = read();
  assert.equal(rec.status, 'api-error');
  assert.ok(!JSON.stringify(rec).includes(KEY));
  // resume: an api-error question is tried again
  const again = fakeGemini([code('print(1)')]);
  await runAll({ opts, questions: Q, key: KEY, fetchImpl: again.fetchImpl,
    runScript: async () => ok(), log: () => {}, scriptsDir });
  assert.equal(read().at(-1).status, 'ok');
});

test('resume skips finished questions; no HydroInquire record and no --cap-s skips', async () => {
  const { opts, scriptsDir, read } = setup({ hydroinquire: [{ id: 'q1', autoRung: true, status: 'ok', totalMs: 1000 }] });
  const gemini = fakeGemini([code('print(1)'), code('print(1)')]);
  const logs = [];
  await runAll({ opts, questions: Q, key: KEY, fetchImpl: gemini.fetchImpl,
    runScript: async () => ok(), log: (...a) => logs.push(a.join(' ')), scriptsDir });
  assert.deepEqual(read().map(r => r.id), ['q1']);
  assert.ok(logs.some(l => /q2: no finished HydroInquire record/.test(l)));
  await runAll({ opts, questions: Q, key: KEY, fetchImpl: gemini.fetchImpl,
    runScript: async () => ok(), log: () => {}, scriptsDir });
  assert.equal(gemini.calls.length, 1);
});

test('the spend cap stops before a call that could cross it, counting earlier records', async () => {
  const { opts, scriptsDir, read } = setup({ extra: ['--max-usd', '1'] });
  // An earlier run already spent $0.90; one call's worst case here is ~$0.25.
  writeFileSync(opts.out, JSON.stringify({ id: 'q0', status: 'ok', rounds: [{ usd: 0.9 }] }) + '\n');
  assert.ok(worstUsd([{ role: 'user', parts: [{ text: 'x' }] }], opts) > 0.1);
  const gemini = fakeGemini([code('print(1)')]);
  const logs = [];
  await runAll({ opts, questions: Q, key: KEY, fetchImpl: gemini.fetchImpl,
    runScript: async () => ok(), log: (...a) => logs.push(a.join(' ')), scriptsDir });
  assert.equal(gemini.calls.length, 0);
  const rec = read().at(-1);
  assert.equal(rec.status, 'budget');
  assert.ok(logs.some(l => /stopped: spend cap/.test(l)));
});

test('the spend line prints after every call', async () => {
  const { opts, scriptsDir } = setup();
  opts.only.add('q1');
  const gemini = fakeGemini([code('print(1)')], { promptTokenCount: 2000, candidatesTokenCount: 1000, thoughtsTokenCount: 0 });
  const logs = [];
  await runAll({ opts, questions: Q, key: KEY, fetchImpl: gemini.fetchImpl,
    runScript: async () => ok(), log: (...a) => logs.push(a.join(' ')), scriptsDir });
  assert.ok(logs.some(l => /^q1 r1 {2}\$0\.011 {2}total \$0\.01 \/ \$10$/.test(l)), logs.join('\n'));
});

test('a question with its own data sentence replaces only the ERA5 sentence', async () => {
  const { systemPrompt, SYSTEM_PROMPT } = await import('./cs1-gemini.mjs');
  assert.equal(systemPrompt({}), SYSTEM_PROMPT);
  const own = systemPrompt({ data: 'with publicly available weather and climate data.' });
  assert.ok(!own.includes('ERA5'));
  assert.ok(own.includes('Answer the scientist\'s question with publicly available weather and climate data.'));
  assert.equal(own.length - SYSTEM_PROMPT.length, 'with publicly available weather and climate data.'.length - 'with ERA5 reanalysis data.'.length);
});

