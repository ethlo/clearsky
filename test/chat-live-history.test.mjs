// A chat running here keeps its conversation from its own turns; its log on disk changing with
// no turn here (the same session used from the terminal) makes that copy out of date.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cpHome = mkdtempSync(join(tmpdir(), 'clearsky-cphome-'));
process.env.CLEARSKY_COPILOT_HOME = cpHome;
process.env.CLEARSKY_CHAT_CACHE = mkdtempSync(join(tmpdir(), 'clearsky-chats-'));
const { keepConversation, conversationCurrent, conversationStamp, conversationNow } = await import('../lib/app/chat.mjs');
const { historyStamp } = await import('../lib/app/chat-sessions.mjs');

test('a live copy is current until the log changes with no turn here', () => {
  const id = 'live-chat-1', log = join(cpHome, 'session-state', id, 'events.jsonl');
  mkdirSync(join(cpHome, 'session-state', id), { recursive: true });
  writeFileSync(log, '{}\n');
  const c = { id, busy: false };
  keepConversation(c, [{ role: 'me', text: 'hi' }]);
  assert.equal(conversationCurrent(c), true, 'no stamp noted yet');
  c.logStamp = historyStamp(id, 'copilot');
  assert.equal(conversationCurrent(c), true);
  appendFileSync(log, '{"from":"the terminal"}\n');
  utimesSync(log, new Date(), new Date(Date.now() + 5000));
  assert.equal(conversationCurrent(c), false, 'used elsewhere');
  c.busy = true;
  assert.equal(conversationCurrent(c), true, 'during a turn its own updates are the news');
});

test('the stamp moves with every update, and what the agent does in a turn under way is left to the live feed', () => {
  const c = { id: 'live-chat-2', busy: false };
  keepConversation(c, []);
  const s0 = conversationStamp(c);
  c.turnAt = c.history.length; c.history.push({ role: 'me', text: 'go' }); c.historyN++;
  c.collect({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'on it' } }); c.historyN++;
  assert.notEqual(conversationStamp(c), s0);
  c.busy = true;
  assert.deepEqual(conversationNow(c).map((m) => m.role), ['me'], 'the turn\'s own message shows; the live feed brings the rest');
  c.busy = false;
  assert.deepEqual(conversationNow(c).map((m) => m.role), ['me', 'cp']);
});
