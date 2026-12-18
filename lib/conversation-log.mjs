// lib/conversation-log.mjs - an append-only record of what a conversation did.
//
// This is evidence for a figure, never a cache. Runs and proposals share an
// id, but the reader never consults this file to answer a question.

import './env.mjs';
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = () => join(process.env.HYDROINQUIRE_CACHE_DIR || 'cache', 'conversations');
const path = (id) => join(dir(), `${id}.jsonl`);
const secretFields = new Set(['key', 'dataKey', 'modelKey', 'apiKey', 'headers', 'reuse']);

export function newConversationId() { return randomBytes(8).toString('hex'); }
export function isConversationId(id) {
  return typeof id === 'string' && /^[a-z0-9]{12,32}$/.test(id);
}

/* Strip sensitive fields recursively. The event may contain a nested query or
   an estimate copied from another route, so a top-level filter is not enough. */
function safe(value) {
  if (typeof value === 'string')
    return value.replace(/(https?:\/\/[^\s?#"'<>]*)\?[^\s"'<>]*/gi, '$1?<redacted>');
  if (Array.isArray(value)) return value.map(safe);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value)
      .filter(([name]) => !secretFields.has(name))
      .map(([name, item]) => [name, safe(item)]));
  return value;
}

export function appendEvent(id, event) {
  if (!isConversationId(id)) throw new Error('invalid conversation id');
  mkdirSync(dir(), { recursive: true });
  appendFileSync(path(id), `${JSON.stringify({ ...safe(event), t: new Date().toISOString() })}\n`);
}

/** For tests and offline figure tooling only. A torn last line is ignored. */
export function readConversation(id) {
  if (!isConversationId(id)) throw new Error('invalid conversation id');
  let raw;
  try { raw = readFileSync(path(id), 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const events = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try { events.push(JSON.parse(line)); } catch { /* A crashed append has no event. */ }
  }
  return events;
}
