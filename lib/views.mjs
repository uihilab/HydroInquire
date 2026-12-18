// lib/views.mjs - how an answer may be shown, and the filter between what the
// model asked for and what the page can draw.
//
// The model chooses the view from a menu, in a small call of its own made after
// the plan is final. It used to ride in the planner's draft, and that cost more
// than it looked: the extra prompt text moved the 8B model's SOURCE choice on
// three of eight ordinary questions -- "wettest day in Florida since 2010" went
// from ERA5 through 2026 to AORC, which stops in 2023, at temperature 0. The
// planner's job is to read the question correctly; it is not given a second
// one. What the menu offers depends on what the
// answer IS -- one number, a value per period, a value per cell -- and that is
// a fact of the query, known before anything is read. So code works out the
// kind, and the model's list is only ever filtered against it. A wrong pick
// costs nothing but the default.
//
// Views never change what is read or computed. They travel on the query and
// the response only so the page knows what to draw.

/** What each kind of result can be shown as. */
export const VIEWS = {
  number: ['number'],
  series: ['line', 'bars', 'table'],
  /* A value for each date (or month) of the calendar year: a climatology. Not
     bars, 366 of them is not a chart, and not a fit, a line through the
     calendar is not a change over time. */
  curve: ['line', 'table'],
  grid: ['map', 'ranking', 'summary'],
};

export const DEFAULT_TOP = 10;
const MAX_TOP = 25;

/**
 * What shape of answer a query will produce.
 *
 * The same facts /api/run's response follows from, so this cannot disagree with
 * the page: collapsed to one area, several windows are a value per period, a stage
 * list or form climatology that groups is a curve over the calendar year, and
 * otherwise one value;
 * anything not collapsed keeps its cells.
 */
export function resultKind(query) {
  if (!query) return 'grid';
  /* A per-cell answer keeps its cells whatever else was asked of it. Periods and
     stages are drawn per timestep of ONE series, which only exists once the
     area has been collapsed -- and a draft that asks for both is one the runner
     refuses, so what it asked to be shown is still what a map would be. */
  if (!(query.reduce?.over ?? []).includes('lat')) return 'grid';
  if ((query.windows?.length ?? 0) > 1) return 'series';
  /* Stages that end in a group fold the years onto one calendar: a curve. A
     resample with nothing grouped is reduced over the window, one number. */
  const grouped = query.group || (query.stages ?? []).some((s) => s?.kind === 'group');
  if (grouped) return 'curve';
  return 'number';
}

/** The look the page has always had for a kind: what an unchosen answer gets. */
function defaultViews(kind, { zeroBaseline } = {}) {
  if (kind === 'number') return [{ kind: 'number' }];
  if (kind === 'series') {
    /* Bars where a zero baseline means something, otherwise the position-only
       plot seriesChart has always drawn for it -- now called a line.

       Whether a zero baseline means something is a fact about the unit, and the
       unit is only known once the store has been read. At plan time it is not,
       so the default is left `auto`: resolveViews settles it on the response,
       where zeroBaseline is known, and a chosen `line` is never mistaken for
       it. */
    if (typeof zeroBaseline !== 'boolean') return [{ kind: 'line', auto: true }, { kind: 'table' }];
    /* `plain`: the dot plot as it has always been drawn. A line the model chose
       is joined up; the default is not, or an unchosen answer would no longer
       look as it did. clean() never lets a draft carry it. */
    return [zeroBaseline ? { kind: 'bars' } : { kind: 'line', plain: true }, { kind: 'table' }];
  }
  if (kind === 'curve') return [{ kind: 'line' }, { kind: 'table' }];
  if (kind === 'grid') return [{ kind: 'summary' }, { kind: 'map' }];
  return [];
}

/** One drafted entry, cut down to a view the kind allows, or null. */
function clean(kind, entry) {
  const v = typeof entry === 'string' ? { kind: entry } : entry;
  if (!v || typeof v !== 'object' || typeof v.kind !== 'string') return null;
  if (!(VIEWS[kind] ?? []).includes(v.kind)) return null;
  /* Only the options a view means something for are carried; anything else the
     model attached is dropped rather than passed on to be misread. */
  if (v.kind === 'line') return v.fit === true && kind !== 'curve' ? { kind: 'line', fit: true } : { kind: 'line' };
  if (v.kind === 'ranking') {
    const n = Math.round(Number(v.top));
    return {
      kind: 'ranking',
      order: v.order === 'low' ? 'low' : 'high',
      top: Number.isFinite(n) ? Math.min(MAX_TOP, Math.max(1, n)) : DEFAULT_TOP,
    };
  }
  return { kind: v.kind };
}

/**
 * The model's draft, validated against the menu for this kind.
 *
 * Anything off the menu, from another kind, or repeated is dropped, and the
 * order the model gave is kept. If nothing survives -- no draft, the Scientist
 * form, a list of nonsense -- the default, which renders as the page always
 * has.
 *
 * @param drafted  the model's `views`, or null
 * @returns an ordered list of { kind, ...options }
 */
