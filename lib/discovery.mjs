// lib/discovery.mjs
//
// Try the candidate sources in order; keep the first that can answer.
//
// The loop is deterministic and spends no model call. That is what makes a
// hallucinated URL unremarkable: it is simply the first candidate that fails to
// probe, and the next one is tried. No separate validation layer, and no way
// for a wrong guess to end the question.
//
// Each candidate costs at most one safety check, one probe and one coverage
// check -- all cheap by construction, because a probe reads an index rather
// than data.

import './env.mjs';
import { checkUrl, assertSafeUrl } from './sources/safety.mjs';
import { ADAPTERS } from './sources/index.mjs';
import { reuseFetch } from './reuse.mjs';
import { getUpload } from './uploads.mjs';

export const PROBE_BUDGET = Number(process.env.HYDROINQUIRE_PROBE_BUDGET) || 5;
export const DISCOVERY_TIMEOUT_MS =
  Number(process.env.HYDROINQUIRE_DISCOVERY_TIMEOUT_MS) || 15000;

export class DiscoveryError extends Error {
  constructor(message, tried) {
    super(message);
    this.name = 'DiscoveryError';
    this.tried = tried;
  }
}

/**
 * @param candidates ordered source URLs
 * @param query      the query they must be able to answer
 * @returns { source, probe, adapter, tried }
 * @throws DiscoveryError naming every candidate and why it was rejected
 */
export async function discover(candidates, query, opts = {}) {
  const {
    adapters = ADAPTERS,
    budget = PROBE_BUDGET,
    deadline = Date.now() + DISCOVERY_TIMEOUT_MS,
    resolve,
  } = opts;

  const tried = [];
  let probes = 0;

  for (const candidate of candidates) {
    /* A candidate may be a bare URL or a {url, variable} pair: sources do not
       agree on what a variable is called, so each carries its own name and the
       query handed to the adapter is adjusted to match. */
    const source = typeof candidate === 'string' ? candidate : candidate.url;
    /* The whole series travels with the candidate: cycle files and yearly
       Zarr stores both need every URL to answer a spanning window. */
    const urls = typeof candidate === 'string'
      ? [candidate]
      : (candidate.urls ?? [candidate.url]);
    const q = {
      ...query, urls,
      ...(candidate && candidate.grid ? { grid: candidate.grid } : {}),
      ...(candidate && candidate.variable ? { variable: candidate.variable } : {}),
      /* Both component names, for a variable that is computed rather than
         stored. Travels with the candidate for the same reason `variable`
         does: the adapter has a query and a probe, and no family to resolve
         store spellings from. */
      ...(candidate && candidate.derived ? { derived: candidate.derived } : {}),
      /* Which family answered. The budget gate needs it to know whether the
         store is tiled -- an untiled one decodes a global field per timestep,
         and the caller cannot tell that from a URL. */
      ...(candidate && candidate.family ? { family: candidate.family } : {}),
    };
    if (probes >= budget) {
      tried.push({ source, reason: `not tried: probe budget of ${budget} spent` });
      continue;
    }
    if (Date.now() > deadline) {
      tried.push({ source, reason: 'not tried: discovery deadline passed' });
      continue;
    }

    /* Safety first, and before anything leaves the process: an unsafe candidate
       must cost zero requests, not one that failed. */
    const uploaded = typeof source === 'string' && typeof candidate === 'object'
      && query.extraFamilies?.some((f) => {
        if (!f.upload || f.id !== candidate.family || f.url !== source) return false;
        const entry = getUpload(f.upload);
        return entry?.family?.url === source && entry.family.id === f.id;
      });
    if (typeof source === 'string' && !uploaded) {
      try {
        if (resolve) await assertSafeUrl(source, { resolve });
        else {
          const c = checkUrl(source);
          if (!c.ok) throw new Error(c.reason);
        }
      } catch (e) {
        tried.push({ source, reason: e.message.replace(/^refused [^:]+: /, '') });
        continue;
      }
    }

    const adapter = adapters.find((a) => a.match(source));
    if (!adapter) {
      tried.push({ source, reason: 'no adapter recognises this source' });
      continue;
    }

    probes++;
    let probe;
    try {
      const fetchImpl = query.reuse
        ? reuseFetch(query.reuse, opts.fetchImpl ?? globalThis.fetch) : opts.fetchImpl;
      probe = await adapter.probe(source, { ...opts, fetchImpl,
        threadedReuse: !!query.reuse && !opts.fetchImpl && !q.fetchImpl });
      if (query.reuse) probe.reuseFetch = fetchImpl;
    } catch (e) {
      tried.push({ source, reason: e.message });
      continue;
    }

    const cover = await adapter.covers(probe, q);
    if (!cover.ok) {
      tried.push({ source, reason: cover.why });
      continue;
    }

    tried.push({ source, reason: 'used' });
    /* `query` comes back because it may differ from the caller's: the reader
       must be given the variable name this source actually uses. */
    return { source, probe, adapter, tried, query: q };
  }

  throw new DiscoveryError(
    'no source could answer this question. Tried:\n' +
    tried.map((t) => `  - ${t.source}: ${t.reason}`).join('\n'),
    tried);
}
