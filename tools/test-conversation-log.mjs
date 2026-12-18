#!/usr/bin/env node
// tools/test-conversation-log.mjs - one durable, sanitized conversation file.

import { mkdtempSync, appendFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newConversationId, isConversationId, appendEvent,
  readConversation } from '../lib/conversation-log.mjs';

const root = mkdtempSync(join(tmpdir(), 'hydroinquire-conversation-'));
process.env.HYDROINQUIRE_CACHE_DIR = root;
let passed = 0, failed = 0;
function assert(ok, message) { if (!ok) throw new Error(message || 'assertion failed'); }
async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try { await fn(); passed++; console.log('OK'); }
  catch (e) { failed++; console.log('FAIL'); console.error('    ->', e.message); }
}

console.log('conversation log tests\n');
await test('ids are fresh and well formed', () => {
  const a = newConversationId(), b = newConversationId();
  assert(a !== b && isConversationId(a) && isConversationId(b));
});
await test('a path-like id is refused', () => {
  assert(!isConversationId('../../x'));
  let threw = false;
  try { appendEvent('../../x', {}); } catch { threw = true; }
  assert(threw && !existsSync(join(root, 'x.jsonl')));
});
await test('events append in order with a timestamp and link a run to a proposal', () => {
  const id = newConversationId();
  for (const event of [{ type: 'question' }, { type: 'plan' }, { type: 'followup' },
    { type: 'proposal', proposalId: 'p1' }, { type: 'cost', proposalId: 'p1' },
    { type: 'run', proposalId: 'p1' }, { type: 'answer' }]) appendEvent(id, event);
  const events = readConversation(id);
  assert(events.length === 7 && events.every((e) => e.t));
  assert(events.map((e) => e.type).join(',') ===
    'question,plan,followup,proposal,cost,run,answer');
  assert(events[3].proposalId === events[5].proposalId);
});
await test('secrets never reach the file', () => {
  const id = newConversationId();
  appendEvent(id, { type: 'cost', query: { dataKey: 'secret-value', bbox: [1],
    candidates: [{ url: 'https://example.org/data?token=hidden-token' }] },
    headers: { apiKey: 'another-secret' } });
  const raw = readFileSync(join(root, 'conversations', `${id}.jsonl`), 'utf8');
  assert(!raw.includes('secret-value') && !raw.includes('hidden-token') &&
    !raw.includes('headers') && raw.includes('bbox'));
});
await test('a torn last line does not lose the rest', () => {
  const id = newConversationId();
  appendEvent(id, { type: 'question' }); appendEvent(id, { type: 'answer' });
  appendFileSync(join(root, 'conversations', `${id}.jsonl`), '{"type":');
  assert(readConversation(id).length === 2);
});
rmSync(root, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
