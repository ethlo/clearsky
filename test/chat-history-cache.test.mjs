// Switching chats: a conversation already read comes from memory until its log on disk changes,
// and two opens at once read it once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copilotHistory, historyStamp, forgetHistories, cachedHistories, keepHistory } from '../lib/app/chat-sessions.mjs';

process.env.CLEARSKY_CHAT_CACHE = mkdtempSync(join(tmpdir(), 'clearsky-chats-'));

test('a chat is read once until its stamp changes', async () => {
  forgetHistories();
  let reads = 0;
  const load = async () => { reads++; return [{ role: 'me', text: `hi ${reads}` }]; };
  const a = await copilotHistory(null, 'chat-aaaa', '/w', { stamp: 's1', load });
  assert.equal(a.read, true);
  const b = await copilotHistory(null, 'chat-aaaa', '/w', { stamp: 's1', load });
  assert.equal(b.read, false);
  assert.equal(b.messages[0].text, 'hi 1');
  assert.equal(reads, 1);
  const c = await copilotHistory(null, 'chat-aaaa', '/w', { stamp: 's2', load });
  assert.equal(c.read, true);
  assert.equal(c.messages[0].text, 'hi 2');
  // Another folder finds the same conversation (on disk); no stamp is never kept.
  assert.equal((await copilotHistory(null, 'chat-aaaa', '/other', { stamp: 's2', load })).read, false);
  await copilotHistory(null, 'chat-aaaa', '/w', { stamp: null, load });
  await copilotHistory(null, 'chat-aaaa', '/w', { stamp: null, load });
  assert.equal(reads, 4);
});

test('two opens at once start the agent once', async () => {
  forgetHistories();
  let reads = 0;
  const load = () => new Promise((r) => setTimeout(() => r([{ role: 'cp', segs: [{ type: 'text', text: String(++reads) }] }]), 20));
  const [x, y] = await Promise.all([1, 2].map(() => copilotHistory(null, 'chat-bbbb', '', { stamp: 's', load })));
  assert.equal(reads, 1);
  assert.deepEqual(x.messages, y.messages);
});

test('a failed read is not kept', async () => {
  forgetHistories();
  await assert.rejects(copilotHistory(null, 'chat-cccc', '', { stamp: 's', load: async () => { throw new Error('no'); } }));
  const ok = await copilotHistory(null, 'chat-cccc', '', { stamp: 's', load: async () => [] });
  assert.equal(ok.read, true);
});

test('the stamp follows the agent’s log', () => {
  const home = mkdtempSync(join(tmpdir(), 'cs-hist-'));
  const cpHome = join(home, '.copilot');
  mkdirSync(join(cpHome, 'session-state', 'cp-11111111'), { recursive: true });
  const log = join(cpHome, 'session-state', 'cp-11111111', 'events.jsonl');
  writeFileSync(log, '{}\n');
  const s1 = historyStamp('cp-11111111', 'copilot', { home, cpHome });
  assert.ok(s1);
  appendFileSync(log, '{}\n');
  utimesSync(log, new Date(), new Date(Date.now() + 5000));
  assert.notEqual(historyStamp('cp-11111111', 'copilot', { home, cpHome }), s1);
  assert.equal(historyStamp('cp-missing', 'copilot', { home, cpHome }), null);
  // Claude Code: projects/<folder>/<id>.jsonl, whichever folder it is in.
  const prev = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  mkdirSync(join(home, '.claude', 'projects', '-home-me-dev-x'), { recursive: true });
  writeFileSync(join(home, '.claude', 'projects', '-home-me-dev-x', 'cl-22222222.jsonl'), '{}\n');
  assert.ok(historyStamp('cl-22222222', 'claude', { home, cpHome }));
  if (prev != null) process.env.CLAUDE_CONFIG_DIR = prev;
});

test('a chat counts as cached only while its kept copy is current', async () => {
  forgetHistories();
  // No log and not listed: no stamp, so nothing is kept and nothing is hot.
  await copilotHistory(null, 'chat-dddd', '', { stamp: null, load: async () => [] });
  assert.deepEqual(cachedHistories(), []);
  // Kept under a stamp that is no longer the chat's own: cold.
  await copilotHistory(null, 'chat-eeee', '', { stamp: 'old', load: async () => [] });
  assert.deepEqual(cachedHistories(), []);
});

test('a chat on a turn here answers with what was read before, without starting a second agent', async () => {
  forgetHistories();
  let reads = 0;
  const load = async () => { reads++; return [{ role: 'me', text: `hi ${reads}` }]; };
  await copilotHistory(null, 'chat-busy', '/w', { stamp: 's1', load });
  const b = await copilotHistory(null, 'chat-busy', '/w', { stamp: 's2', load, busy: true });
  assert.deepEqual([b.read, b.stamp, b.messages[0].text, reads], [false, 's1', 'hi 1', 1]);
  // Once the turn is over, the grown log is read again.
  const c = await copilotHistory(null, 'chat-busy', '/w', { stamp: 's2', load });
  assert.deepEqual([c.read, c.messages[0].text], [true, 'hi 2']);
  // Never read before: read now, busy or not.
  assert.equal((await copilotHistory(null, 'chat-new0', '/w', { stamp: 's1', load, busy: true })).read, true);
});

test('a conversation read before survives a restart until its log changes', async () => {
  forgetHistories();
  let reads = 0;
  const load = async () => { reads++; return [{ role: 'me', text: `hi ${reads}` }]; };
  await copilotHistory(null, 'chat-disk1', '/w', { stamp: 's1', load });
  forgetHistories(); // as after a restart
  const again = await copilotHistory(null, 'chat-disk1', '/w', { stamp: 's1', load });
  assert.deepEqual([again.read, again.messages[0].text, reads], [false, 'hi 1', 1]);
  forgetHistories();
  assert.equal((await copilotHistory(null, 'chat-disk1', '/w', { stamp: 's2', load })).read, true);
  assert.equal(reads, 2);
});

test('a chat that ran here is kept as its turns built it', async () => {
  forgetHistories();
  keepHistory('chat-ran1', '/w', [{ role: 'me', text: 'go' }, { role: 'cp', segs: [{ type: 'text', text: 'done' }] }], 's9');
  forgetHistories();
  let reads = 0;
  const h = await copilotHistory(null, 'chat-ran1', '/other', { stamp: 's9', load: async () => { reads++; return []; } });
  assert.deepEqual([h.read, h.messages[1].segs[0].text, reads], [false, 'done', 0]);
});
