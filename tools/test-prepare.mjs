#!/usr/bin/env node
// tools/test-prepare.mjs - the guided route's one endpoint.
//
// Separate from tools/test-server-form.mjs on purpose. That file points
// HYDROINQUIRE_INFER_URL at a dead port and asserts the form path never reaches
// for a model; this route deliberately does, so its tests cannot live under
// that promise without contradicting it.
//
// The model is still unreachable here, and most of these tests pass anyway.
// That is the point worth pinning: gap analysis is deterministic. preParse and
// the catalog decide what is missing, so the questions a person is asked cost
// no model call and arrive even when the lab service is down.

const live = process.env.HYDROINQUIRE_LIVE === '1';

import '../lib/env.mjs';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { variantsFor } from '../lib/source-templates.mjs';
import { withDataKeys } from '../lib/data-keys.mjs';

process.env.HYDROINQUIRE_NO_WARMUP = '1';
process.env.HYDROINQUIRE_CACHE_DIR = mkdtempSync(join(tmpdir(), 'hydroinquire-prepare-'));
/* The model is pointed at a dead port unless a live run is asked for. That is
   not harness detail -- it is how "gap analysis is deterministic" is asserted
   rather than described. The costed path genuinely needs a model, so it is the
   one test gated behind HYDROINQUIRE_LIVE=1, the same switch the catalog's
   coverage re-probe uses. */
if (!live) process.env.HYDROINQUIRE_INFER_URL = 'http://127.0.0.1:9';
if (process.env.PORT === undefined) process.env.PORT = '0';

const mod = await import('../server.mjs');
if (!mod.server.listening) await new Promise((r) => mod.server.once('listening', r));
const port = mod.server.address().port;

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
const needModel = () => {
  if (!live) { const e = new Error('needs HYDROINQUIRE_LIVE=1'); e.skip = true; throw e; }
};