export function chooseViews(kind, drafted, opts = {}) {
  if (!VIEWS[kind]) return [];
  const seen = new Set(), out = [];
  for (const entry of Array.isArray(drafted) ? drafted : []) {
    const v = clean(kind, entry);
    if (!v || seen.has(v.kind)) continue;
    /* One chart of a series at a time. Asked to list views, the model lists
       them all, and a line and bars of the same numbers is one picture drawn
       twice; the other stays a click away on the switch. */
    if ((v.kind === 'line' && seen.has('bars')) || (v.kind === 'bars' && seen.has('line'))) continue;
    seen.add(v.kind);
    out.push(v);
  }
  return out.length ? out : defaultViews(kind, opts);
}

/**
 * The views a response carries: the query's, with an unchosen default settled
 * now that the unit is known.
 *
 * Re-filtered against the kind every time, because a query posted to /api/run
 * is the page's, and the page is not trusted to have kept it on the menu.
 */
export function resolveViews(query, { zeroBaseline } = {}) {
  const kind = resultKind(query);
  const drafted = Array.isArray(query?.views) ? query.views : null;
  const unchosen = !drafted || drafted.some((v) => v && v.auto === true);
  return chooseViews(kind, unchosen ? null : drafted, { zeroBaseline });
}

/* The menu as the model is shown it, per view. Only the kind's own views are
   ever listed, so a grid answer cannot be offered a line it could not draw. */
const DESCRIBE = {
  number: 'number - the single value, large',
  line: 'line - the values in time order, joined; add "fit": true for a least-squares trend line through them',
  bars: 'bars - one bar per period, for comparing periods',
  table: 'table - the values as rows',
  map: 'map - every cell coloured by its value',
  ranking: 'ranking - the cells with the highest (or "order": "low", lowest) values, listed; "top": how many, 1-25',
  summary: 'summary - lowest, average and highest over the cells',
};

/* A line along the calendar is not "in time order", and has no fit. */
const DESCRIBE_CURVE = {
  line: 'line - the values along the calendar year, joined',
  table: 'table - the values as rows, one per date (or month)',
};

const VIEWS_TIMEOUT_MS = 20000;

/**
 * Ask the model how this answer should be shown.
 *
 * Its own call, on the lookup model, after planning: the question and the menu
 * for this query's kind, nothing else. One value has nothing to choose, so no
 * call is made. Any failure -- the service down, slow, or answering off the
 * menu -- is the default look, never an error: a view is advice.
 */
export async function askViews(question, query, { inferImpl, model } = {}) {
  const kind = resultKind(query);
  const menu = VIEWS[kind] ?? [];
  if (menu.length < 2) return chooseViews(kind, null);
  /* The lab endpoint does not enforce the schema, and asked plainly the 8B
     model answered the climate question itself ("I don't have information
     about where Texas warmed the most"). So the task is stated as a choice
     about a chart, with the exact reply shape, and the question is quoted as
     the thing being shown rather than asked. */
  const example = kind === 'grid'
    ? '{"views":[{"kind":"map"},{"kind":"ranking","order":"high"}]}'
    : kind === 'curve' ? '{"views":[{"kind":"line"},{"kind":"table"}]}'
    : '{"views":[{"kind":"line","fit":true},{"kind":"table"}]}';
  const prompt =
    'You pick chart types. You do not answer questions and you never say you lack data. ' +
    `Reply with one JSON object only, shaped like ${example}\n\n` +
    `The answer is ${kind === 'grid' ? 'a value for every cell of a map'
      : kind === 'curve' ? 'a value for each date (or month) of the calendar year'
      : 'a value for each period of time'}.\n` +
    'It can be shown as:\n' + menu.map((v) => `  ${(kind === 'curve' && DESCRIBE_CURVE[v]) || DESCRIBE[v]}`).join('\n') + '\n\n' +
    'List the views that answer the question best, most important first. ' +
    (kind === 'grid'
      ? '"where ... most" wants the map and the cells ranked.'
      : kind === 'curve'
      ? 'a threshold or climatology for each day of the year wants the line.'
      : '"how did ... change" wants a line with fit; comparing periods wants bars.') + '\n\n' +
    `The question being shown: "${question}"\n\nJSON:`;
  const schema = {
    type: 'object',
    properties: { views: { type: 'array', items: { type: 'object',
      properties: { kind: { type: 'string', enum: menu }, fit: { type: 'boolean' },
        order: { type: 'string', enum: ['high', 'low'] }, top: { type: 'number' } },
      required: ['kind'] } } },
    required: ['views'],
  };
  try {
    const call = inferImpl ?? (await import('./infer.mjs')).infer;
    const fast = model ?? (await import('./infer.mjs')).FAST_MODEL;
    const draft = await call(prompt, { model: fast, schema, timeoutMs: VIEWS_TIMEOUT_MS, think: false });
    return chooseViews(kind, draft?.views);
  } catch {
    return chooseViews(kind, null);
  }
}