const post = async (path, body) => (await fetch(`http://127.0.0.1:${port}${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})).json();

console.log('guided route: /api/prepare\n');

console.log('[the page itself]');

await test('the cost card leads with what we fetch against the whole file', async () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const start = html.indexOf('function renderPlan(d) {');
  const body = html.slice(start, html.indexOf('\n}', start) + 2);
  assert(start >= 0 && body.endsWith('\n}'), 'renderPlan was not found');
  /* The page's own measurement words, not a stub: the card names the measurement
     with them. */
  const words = html.match(/^const SUGGESTION_MEASURES = \{[\s\S]*?\};$/m);
  assert(words, 'SUGGESTION_MEASURES was not found');
  const blank = () => '';
  /* fmtNum is the page's own, not a stub: this test checks what a reader sees,
     and a stubbed formatter would pass while the page printed 1038240. */
  const fmtNum = (n) => n.toLocaleString('en-US');
  const render = new Function('esc', 'fmtNum', 'fmtBytes', 'notice',
    'renderProvenance', 'renderSourceOverview', 'renderModelPreferred',
    'renderReview', 'renderGate', 'renderVerdict', 'renderVariants', 'readStrip',
    `${words[0]}\n${body}\nreturn renderPlan;`)(
    String, fmtNum, String, blank, blank, blank, blank, blank, blank, blank, blank, blank);
  const base = { query: { variable: 'x', bbox: [0, 0, 1, 1],
    time: { start: '2020-01-01', end: '2020-01-02' },
    reduce: { op: 'mean', over: ['time', 'lat', 'lon'] } }, notes: [] };
  const era5 = { chunksTouched: 24, bytesCompressed: 66_450_000,
    bytesCompressedIsEstimate: true, bytesDecoded: 99_700_000, readAmplification: 2,
    blockSaving: { blocksFetched: 1, blocksWhole: 8, saved: 1 - 1 / 8, isEstimate: true },
    efficiency: { bytesToFetch: 8_306_250, bytesWhole: 66_450_000,
      saved: 1 - 1 / 8, isEstimate: true } };

  const card = render({ ...base, estimate: era5 });
  const figure = card.slice(card.indexOf('Not downloaded'));
  assert(figure.includes((era5.efficiency.saved * 100).toFixed(1) + '%'),
    'the percent must follow the reported bytes');
  assert(/Not downloaded[\s\S]*?<small>estimate<\/small>/.test(figure),
    'a figure derived from one chunk must say estimate');
  /* The Download figure must be what we will actually fetch, not the
     whole-chunk estimate: that is the whole point of showing the saving. */
  assert(card.includes(String(era5.efficiency.bytesToFetch)),
    'Download must show the bytes the reader will ask for');
  assert(!card.includes(String(era5.bytesCompressed) + '\n'),
    'Download must not still show the pre-block figure');
  /* The sentence names both mechanisms, because for ERA5 ranges save nothing
     and blocks save everything. */
  assert(/Only the parts of the file your question needs are downloaded:/.test(card), 'the comparison must be named');
  assert(/1 of every[\s\S]*?8 blocks/.test(card),
    'the block fraction belongs in the sentence, not its own figure');

  /* An exact figure says so, and a source with no block path omits the block
     clause rather than claiming 0 of 0. */
  const grib = { ...era5, blockSaving: null,
    efficiency: { bytesToFetch: 1_370_000, bytesWhole: 146_240_000, saved: 0.9906,
      isEstimate: false } };
  const g = render({ ...base, estimate: grib });
  assert(/Not downloaded[\s\S]*?<small>exact<\/small>/.test(
    g.slice(g.indexOf('Not downloaded'))), 'an index-declared figure is exact');
  assert(!/blocks inside each piece/.test(g),
    'a source with no block path must not mention blocks');

  /* A real zero must still show, and an absent figure must drop the cell. */
  const zero = render({ ...base, estimate: { ...grib,
    efficiency: { bytesToFetch: 100, bytesWhole: 100, saved: 0, isEstimate: false } } });
  assert(zero.includes('0.0%'), 'a real zero saving must still appear');
  const absent = render({ ...base, estimate: { ...grib, efficiency: null } });
  assert(!absent.includes('Not downloaded'),
    'no figure must omit the cell entirely');
  assert(absent.includes(String(grib.bytesCompressed)),
    'and Download must fall back to the chunk estimate');

  /* A read amplification in the millions is unreadable without separators, and
     it sits directly under the saving sentence where it invites comparison. */
  const big = render({ ...base, estimate: { ...era5, readAmplification: 1038240 } });
  assert(/1,038,240×\)/.test(big),
    'a large amplification must be grouped, not printed raw');
});

await test('monthly bars show the variation, whatever the unit happens to be', async () => {
  /* Kelvin is an absolute scale, so zero is absolute zero and basing the axis
     there buries a real 18 K seasonal swing in the top 6% of the chart. Paris
     2010-2020 rendered as twelve bars of visually identical height. The first
     version of this test used Celsius, where zero-basing happens to look fine,
     which is exactly why it passed while the page was wrong. */
  /* Since 2026-11-01 the months are an SVG bar chart (monthBars), so the
     figure is taken out with the helpers it draws with, and a bar's height is
     read as a share of the plot rather than from a CSS percentage. */
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const fn = (head) => {
    const start = html.indexOf(head);
    assert(start >= 0, `${head} was not found`);
    return html.slice(start, html.indexOf('\n}', start) + 2);
  };
  const reset = html.slice(html.indexOf('const zoomReset ='), html.indexOf(';\n', html.indexOf('const zoomReset =')) + 2);
  const body = [fn('function niceTicks('), fn('function chartLayer('), reset,
    fn('function monthBarsBase('), fn('function monthBars('), fn('function renderFollowupFigure(r) {')].join('\n');
  const render = new Function('esc', 'fmtNum', `${body}\nreturn renderFollowupFigure;`)(
    String, (x) => Number(x).toLocaleString());

  const heights = (units, vals) => {
    const months = vals.map((v, i) => ({ month: i + 1, value: v, count: 300 }));
    const out = render({ answer: { numbers: { months, units } } });
    const vb = out.match(/viewBox="0 0 (\d+) (\d+)"/);
    const axis = out.match(/<line class="ax" x1="(\d+)" x2="\1" y1="([\d.]+)" y2="([\d.]+)"/);
    assert(vb && axis, 'the month chart has no viewBox or left axis');
    const plotH = Number(axis[3]) - Number(axis[2]);
    return [...out.matchAll(/<rect class="bar"[^>]*?height="([\d.]+)"/g)]
      .map((m) => (Number(m[1]) / plotH) * 100);
  };

  /* The real Paris figures, in the unit the store publishes. */
  const K = heights('K', [279.3, 280.3, 284.1, 288.3, 291.1, 294.8,
    297.5, 296.9, 293.4, 288.6, 283.4, 280.6]);
  assert(K.length === 12, `expected twelve bars, got ${K.length}`);
  const spread = Math.max(...K) - Math.min(...K);
  assert(spread > 50,
    `the coldest and warmest month must differ by more than half the chart; `
    + `got ${spread.toFixed(1)}% between ${Math.min(...K).toFixed(1)} and ${Math.max(...K).toFixed(1)}`);

  /* The same months in Celsius are the same shape. A chart whose proportions
     depend on which unit the store happens to use is not reading the data. */
  const C = heights('C', [6.2, 7.1, 11.0, 15.1, 17.9, 21.6,
    24.4, 23.7, 20.3, 15.5, 10.2, 7.4]);
  const diffs = K.map((h, i) => Math.abs(h - C[i]));
  assert(Math.max(...diffs) < 2,
    `K and C must draw the same shape; worst bar differs by ${Math.max(...diffs).toFixed(1)}%`);

  /* A cropped axis must say so, or the bar lengths read as proportions. */
  const out = render({ answer: { numbers: {
    months: [279.3, 297.5].map((v, i) => ({ month: i + 1, value: v, count: 300 })),
    units: 'K' } } });
  assert(/bars start at/i.test(out),
    'a chart that does not start at zero must say where it does start');
});

await test('the read strip draws the read against the whole file, to scale', async () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const start = html.indexOf('function readStrip(eff) {');
  const body = html.slice(start, html.indexOf('\n}', start) + 2);
  assert(start >= 0, 'readStrip was not found');
  const strip = new Function('fmtBytes', `${body}\nreturn readStrip;`)((n) => `${n} B`);
  const eighth = strip({ bytesToFetch: 100, bytesWhole: 800, saved: 0.875 });
  assert(eighth.includes('width:12.50%'), 'one eighth read is one eighth of the strip');
  assert(eighth.includes('Left untouched</b> 700 B of 800 B'), 'the untouched bytes are the rest');
  assert(eighth.includes('87.5% left untouched'), 'the label carries the exact share');
  /* A read too small to see still shows, and a whole-file read fills it. */
  assert(strip({ bytesToFetch: 1, bytesWhole: 1e9, saved: 1 }).includes('width:0.40%'),
    'a tiny read keeps a visible sliver');
  assert(strip({ bytesToFetch: 5, bytesWhole: 5, saved: 0 }).includes('width:100.00%'),
    'reading everything fills the strip');
});

await test('the person chooses the reviewer, and extra hard offers no quick plan', async () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert(/id="goQuick"[^>]*>Quick check</.test(html), 'Quick check button');
  assert(/id="sciPrepareQuick"[^>]*>Quick check</.test(html), 'Quick check button');
  /* Only that button asks for the lighter reviewer: Enter, an example or a
     deferred measurement must not quietly downgrade the review. */
  assert(/const review = e\.submitter\?\.id === 'goQuick' \? 'quick' : 'thorough';/.test(html),
    'the typed route reads the review from the button that was pressed');
  assert(/fetch\('\/api\/plan'[\s\S]{0,400}source: source \|\| undefined, review,/.test(html),
    'the typed route sends it');
  assert(/variant: rung, review: reviewChoice/.test(html), 'the guided route sends it');
  const mode = html.slice(html.indexOf('function applyMode()'));
  assert(/effort\(\) === 'extra-hard'[\s\S]{0,120}\$\('goQuick'\)\.classList\.toggle\('hidden', strongOnly\)/
    .test(mode.slice(0, mode.indexOf('\n}'))), 'extra hard hides the quick plan');
});

await test('a second click while a guided plan runs starts nothing', async () => {
  /* Three identical drafts reached the lab for one question (2026-10-30):
     Prepare data, then Prepare quickly twice while it looked stuck. Each
     started a whole plan, and the abandoned ones clogged the lab's queue. */
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const start = html.indexOf('async function prepareOnce(');
  assert(start >= 0, 'prepareOnce() not found');
  const body = html.slice(start, html.indexOf('\n}', start) + 2);
  const decl = html.match(/let preparing = false;/);
  assert(decl, 'the in-flight flag');
  const buttons = { sciPrepare: { disabled: false, textContent: 'Get answer' },
    sciPrepareQuick: { disabled: false, textContent: 'Quick check' } };
  let calls = 0, release, seen = [];
  const prepare = () => { calls++; seen.push([buttons.sciPrepare.disabled,
    buttons.sciPrepareQuick.disabled, buttons.sciPrepareQuick.textContent]);
    return new Promise((r) => { release = r; }); };
  const state = { reviewChoice: 'thorough' };
  const once = new Function('$', 'prepare', 'state',
    `let preparing = false; let reviewChoice = state.reviewChoice;\n${body}\n` +
    `return { prepareOnce, choice: () => reviewChoice };`)((id) => buttons[id], prepare, state);
  const first = once.prepareOnce(undefined, 'quick');
  await once.prepareOnce(undefined, 'quick');
  await once.prepareOnce(undefined, 'thorough');
  assert(calls === 1, `${calls} plans started`);
  assert(String(seen[0]) === 'true,true,Preparing…', `during: ${seen[0]}`);
  assert(once.choice() === 'quick', 'the ignored click must not change the reviewer');
  release(); await first;
  assert(!buttons.sciPrepare.disabled && !buttons.sciPrepareQuick.disabled, 'buttons restored');
  assert(buttons.sciPrepareQuick.textContent === 'Quick check', 'label restored');
  await Promise.all([once.prepareOnce(), Promise.resolve().then(() => release())]);
  assert(calls === 2, 'a click after it finished plans again');
  /* Every guided entry point goes through it. */
  for (const id of ['sciPrepare', 'sciPrepareQuick', 'sciPrepare2'])
    assert(new RegExp(`\\$\\('${id}'\\)\\.addEventListener\\('click', \\(\\) => \\{[^}]*prepareOnce\\(`).test(html),
      `${id} must go through prepareOnce`);
});

await test('the typed route also starts one plan at a time', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const start = html.indexOf("$('ask').addEventListener('submit'");
  const handler = html.slice(start, html.indexOf('\n});', start));
  /* The guard comes before anything is cleared or sent. */
  const guard = handler.indexOf('if (typedPlanning) return;');
  assert(guard > 0 && guard < handler.indexOf("fetch('/api/plan'"), 'guard before the request');
  assert(guard < handler.indexOf('conversationId = null'), 'guard before the page is reset');
  assert((handler.match(/typedPlanning = false;/g) ?? []).length === 2, 'released on both exits');
  assert((handler.match(/for \(const id of \['go', 'goQuick'\]\) \$\(id\)\.disabled = (true|false);/g) ?? []).length === 3,
    'both buttons disabled, and re-enabled on both exits');
});

await test('no element id appears twice in index.html', async () => {
  /* This caught a real bug rather than guarding a hypothetical one. The guided
     question box was added as id="sciQ", which the hand-built form already
     used for its percentile input. getElementById returns the FIRST match, so
     every read of the question actually read the percentile box: prepare sent
     "95", was told it named no years, and then collectGaps wrote
     "95 from 1991 to 2020" into a type="number" input -- which browsers reject,
     leaving it empty, so the next Prepare said "Type a question first".
     One collision, two symptoms, neither of them mentioning an id. */
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const seen = new Map();
  for (const m of html.matchAll(/\sid="([^"]+)"/g)) {
    /* Skip ids built at runtime -- `gap${i}` renders as gap0, gap1, ... and is
       unique per gap. Only literal ids can collide in the served document. */
    if (m[1].includes('${')) continue;
    seen.set(m[1], (seen.get(m[1]) ?? 0) + 1);
  }
  const dupes = [...seen].filter(([, n]) => n > 1).map(([id, n]) => `${id} x${n}`);
  assert(dupes.length === 0, `duplicate ids: ${dupes.join(', ')}`);
});

await test('the plan-panel step list has unique controls and a parseable page script', async () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  for (const id of ['planSteps', 'stepsEdit', 'stepsOut', 'stepsStart']) {
    const matches = [...html.matchAll(new RegExp(`id="${id}"`, 'g'))];
    assert(matches.length > 0, `${id} selection must be non-empty`);
    assert(matches.length === 1, `${id} must appear exactly once`);
  }
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)?.[1] ?? '';
  assert(script.length > 0, 'page module selection must be non-empty');
  const parsed = spawnSync(process.execPath, ['--check', '--input-type=module'],
    { input: script, encoding: 'utf8' });
  assert(parsed.status === 0, parsed.stderr || 'page module did not parse');
});

await test('card button descriptions wrap within their tiles', async () => {
  /* The route sentence spilled into the next card in a real browser. Source
     tiles inherit the same button nowrap, so a longer family note would do it
     there too. Both cards need their own wrapping rule. */
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert(/\.route\s*\{[^}]*white-space:\s*normal/.test(html),
    'a route description must wrap before it reaches the next card');
  assert(/\.src\s*\{[^}]*white-space:\s*normal/.test(html),
    'a longer source note must wrap before it reaches the next tile');
});

await test('a source you know is offered in the grid, not only underneath it', async () => {
  /* The link box has always existed, as a row below the six family tiles, and
     nobody found it: people look for their data where the data lives. It is a
     tile now, in the grid, so "whatever source you know" reads as one of the
     choices rather than as a footnote. */
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert(/CUSTOM_SOURCE\s*=/.test(html), 'the custom tile needs a named id, not a bare string');
  const fn = html.slice(html.search(/async function loadSources\s*\(/));
  const body = fn.slice(0, fn.indexOf('\n}'));
  assert(/CUSTOM_SOURCE/.test(body), 'loadSources must render the custom tile beside the families');
});

await test('a supplied link is sent to the server, not dropped', async () => {
  /* The link box shows in both routes. It used to show in guided and be
     discarded there, because /api/prepare took only `families` and filtered
     SOURCE_FAMILIES by id -- an input whose value is thrown away is worse than
     no input. The fix is that prepare now takes `source`, so the box means
     what it appears to mean in either route. */
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const fn = html.slice(html.search(/async function prepare\s*\(/));
  const body = fn.slice(0, fn.indexOf('\n  if (d.state'));
  assert(/source:\s*sci\.source/.test(body),
    'prepare must send the supplied link as `source`');
});

await test('a link and a catalog family are never both in play', async () => {
  /* One query goes to one archive. Leaving both selected would ask discovery
     to choose between things whose coverage cannot be compared -- a supplied
     link declares none. */
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const pick = html.slice(html.search(/function pickSource\s*\(/));
  assert(/sci\.picked = \[\]/.test(pick.slice(0, pick.indexOf('\n}'))),
    'choosing the custom tile must clear family picks');
  const toggle = html.slice(html.search(/function toggleFamily\s*\(/));
  assert(/sci\.source = null/.test(toggle.slice(0, toggle.indexOf('\n}'))),
    'choosing a family must clear a supplied link');
});

await test('a non-string variant is ignored, not reported as a bad rung', async () => {
  /* Passing `prepare` straight to addEventListener handed it the click Event,
     which reached here as "[object Object]" and came back as
     '"[object Object]" cannot answer this question' -- a data-shaped message
     for a wiring mistake. */
  const d = await post('/api/prepare', {
    question: 'daily maximum temperature in Paris 2017-2020, 95th percentile by date',
    families: ['era5'], variant: { isTheClickEvent: true },
  });
  assert(!/object Object/.test(JSON.stringify(d)),
    `a caller mistake must not surface as a rung name: ${JSON.stringify(d).slice(0, 200)}`);
});

await test('prepare is never wired straight to addEventListener', async () => {
  /* The call site is what actually caused it; the guard inside prepare is the
     backstop. Both are worth keeping. */
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert(!/addEventListener\('click',\s*prepare\)/.test(html),
    'a bare handler passes the Event as the rung id');
});

await test('a rung already in effect does not look like a live button', async () => {
  /* Reported from a real run. "ERA5 6th hour" in the question already selects
     the rung, so the card renders its button `disabled` -- but `.ghost` had no
     disabled rule, unlike `.primary` and `.src`, so it kept its border, its
     hover and its pointer cursor. It read as a live control that did nothing:
     "when I click on read every 6th hour, it still show that and not update".
     The click was never the problem; the button was lying about being one. */
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert(/\.ghost:disabled\s*\{[^}]*cursor:\s*not-allowed/.test(html),
    'a disabled .ghost must say so with the cursor, as .primary and .src do');
  assert(/\.ghost:hover:not\(:disabled\)/.test(html),
    'a disabled .ghost must not light up under the pointer');
});

await test('the rung in effect is labelled as taken, not as an offer', async () => {
  /* Same run. The button read "Read every 6th hour -- about 6x less" while
     that was already what was being read, which invites exactly the click that
     cannot change anything. */
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const fn = html.slice(html.search(/function renderVariants\s*\(/));
  const body = fn.slice(0, fn.indexOf('\n}'));
  assert(/Already reading/.test(body),
    'the taken rung must name itself as already in effect');
});

await test('the cost card says the rung is already priced in', async () => {
  /* The misreading this whole card exists to prevent. Paris 1991-2020 on the
     six-hourly store costs 121 GB; the hourly store costs 728 GB. Somebody who
     asked for six-hourly, got 121 GB and expected the rung to divide it read
     the discounted figure as the undiscounted one and concluded the rung had
     been ignored. The notice has to say which of the two numbers it is. */
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const fn = html.slice(html.search(/function renderVariants\s*\(/));
  const body = fn.slice(0, fn.indexOf('\n}'));
  assert(/cheaperBy/.test(body),
    'the taken notice must carry how much less this rung reads');
  assert(/cost below|figures? below|already/.test(body),
    'the taken notice must say the cost shown is the rung’s, not the hourly one');
});

await test('asking again clears the previous answer first', async () => {
  /* Reported from a real run: narrowing the window from 2015-2020 to 2017-2020
     still showed 52,608 chunks, which is exactly six years. The new prepare had
     returned before reaching showPlan, so the old cost card stayed on screen
     and the change looked like it had no effect. */
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  /* Matched loosely on purpose: this broke once because the test pinned
     `prepare()` and the function grew a parameter. The behaviour is what
     matters, not the signature. */
  const fn = html.slice(html.search(/async function prepare\s*\(/));
  const body = fn.slice(0, fn.indexOf('\n}'));
  assert(/planPanel'\)\.classList\.add\('hidden'\)/.test(body),
    'prepare must hide the previous plan before fetching a new one');
  assert(/current = null/.test(body), 'and drop the plan it was holding');
});

await test('showing a plan makes the plan panel visible', async () => {
  /* The cost card and the Run button were rendered into a section still
     carrying `hidden`: the typed-question handler unhid it, and every other
     caller -- the Scientist form's "What will this cost?", and the guided
     route's Prepare -- did not. The work was all there and there was nothing
     on screen to click. Unhiding belongs to the renderer, not to each caller. */
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const fn = html.slice(html.indexOf('function showPlan(d) {'));
  const body = fn.slice(0, fn.indexOf('\nfunction '));
  assert(/planPanel'\)\.classList\.remove\('hidden'\)/.test(body),
    'showPlan must reveal the panel it renders into');
});

await test('the guided question box is a textarea, not a number input', async () => {
  /* The specific shape of the bug: a number input silently discards any value
     that is not a number, so text written into one vanishes without an error. */
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert(/<textarea id="sciAsk"/.test(html), 'sciAsk must be the textarea');
});

await test('a rung button names the kind of cheaper it is', async () => {
  /* "6x less" and "36x less" are different savings: one gives up readings,
     the other gives up cells. A bare multiplier hides the question's change. */
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const start = html.search(/function renderVariants\s*\(/);
  assert(start !== -1, 'the served page must define renderVariants');
  const fn = html.slice(start);
  const end = fn.indexOf('\n}');
  assert(end !== -1, 'the served page must contain the complete renderVariants body');
  const body = fn.slice(0, end + 2);
  assert(/v\.kind === 'space'/.test(body),
    'renderVariants must branch on the rung kind');
  assert(/resolutionDeg/.test(body),
    'a space rung must say how big its cell is, in km');
  const render = new Function('esc', `${body}\nreturn renderVariants;`)(String);
  const card = render({ variants: [
    { id: '6h', title: 'every 6th hour', canAnswer: true,
      kind: 'time', cheaperBy: 6, resolutionDeg: 0.25 },
    { id: '1p5deg', title: '1.50 degree grid', canAnswer: true,
      kind: 'space', cheaperBy: 36, resolutionDeg: 1.5 },
  ] });
  assert(card.includes('Read 1.50 degree grid &mdash; about 36&times; less, cells 167 km across'),
    'the space offer must show its measured saving and cell size');
  assert(/Read every 6th hour &mdash; about 6&times; less\s*<\/button>/.test(card),
    'the time offer must retain its measured saving without a cell size');
  assert(card.includes('Too expensive? Read the same archive less often, or on a coarser grid:'),
    'the prompt must name both trades');
});

console.log('[refusals, before anything is spent]');

await test('no question is refused, with an example of a good one', async () => {
  const d = await post('/api/prepare', { question: '  ', families: ['era5'] });
  assert(!d.ok, 'must refuse');
  assert(d.state === 'refused', d.state);
  assert(d.suggestion && /place/i.test(d.suggestion), `suggestion: ${d.suggestion}`);
});

await test('no family is refused, and says why the route needs one', async () => {
  const d = await post('/api/prepare', {
    question: 'daily maximum temperature in Paris 1991-2020', families: [],
  });
  assert(!d.ok, 'must refuse');
  assert(d.state === 'refused', d.state);
  assert(/famil/i.test(d.reason), `the reason must say what is missing: ${d.reason}`);
});

console.log('\n[gaps are deterministic: no model was reachable for any of these]');

await test('a question with no years comes back as a gap, not a guess', async () => {
  const d = await post('/api/prepare', {
    question: 'daily maximum temperature in Paris', families: ['era5'],
  });
  assert(d.ok, `expected ok, got ${JSON.stringify(d)}`);
  assert(d.state === 'gaps', `expected gaps, got ${d.state}`);
  const w = d.gaps.find((g) => g.slot === 'window');
  assert(w, `expected a window gap: ${JSON.stringify(d.gaps.map((g) => g.slot))}`);
  assert(/1940/.test(w.hint), `the hint must name ERA5's start: ${w.hint}`);
  assert(w.input === 'year-range', w.input);
});

await test('every gap carries a why and a hint, whatever the slot', async () => {
  const d = await post('/api/prepare', { question: 'temperature', families: ['era5'] });
  assert(d.state === 'gaps', d.state);
  for (const g of d.gaps) {
    assert(g.why && g.why.length, `why missing on ${g.slot}`);
    assert(g.hint && g.hint.length, `hint missing on ${g.slot}`);
    assert(['choice', 'year-range', 'text'].includes(g.input), `input ${g.input} on ${g.slot}`);
  }
});

await test('an outage says so, and does not blame the question', async () => {
  /* Reported from a real run: a perfectly well-formed question came back with
     "Rewrite the question naming the place, the years and the measurement"
     because the lab service was down. The advice for an outage is to wait,
     not to rewrite -- and conflating them teaches people to distrust a
     question box that was working correctly. */
  const d = await post('/api/prepare', {
    question: 'Using ERA5 hourly 2-m temperature data, the daily maximum ' +
      'temperature for Paris from 1991-2020, 95th percentile by date',
    families: ['era5'],
  });
  assert(!d.ok && d.state === 'refused', `got ${d.state}`);
  assert(d.unavailable === true, 'an outage must be flagged as one');
  assert(!/rewrite/i.test(d.suggestion), `must not blame the question: ${d.suggestion}`);
  assert(/not a problem with your question/i.test(d.suggestion), d.suggestion);
  assert(d.question, 'the question must be kept so it can be retried unchanged');
});

await test('an identifier is never punctuated into a sentence', async () => {
  /* Reported from a real run: the refusal ended "The job was <uuid>." and the
     lookup answered `invalid character: found '.' at 37`, so the evidence that
     would have shown the model was fine could not be checked. Identifiers are
     data, not prose. */
  const html = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert(!/The job was \$\{[^}]+\}\./.test(html),
    'a job id must not be embedded in a sentence that ends with a full stop');
  assert(/jobId: p\.jobId/.test(html), 'it should travel as its own field');
});

await test('an unreachable model is a refusal, not invented gaps', async () => {
  /* With the model down there is no draft, so every detector would fire off an
     empty one and blame everything at once -- a live run of "wind speed over
     Iowa" reported that the PLACE could not be worked out, which is wrong and
     reads as a bug. A failed plan says what actually failed instead. */
  const d = await post('/api/prepare', {
    question: 'wind speed over Iowa in June 2022', families: ['aorc'],
  });
  assert(!d.ok, `expected a refusal, got ${d.state}`);
  assert(d.state === 'refused', d.state);
  assert(!/place/i.test(d.reason ?? ''), `must not blame the place: ${d.reason}`);
  assert(d.suggestion && d.suggestion.length, 'a refusal must offer a next step');
});

console.log('\n[prepare opens no store]');

await test('prepare answers fast, because it is arithmetic', async () => {
  /* The contract from lib/explain.mjs:3. A prepare that started reading would
     show up here as seconds, not milliseconds. */
  const t0 = Date.now();
  await post('/api/prepare', { question: 'temperature in Paris', families: ['era5'] });
  const ms = Date.now() - t0;
  assert(ms < 5000, `prepare took ${ms}ms -- something is reading`);
});

await test('a Paris daily maximum has the complete rung ladder without a model', async () => {
  /* The card route needs a model, so guard its rung list directly even when
     the route test below skips. */
  const q = {
    variable: 'TMP', bbox: [2.2, 48.8, 2.5, 49.0],
    time: { start: '1991-01-01', end: '2020-12-31' },
    resample: { every: 'day', op: 'max' },
    reduce: { op: 'percentile', q: 95, over: ['time', 'lat', 'lon'] },
  };
  const variants = withDataKeys(null, () => variantsFor('era5', q));
  const byId = Object.fromEntries(variants.map((v) => [v.id, v]));
  const ids = ['6h', '12h', '24h', '0p7deg', '1p5deg', 'cds-point'];
  assert(variants.length === ids.length && ids.every((id) => byId[id]),
    `expected ${ids.join(', ')}, got ${variants.map((v) => v.id).join(', ')}`);
  for (const id of ['6h', '12h', '0p7deg', '1p5deg'])
    assert(byId[id].canAnswer === true, `${id} must be offered for a daily maximum`);
  assert(byId['24h'].canAnswer === false,
    'one reading a day must be refused for a daily maximum');
  assert(/fixed hour/i.test(byId['24h'].why ?? ''),
    `24h must name the fixed-hour reason: ${byId['24h'].why}`);
  assert(byId['cds-point'].canAnswer === false,
    'the CDS point rung must be shown unavailable without a key');
  assert(/needs a CDS key/i.test(byId['cds-point'].why ?? ''),
    `CDS point must explain its missing key: ${byId['cds-point'].why}`);
});

console.log('\n[the costed state, which is the one thing here that needs a model]');

await test('a Paris daily maximum is offered all five rungs on the card', async () => {
  const d = await post('/api/prepare', {
    question: 'daily maximum temperature in Paris 1991-2020, 95th percentile by date',
    families: ['era5'],
  });
  if (d.state !== 'costed') { const e = new Error('needs a model'); e.skip = true; throw e; }
  const byId = Object.fromEntries((d.variants ?? []).map((v) => [v.id, v]));
  for (const id of ['6h', '12h', '24h', '0p7deg', '1p5deg'])
    assert(byId[id], `no ${id} rung on the card; got ${Object.keys(byId).join(', ')}`);
  assert(byId['24h'].canAnswer === false,
    'one reading a day must be shown refused for a daily maximum');
  assert(byId['12h'].canAnswer === true, '12h must be offered');
});

await test('taking a space rung replaces the note about cell size', async () => {
  const d = await post('/api/prepare', {
    question: 'daily maximum temperature in Paris 1991-2020, 95th percentile by date',
    families: ['era5'], variant: '1p5deg',
  });
  if (d.state !== 'costed') { const e = new Error('needs a model'); e.skip = true; throw e; }
  const notes = (d.notes ?? []).join(' ');
  assert(!/0\.25 degrees/.test(notes),
    `the 0.25 degree note survived a 1.50 degree read: ${notes}`);
  assert(/167 km/.test(notes), `no restated cell size in: ${notes}`);
});

await test('a complete question reaches a cost card with a description', async () => {
  needModel();
  const d = await post('/api/prepare', {
    question: 'Using ERA5 2-m temperature, the daily maximum temperature for ' +
      'Paris from 1991-2020, 95th percentile by date',
    families: ['era5'],
  });
  assert(d.ok, `expected ok: ${JSON.stringify(d).slice(0, 300)}`);
  assert(d.state === 'costed', `expected costed, got ${d.state}`);
  assert(typeof d.describe === 'string' && d.describe.length,
    `a cost card must describe what it will compute: ${d.describe}`);
});

console.log('\n[narration is a courtesy, so it fails soft]');

await test('the narration is given the unit and forbidden to invent one', async () => {
  /* It described 282.54 Kelvin as "282.54 degrees Celsius" -- a 273 degree
     error in prose, printed beside a chart that was correct. The reader knows
     the unit; nothing downstream can recover it from the values. */
  const html = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  const route = html.slice(html.indexOf("'/api/narrate'"));
  const body = route.slice(0, route.indexOf('\n    if (url.pathname'));
  assert(/units: \$\{units/.test(body), 'the unit must be stated in the prompt');
  assert(/never any \` \+\n\s*\`other|never any other/.test(body.replace(/\s+/g, ' ')) ||
    /Name that unit exactly/.test(body), 'it must be told to use that unit only');
  assert(/rather than guessing one/.test(body),
    'with no unit known it must give bare numbers, not a guess');
});

await test('runClimatology carries the units out', async () => {
  const runner = readFileSync(new URL('../lib/runner.mjs', import.meta.url), 'utf8');
  assert(/units = units \?\? r\.units/.test(runner), 'the reader-s unit must be captured');
  assert(/\n    units,\n/.test(runner), 'and returned');
});

await test('a complete read is not described as incomplete', async () => {
  /* runClimatology's `gaps` are the spans it had to READ, computed before
     reading -- on a first run, one span covering everything. Narration treated
     that as missing data, so a run that read all 1,461 days of 2017-2020
     announced "the read had one gap and was incomplete overall". */
  const html = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  const route = html.slice(html.indexOf("'/api/narrate'"));
  const body = route.slice(0, route.indexOf('\n    if (url.pathname'));
  assert(!/gaps\?\.length/.test(body),
    'read spans must not be used as evidence of missing data');
  assert(/do not call it incomplete/.test(body),
    'a complete read must be told to say so');
  assert(/wantDays/.test(body), 'completeness is measured against the window');
});

await test('nothing to describe is a soft no, not an error', async () => {
  const d = await post('/api/narrate', { question: 'x', query: {}, climatology: { values: [] } });
  assert(d.ok === false, 'must decline');
  assert(typeof d.reason === 'string', 'and say why');
});

await test('a climatology of pure holes is declined, not narrated', async () => {
  /* Every value NaN means the read found nothing. Describing it as a range
     from NaN to NaN would be worse than silence. */
  const d = await post('/api/narrate', {
    question: 'x', query: { variable: 'TMP', time: { start: '2020-01-01', end: '2020-12-31' } },
    climatology: { values: [null, null], keys: [101, 102], counts: [0, 0] },
  });
  assert(d.ok === false, `must decline: ${JSON.stringify(d)}`);
});

await test('an unreachable model loses the sentence, not the answer', async () => {
  /* The model URL points at a dead port in this file, so this is the real
     failure path: it must come back as ok:false and never throw. */
  const d = await post('/api/narrate', {
    question: 'daily maximum temperature in Paris',
    query: { variable: 'TMP', time: { start: '1991-01-01', end: '2020-12-31' } },
    climatology: { values: [4.1, 31.7], keys: [101, 807], counts: [30, 30] },
  });
  assert(d.ok === false, `expected a soft failure, got ${JSON.stringify(d).slice(0, 200)}`);
  assert(typeof d.reason === 'string' && d.reason.length, 'it must say what went wrong');
});

await test('the pilot route refuses an extreme without reading anything', async () => {
  /* The refusal is arithmetic -- it depends on the op, not on the data -- so it
     must come back without a byte being read. If this test ever gets slow,
     something started reading first and asked afterwards. */
  const t0 = Date.now();
  const d = await post('/api/pilot', {
    query: {
      source: 'era5', variable: 'TMP', bbox: [2.2, 48.8, 2.5, 49.0],
      time: { start: '1991-01-01', end: '2020-12-31' },
      resample: { every: 'day', op: 'max' },
      reduce: { op: 'percentile', q: 95, over: ['time', 'lat', 'lon'] },
    },
  });
  assert(d.state === 'refused', `expected refused, got ${d.state}`);
  assert(/tail|understate|estimator/.test(d.why ?? ''), `weak reason: ${d.why}`);
  assert(Date.now() - t0 < 4000, 'a refusal on the op must not read data first');
});

await test('the pilot route wants a costed query, not a bare question', async () => {
  const d = await post('/api/pilot', { query: { variable: 'TMP' } });
  assert(/costed query/.test(d.error ?? ''), `expected a 400-shaped error, got ${JSON.stringify(d)}`);
});

await test('the trade table shows each row, its price, and what measuring cost', async () => {
  /* Rendered and asserted as HTML rather than grepped as source, so a
     regression shows up as different output instead of a regex that happens to
     still match.

     This used to exercise renderPilot and the pilot's own tolerance table.
     That renderer is gone: the fidelity-trades work merged the tolerance rows
     and the geometry rows into one table, because showing them in separate
     panels is what made the pilot look like the only answer to "can this be
     cheaper". The assertions below are the same ones, carried over to the
     renderer that replaced it -- a row shows what it costs, a refused row
     shows its reason where its price would be, and the card says what the
     measurement itself cost. */
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const start = html.search(/function renderFidelity\s*\(/);
  assert(start !== -1, 'the served page must define renderFidelity');
  const fn = html.slice(start);
  const end = fn.indexOf('\n}');
  assert(end !== -1, 'renderFidelity must be complete');
  const body = fn.slice(0, end + 2);
  const render = new Function('esc', 'fmtBytes', 'fmtNum', 'notice', 'window',
    `${body}\nreturn renderFidelity;`)(
    String, (n) => (n / 1e9).toFixed(2) + ' GB', (n) => String(n),
    (k, t, b) => `<p>${t} ${b}</p>`, {});

  const card = render({
    ok: true, probeBytes: 5.5e8,
    verdict: { chunkHours: 144, why: null, exact: { bytesCompressed: 7.6e8 } },
    rows: [
      { axis: 'time-stride', step: 336, label: 'every 14th day', kind: 'subset',
        bytes: 3.4e8, savedFraction: 0.557, note: '', why: 'the wet-season tail',
        measured: true, disagreed: false,
        error: { low: 18, high: 54, exact: 31, samplesPerPhase: 10 },
        probe: { windows: 1, steps: 1728, bytes: 7.5e7 } },
      { axis: 'time-stride', step: 168, label: 'every 7th day', kind: 'subset',
        bytes: 6.7e8, savedFraction: 0.131, note: '', why: 'not judged',
        measured: false, disagreed: false, error: null, probe: null,
        unmeasuredWhy: 'measuring this would cost more than it saves' },
    ],
  });
  assert(/every 14th day/.test(card) && /every 7th day/.test(card),
    'every row must name its trade');
  assert(/0\.34 GB/.test(card), 'a row must show what it would cost to read');
  assert(/0\.55 GB/.test(card), 'the card must say what the measurement itself cost');
  assert(/18 to 54/.test(card), 'a measured row must show the spread it was measured at');
  assert(/unmeasured/.test(card),
    'an unmeasured row must say so where its error would be');
  assert(/more than it saves/.test(card),
    'and must carry the reason it could not be measured');

  /* A refusal shows the reason rather than an empty table. */
  const no = render({ ok: false, why: 'this question covers several windows' });
  assert(/several windows/.test(no), 'a refusal must state its reason');
  assert(!/<table/.test(no), 'and must not render a table under it');

  /* A disagreement is shown as one, not resolved silently: the model said this
     trade would not answer the question and the measurement found otherwise.
     Neither side wins it quietly. */
  const split = render({
    ok: true, probeBytes: 3.1e7,
    verdict: { chunkHours: 144, why: null, exact: { bytesCompressed: 7.6e8 } },
    rows: [{ axis: 'time-stride', step: 336, label: 'every 14th day',
      kind: 'subset', bytes: 3.4e8, savedFraction: 0.557, note: '',
      why: 'temperature is smooth', measured: true, disagreed: true,
      error: { low: 25, high: 25, exact: 25, samplesPerPhase: 10 },
      probe: { windows: 1, steps: 1728, bytes: 3.1e7 } }],
  });
  assert(/temperature is smooth/.test(split), "the model's reason must be shown");
  assert(/does not bear this out|disagree/.test(split),
    'the contradiction must be stated');
});

await test('a pilot row carries a price, measured from what the pilot paid', async () => {
  /* offerFor is pure and returns no bytes; the route attaches them from the
     per-day cost the pilot actually just paid. Without that every row rendered
     an em dash where its price should be, which is the one column the table
     exists for. */
  const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  const i = server.indexOf("url.pathname === '/api/pilot'");
  assert(i !== -1, 'the pilot route must exist');
  const route = server.slice(i, i + 6000);
  assert(/bytesCompressed\s*\/\s*pilot\.daysFetched/.test(route),
    'the price must come from measured bytes per day, not a modelled store');
  /* Fetched, not held. A day already in the series store cost nothing, so
     dividing by days held under-prices every row on a warm cache -- measured
     over Tampa, a partly-cached pilot reported 561 MB for 50 days where the
     cold one reported 2,065 MB for 45. */
  assert(!/bytesCompressed\s*\/\s*pilot\.daysRead/.test(route),
    'dividing by days held would under-price every row on a warm cache');
  assert(/Number\.isFinite\(r\.days\)/.test(route),
    'an infinite day count must not be priced');
});

await test('a trade row is chosen by radio, one at a time, with a run button', async () => {
  /* One choice, so radios and not checkboxes. And a table nobody can act on is
     a calculator, not a feature -- the first version showed the bounds and
     offered no way to take one.

     Carried over from the pilot's table to the merged one. The rule changed in
     one way worth stating: an UNMEASURED row still gets a radio. Refusing to
     let somebody run a clearly labelled approximation is the dead end this
     feature exists to remove; what is never done is presenting an unmeasured
     error as though it were small. */
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const start = html.search(/function renderFidelity\s*\(/);
  const fn = html.slice(start);
  const body = fn.slice(0, fn.indexOf('\n}') + 2);
  const render = new Function('esc', 'fmtBytes', 'fmtNum', 'notice', 'window',
    `${body}\nreturn renderFidelity;`)(
    String, (n) => (n / 1e9).toFixed(2) + ' GB', (n) => String(n),
    /* Passes the body through: a stub returning '' would swallow the very text
       the last assertion in this test checks for. */
    (k, t, b) => `<p>${t} ${b}</p>`, {});

  const row = (over) => ({ axis: 'time-stride', step: 336, label: 'every 14th day',
    kind: 'subset', bytes: 9.6e8, savedFraction: 0.5, note: '', why: 'x',
    measured: false, disagreed: false, error: null, probe: null,
    unmeasuredWhy: 'over budget', ...over });

  const card = render({
    ok: true, probeBytes: 2.06e9,
    verdict: { chunkHours: 144, why: null, exact: { bytesCompressed: 2e9 } },
    rows: [row({ label: 'every 14th day' }), row({ label: 'every 28th day', step: 672 })],
  });
  const radios = card.match(/type="radio"/g) ?? [];
  assert(radios.length === 2, `expected one radio per row, got ${radios.length}`);
  assert((card.match(/name="tradePick"/g) ?? []).length === 2,
    'all radios must share a name, or more than one can be chosen');
  assert((card.match(/checked/g) ?? []).length === 1,
    'exactly one row must start selected');
  assert(/id="tradeRun"/.test(card), 'there must be a button to act on the choice');

  /* No rows at all means nothing to run. A button that cannot do anything is
     worse than no button. */
  const none = render({ ok: true, probeBytes: 0, rows: [],
    verdict: { chunkHours: 144, why: 'this reads one chunk', exact: {} } });
  assert(!/id="tradeRun"/.test(none), 'no row must mean no run button');
  assert(/one chunk/.test(none), 'and the verdict must still be stated');
});

await test('the figure grid fits however many figures it is given', async () => {
  /* The plan card shows three and the sampled answer shows three, but .cost
     was a hard four columns, so both left an empty grey cell on the right. */
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert(/\.cost\s*\{[^}]*repeat\(auto-fit/.test(html),
    'the figure grid must fit its contents rather than pad to a fixed count');
});

await test('the model is never allowed to hold up the pilot', async () => {
  /* infer's default timeout is 0, which that module documents as "no
     deadline". Calling characterOf without one meant Promise.all waited on a
     model that could poll forever: the pilot finished in a minute and the
     route hung behind the judgement for five. The character is optional and
     fails soft by design, so it must never gate the answer. */
  const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  const i = server.indexOf("url.pathname === '/api/pilot'");
  const route = server.slice(i, i + 4000);
  const call = /characterOf\([^)]*\)/s.exec(route);
  assert(call, 'the pilot route must ask for a character');
  assert(/timeoutMs/.test(route.slice(i >= 0 ? 0 : 0).slice(route.indexOf('characterOf'), route.indexOf('characterOf') + 300)),
    'the character call must carry a deadline');
});

console.log('\n[the deferred-measurement bar]');

/* The shipped function, run rather than grepped: a string match would pass on
   code that throws. Its free names go in as parameters -- and that list is
   hand-maintained, so it has broken three times as the page grew (renderVerdict,
   renderVariants, and now measurementSet). Adding a name here is the cost of
   the function reading one more thing.

   `set` is the whole set of measurements, `prepared` the QUESTIONS already
   planned (the cache is keyed by question, not by variable), and `here` the
   variable on screen. Passing an empty set falls through to the old
   `deferredAsks` list, which is what a cached plan still carries. `reading` is
   whether a read is in flight, which the bar renders rather than being told
   about afterwards. */
/** The guided route's whole prepare(), from its signature to its closing brace. */
function preparedSource() {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const start = html.indexOf('async function prepare(');
  assert(start >= 0, 'prepare() not found in the page');
  return html.slice(start, html.indexOf('\n}', start) + 2);
}

function renderDeferred(list, { set = [], prepared = [], here = null,
                                reading = false } = {}) {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const src = html.match(/function deferredBar\(\) \{[\s\S]*?\n\}/);
  assert(src, 'deferredBar not found in the page');
  const esc = (x) => String(x).replace(/[&<>"]/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return new Function('esc', 'deferredAsks', 'measurementSet', 'preparedPlans',
    'current', 'reading', `${src[0]}\nreturn deferredBar();`)(
    esc, list, set, new Map(prepared.map((q) => [q, { query: {} }])),
    here ? { query: { variable: here } } : null, reading);
}

await test('both routes forget by the same rule', async () => {
  /* The rule lived only in the typed submit handler, so preparing a new
     question through the guided route kept the previous question's prepared
     plans -- which is how Florida's temperature ended up beside New Orleans's
     precipitation. One named function, called by both, so the two cannot
     drift. */
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const src = html.match(/function forgetUnless\(question\) \{[\s\S]*?\n\}/);
  assert(src, 'forgetUnless not found in the page');

  /* It must keep a sibling measurement and drop anything else.

     Run for real, with the free names as a mutable object so the assignments
     inside are observable. `chosenRungs` is a Map now -- one rung per
     measurement -- so what is checked is that it is emptied, not nulled. */
  const run = (question, set) => {
    const state = { measurementSet: set.slice(),
      chosenRungs: new Map([['q about temperature', '6h']]),
      deferredAsks: [1], preparedPlans: new Map([['x', 1]]) };
    const body = src[0]
      .replace(/\bmeasurementSet\b/g, 's.measurementSet')
      .replace(/\bpreparedPlans\b/g, 's.preparedPlans')
      .replace(/\bchosenRungs\b/g, 's.chosenRungs')
      .replace(/\bdeferredAsks\b/g, 's.deferredAsks');
    new Function('s', `${body}\nforgetUnless(${JSON.stringify(question)});`)(state);
    return { kept: state.measurementSet.length, cached: state.preparedPlans.size,
      rungs: state.chosenRungs.size };
  };

  const set = [{ question: 'q about temperature' }, { question: 'q about precipitation' }];
  const sibling = run('q about precipitation', set);
  assert(sibling.kept === 2 && sibling.cached === 1 && sibling.rungs === 1,
    `a measurement OF this question keeps the set, the cache and the rungs: ${JSON.stringify(sibling)}`);

  const stranger = run('a different question entirely', set);
  assert(stranger.kept === 0 && stranger.cached === 0 && stranger.rungs === 0,
    `a new question drops all three: ${JSON.stringify(stranger)}`);

  /* And the guided route must call it, not just the typed box. The WHOLE
     function, not its first n characters: a fixed window broke the moment a
     comment was added above the call it was looking for. */
  assert(/forgetUnless\(/.test(preparedSource()),
    'the guided route must forget by the same rule, or it keeps the last question');
});

await test('a second question cannot show the first one\'s measurement', async () => {
  /* Reported 2026-10-05: asked about Florida after New Orleans, and got
     "temperature in Florida but precipitation in New Orleans". The cache was
     keyed by VARIABLE, so Florida's APCP lookup found New Orleans's APCP plan.
     Keyed by the measurement's question -- unique per place and window -- the
     collision cannot happen, whether or not the reset fires. */
  const florida = [
    { variable: 'TMP', phrase: 'temperature', question: 'p96 of temperature over Florida' },
    { variable: 'APCP', phrase: 'precipitation', question: 'p96 of precipitation over Florida' },
  ];
  /* New Orleans was asked first and both of its measurements were prepared. */
  const stale = ['p96 of temperature over New Orleans',
    'p96 of precipitation over New Orleans'];
  const bar = renderDeferred([], { set: florida, here: 'TMP', prepared: stale });
  assert(/Now precipitation/.test(bar),
    `Florida's precipitation has not been prepared, so it must be offered fresh: ${bar}`);
  assert(!/ready/.test(bar),
    `and must NOT claim another question's plan is ready for it: ${bar}`);
  assert(!/New Orleans/.test(bar), `nor name the other question at all: ${bar}`);
});

await test('the whole set gives a way BACK, not just forward', async () => {
  /* Reported 2026-10-05: "I can only able to change from 1st -> 2nd". The bar
     rendered `deferred` -- the measurements this plan does NOT cover -- so on
     the second measurement that list was empty and the bar disappeared. The
     set is fixed for the question; only which one you are looking at changes. */
  const set = [
    { variable: 'TMP', phrase: 'temperature', question: 'q about temperature' },
    { variable: 'APCP', phrase: 'precipitation', question: 'q about precipitation' },
  ];
  const onSecond = renderDeferred([], { set, here: 'APCP',
    prepared: ['q about temperature', 'q about precipitation'] });
  assert(/Showing precipitation/.test(onSecond),
    `the one on screen is marked, not offered: ${onSecond}`);
  assert(/Back to temperature/.test(onSecond),
    `and the first must still be reachable: ${onSecond}`);
});

await test('a measurement already prepared says it comes back without waiting', async () => {
  /* Its query, cost and sources are in hand, so switching is a re-render --
     no model call, no discovery. The button has to say which it is, or the
     only way to find out is to click and wait. */
  const set = [
    { variable: 'TMP', phrase: 'temperature', question: 'q1' },
    { variable: 'APCP', phrase: 'precipitation', question: 'q2' },
  ];
  const cold = renderDeferred([], { set, here: 'TMP', prepared: ['q1'] });
  assert(/Now precipitation/.test(cold) && !/ready/.test(cold),
    `an unprepared measurement is offered plainly: ${cold}`);
  const warm = renderDeferred([], { set, here: 'TMP', prepared: ['q1', 'q2'] });
  assert(/Back to precipitation/.test(warm) && /ready/.test(warm),
    `a prepared one says so: ${warm}`);
  assert(/without waiting/.test(warm),
    `and the notice says why that matters: ${warm}`);
});

await test('nothing deferred renders nothing at all', async () => {
  assert(renderDeferred([]) === '', `got ${JSON.stringify(renderDeferred([]))}`);
});

await test('one deferred measurement is one button carrying the whole question', async () => {
  const q = 'Give me the 96th percentile of precipitation over Florida from 2018 through 2023';
  const out = renderDeferred([{ variable: 'APCP', phrase: 'precipitation', question: q }]);
  assert(out.includes('class="ghost deferpick"'), out);
  /* The whole sentence, not the variable name: the button re-asks the same
     question with one word changed, which is what keeps the window and the
     place. See lib/measurements.mjs. */
  assert(out.includes(`data-q="${q}"`), `the question must ride on the button: ${out}`);
  assert(out.includes('Now precipitation'), out);
  assert((out.match(/deferpick/g) ?? []).length === 1, 'exactly one button');
});

await test('two deferred measurements are two buttons, and the wording agrees', async () => {
  const out = renderDeferred([
    { variable: 'RH', phrase: 'humidity', question: 'mean humidity over Texas in 2021' },
    { variable: 'UGRD', phrase: 'wind', question: 'mean wind over Texas in 2021' },
  ]);
  assert((out.match(/deferpick/g) ?? []).length === 2, 'two buttons');
  assert(/several measurements/.test(out), `singular wording for a plural list: ${out}`);
  assert(!/two measurements<\/b>/.test(out), 'must not say "two" when there are three in total');
});

await test('a question with HTML in it cannot break out of the attribute', async () => {
  /* The question is the person's own text and it lands in an attribute. */
  const out = renderDeferred([{ variable: 'TMP', phrase: 'temp',
    question: 'mean temp over "Texas" <script>alert(1)</script>' }]);
  assert(!out.includes('<script>'), `unescaped: ${out}`);
  assert(out.includes('&quot;Texas&quot;'), `quotes must be escaped: ${out}`);
});

await test('a typed plan can be read at a coarser rung', async () => {
  /* The rung machinery lived only in /api/prepare, so a typed question -- and
     therefore every measurement reached through a deferred button -- could not
     be read at a coarser cadence at all. Reported 2026-10-04: a three-variable
     question, the second measurement too expensive, and choosing "every 6th
     hour" re-planned the FIRST measurement. */
  needModel();
  const Q = 'mean temperature in Paris from 2015 to 2019';
  const plain = await post('/api/plan', { question: Q });
  /* The planner is model-driven and does not always succeed on a given run, so
     a planning failure skips rather than fails -- what is under test here is
     the rung, not the planner. */
  if (!plain.ok) { const e = new Error(`planner: ${plain.error}`); e.skip = true; throw e; }
  assert(Array.isArray(plain.variants),
    `a typed plan must offer its ladder: ${JSON.stringify(Object.keys(plain))}`);
  const rung = plain.variants.find((v) => v.canAnswer && v.cadenceHours === 6);
  if (!rung) { console.log('(this source offers no 6-hourly rung; skipped)'); return; }

  const coarse = await post('/api/plan', { question: Q, variant: rung.id });
  assert(coarse.ok, `the rung must be honoured: ${coarse.error}`);
  assert(coarse.variant?.id === rung.id,
    `and reported back: ${JSON.stringify(coarse.variant)}`);
  assert(coarse.estimate.bytesCompressed < plain.estimate.bytesCompressed,
    `a coarser rung must read less: ${coarse.estimate.bytesCompressed} against ${plain.estimate.bytesCompressed}`);
});

await test('a rung that cannot answer is refused, not silently ignored', async () => {
  /* Silently dropping it would answer at the fine cadence while the card said
     otherwise -- the one moment a rung has to be honest. */
  needModel();
  const d = await post('/api/plan',
    { question: 'mean temperature in Paris from 2015 to 2019',
      variant: 'no-such-rung' });
  assert(d.ok === false, `an unknown rung must be refused: ${JSON.stringify(d).slice(0, 160)}`);
  const why = d.error ?? d.reason ?? '';
  /* A planning failure reaches here as ok:false too, and says something else.
     Only the rung refusal is under test. */
  if (!/cannot answer/i.test(why)) {
    const e = new Error(`planner refused first: ${why.slice(0, 80)}`);
    e.skip = true; throw e;
  }
  assert(/cannot answer/i.test(why), `and say so: ${why}`);
});

console.log('\n[a rung belongs to the measurement]');

/* The page's own `recost`, run against a stubbed server.
 *
 * What is being pinned is which key the chosen rung lands under: the
 * measurement on screen, not the question's whole set. Everything the function
 * reaches for that is not the rung is stubbed, so a change to the card's markup
 * cannot fail this. */
function runRecost({ variant, question, ok = true }) {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const src = html.match(/async function recost\(variant, btn\) \{[\s\S]*?\n\}/);
  assert(src, 'recost not found in the page');
  const chosenRungs = new Map();
  const slot = { innerHTML: '', insertAdjacentHTML() {} };
  const fn = new Function('chosenRungs', 'currentQuestion', 'current', 'fetch',
    '$', 'effort', 'showPlan', 'notice', 'esc',
    /* The page carries one conversation id across requests; recost reads and
       updates it, so the sandbox has to declare it. */
    `let conversationId = null;\n${src[0]}\nreturn recost;`)(
    chosenRungs, question, { query: { variable: 'TMP' } },
    async () => ({ json: async () => ({ ok, error: 'nope' }) }),
    () => slot, () => 'normal', () => {}, () => '', String);
  return fn(variant, null).then(() => chosenRungs);
}

/* The typed submit handler, run against a stubbed server, to read back the
   `variant` it actually posts. This is the line the old single-slot rung was
   wrong on, so it is tested by running it rather than by grepping for it. */
function submittedVariant({ question, rungs }) {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const m = html.match(/^\$\('ask'\)\.addEventListener\('submit'[\s\S]*?\n\}\);$/m);
  assert(m, "the ask form's submit handler was not found");
  let posted = null;
  const el = (value) => ({ value, textContent: '', innerHTML: '', disabled: false,
    classList: { add() {}, remove() {} } });
  const boxes = { q: el(question), sourceOverride: el('') };
  const $ = (id) => (boxes[id] ??= el(''));
  const fetchStub = async (url, init) => {
    posted = JSON.parse(init.body);
    return { json: async () => ({ ok: true }) };
  };
  /* `let` for the names the handler assigns to, so the assignments land
     somewhere instead of throwing. */
  const prelude = 'let planRoute, currentQuestion, deferredAsks, conversationId = null, deferredSubmission = false, typedPlanning = false; let selectedDatasetId = null;' +
    ' const clearThread = () => {}, archiveAnswer = () => {};' +
    /* Settings: the handler waits for the model check and opens Settings when no
       model is set up. Here a model is always set up. */
    ' const modelAvailabilityReady = Promise.resolve(), hasConfiguredModel = () => true,' +
    ' openModelDialog = () => {};';
  const run = new Function('$', 'fetch', 'chosenRungs', 'forgetUnless',
    'typedEffort', 'showPlan', 'notice', 'esc', 'addEventListener',
    `${prelude}\nconst handler = (() => { let h = null;
       const target = { addEventListener: (_, fn) => { h = fn; },
         requestSubmit: () => {} };
       const $$ = (id) => id === 'ask' ? target : $(id);
       ${m[0].replace(/^\$\('ask'\)/, '($$$$)(\'ask\')')}
       return h; })();
     return handler;`)(
    $, fetchStub, new Map(Object.entries(rungs)), () => {}, () => 'normal',
    () => {}, () => '', String, () => {});
  return run({ preventDefault() {} }).then(() => posted);
}

await test('a rung chosen for one measurement is recorded against that measurement', async () => {
  const rungs = await runRecost({ variant: '6h', question: 'q about temperature' });
  assert(rungs.get('q about temperature') === '6h',
    `the rung must be keyed by the measurement on screen: ${JSON.stringify([...rungs])}`);
  assert(rungs.size === 1, `and only that one: ${JSON.stringify([...rungs])}`);
});

await test('a rung the server refuses is forgotten, not left on the measurement', async () => {
  /* Otherwise the next re-ask of this measurement posts a rung that has
     already been refused once, and the refusal reads as the question being
     unanswerable. */
  const rungs = await runRecost({ variant: '24h', question: 'q about temperature', ok: false });
  assert(rungs.size === 0, `a refused rung must not stick: ${JSON.stringify([...rungs])}`);
});

await test('a sibling measurement does not inherit the rung', async () => {
  /* The defect this fixes. A rung's fitness is decided per measurement --
     variantsFor reads the op and the window off the query -- so "total
     precipitation and daily max temperature" with every-24th-hour taken on the
     precipitation made /api/plan refuse the temperature outright: one reading a
     day cannot give a daily maximum. The second measurement read as
     unanswerable while being perfectly answerable at the hourly store. */
  const rungs = { 'q about precipitation': '24h' };

  const sibling = await submittedVariant({ question: 'q about temperature', rungs });
  assert(sibling, 'the handler must post to /api/plan');
  assert(sibling.variant === undefined,
    `a sibling measurement starts at the finest store: ${JSON.stringify(sibling)}`);

  const itsOwn = await submittedVariant({ question: 'q about precipitation', rungs });
  assert(itsOwn.variant === '24h',
    `and the measurement it was chosen for arrives on it: ${JSON.stringify(itsOwn)}`);
});

await test('the guided route reads the same rung map as the typed box', async () => {
  /* One route reading it and the other not is how the two drift apart --
     the shape of 2ba98e0, where only the typed box forgot. */
  assert(/chosenRungs\.get\(question\)/.test(preparedSource()),
    'prepare() must look the rung up for the question it is preparing');
});

console.log('\n[the measurement switch is locked while a read runs]');

await test('the bar renders its buttons disabled while a read is in flight', async () => {
  /* Switching mid-read re-renders #planBody, which is where the progress card
     lives -- so the only thing saying how far the read had got was destroyed,
     and the answer then landed under a cost card for a different variable. */
  const set = [
    { variable: 'TMP', phrase: 'temperature', question: 'q1' },
    { variable: 'APCP', phrase: 'precipitation', question: 'q2' },
  ];
  const free = renderDeferred([], { set, here: 'TMP', prepared: ['q1'] });
  assert(/deferpick"\s*\n?\s*data-var="APCP" data-q="q2"\s*>/.test(free)
    || !/data-q="q2"[^>]*disabled/.test(free),
    `with no read running the switch is live: ${free}`);

  const locked = renderDeferred([], { set, here: 'TMP', prepared: ['q1'], reading: true });
  assert(/data-q="q2"[\s\S]{0,120}?disabled/.test(locked),
    `while reading it must render disabled: ${locked}`);
  assert(/read to finish/.test(locked),
    `and say why, rather than looking broken: ${locked}`);
});

await test('every read releases the lock, however it ends', async () => {
  /* A lock that survives the read is worse than no lock: the switch never
     comes back and the only way out is a reload. So run() is a wrapper whose
     whole job is the `finally`, and both reads go through it. */
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const src = html.match(/async function run\(useQuery, confirmed, opts\) \{[\s\S]*?\n\}/);
  assert(src, 'run() not found in the page');

  const calls = [];
  const make = (behaviour) => new Function('setReading', 'runRead',
    'runClimatology', 'current', `${src[0]}\nreturn run;`)(
    (on) => calls.push(on),
    behaviour, behaviour, { query: {} });

  const answered = make(async () => 'answered');
  assert(await answered({ time: {} }) === 'answered', 'the answer must come back through');
  assert(JSON.stringify(calls) === '[true,false]',
    `locked then released: ${JSON.stringify(calls)}`);

  calls.length = 0;
  const climatology = make(async () => 'curve');
  await climatology({ time: {}, resample: { every: 'day' } });
  assert(JSON.stringify(calls) === '[true,false]',
    `a climatology is a read too: ${JSON.stringify(calls)}`);

  calls.length = 0;
  const thrown = make(async () => { throw new Error('the store went away'); });
  await thrown({ time: {} }).then(
    () => assert(false, 'the throw must not be swallowed'),
    () => {});
  assert(JSON.stringify(calls) === '[true,false]',
    `released even when the read throws: ${JSON.stringify(calls)}`);
});

await test('the sampled read takes the lock too', async () => {
  /* It does not go through run(), which is the only reason it says so
     itself. */
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const src = html.match(/async function runTrade\(btn\) \{[\s\S]*?\n\}/);
  assert(src, 'runTrade not found in the page');
  const sampled = src[0].slice(src[0].indexOf("'day-sample'"));
  assert(/setReading\(true\)/.test(sampled) && /finally \{\s*setReading\(false\)/.test(sampled),
    'the /api/sampled branch must lock and release around its read');
});

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed ? 1 : 0);
