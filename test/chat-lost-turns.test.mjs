// Regression tests for three ways a chat went wrong:
//  - a host card asked in a chat that wasn't working (its VM's app reached a new host after the
//    turn ended) stayed open with nothing showing it: "needs your OK" on a finished chat;
//  - your message (and the pictures in it) vanished when you came back to a chat mid-turn;
//  - a page following a turn that failed never heard it end, so what you typed stayed queued.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'clearsky-lost-'));
process.env.CLEARSKY_STATE = join(root, 'config', 'state.json');
process.env.CLEARSKY_COPILOT_HOME = join(root, 'copilot');
process.env.CLEARSKY_CHAT_CACHE = join(root, 'chats');
mkdirSync(join(root, 'config'), { recursive: true });

const { hostAsk } = await import('../lib/app/chat-gate.mjs');
const { keepConversation, conversationNow, endTurnFeed, liveOutput } = await import('../lib/app/chat.mjs');
const { openCards } = await import('../lib/chat-cards.mjs');
const { chatFile } = await import('../lib/app/chat-outputs.mjs');
const { logWrite } = await import('../lib/agent-log.mjs');
const { agentFilesFile } = await import('../lib/app/config.mjs');

const fakeChat = (id, busy) => ({ id, busy, waiting: new Map(), pending: new Map(), shared: new Set(), events: [], emit(e) { this.events.push(e); } });
const card = { title: 'Reach a host outside the sandbox', detail: 'sso.example.test:443 (https)', options: [{ id: 'allow', name: 'Allow' }, { id: 'deny', name: 'Deny' }] };
const tick = (ms) => new Promise((r) => setTimeout(r, ms));

test('a host card in a chat that is not working shows when the chat opens, and goes when its request gives up', async () => {
  const c = fakeChat('idle-1', false), gone = [];
  const answer = hostAsk(card, [c], { rule: 'sso.example.test:443', idleMs: 30, gone: (x) => gone.push(x.id) });
  assert.equal(c.waiting.size, 1, 'the chat needs you');
  assert.equal(openCards(c).length, 1, 'and opening it shows the card (no turn brings it)');
  const keepAlive = setTimeout(() => {}, 1000); // the card's timer doesn't hold the process open
  assert.equal(await answer, 'expired', 'taken down, not a Deny');
  clearTimeout(keepAlive);
  assert.equal(c.waiting.size, 0, 'no longer "needs your OK"');
  assert.equal(c.pending.size, 0);
  assert.deepEqual(gone, ['idle-1'], 'what waited for the chat (a job result) can go in');
  assert.equal(c.events.at(-1).type, 'permission-done');
});

test('answered in time, an idle chat\'s card counts and its timer does nothing', async () => {
  const c = fakeChat('idle-2', false), gone = [];
  const answer = hostAsk(card, [c], { rule: 'sso.example.test:443', idleMs: 30, gone: (x) => gone.push(x.id) });
  const [id] = c.waiting.keys();
  c.waiting.get(id)({ outcome: 'selected', optionId: 'allow' });
  assert.equal(await answer, 'allow');
  await tick(50);
  assert.deepEqual(gone, ['idle-2'], 'once, for the answer');
  assert.equal(c.waiting.size, 0);
});

test('a working chat keeps its card for the turn (its end takes it down), whatever idleMs says', async () => {
  const c = fakeChat('busy-1', true);
  hostAsk(card, [c], { rule: 'sso.example.test:443', idleMs: 10 });
  await tick(40);
  assert.equal(c.waiting.size, 1);
  assert.deepEqual(openCards(c), [], 'the live turn shows it, not the chat\'s history');
});

test('coming back mid-turn shows your message: only the agent\'s part is left to the live feed', () => {
  const c = { id: 'mid-turn', busy: false };
  keepConversation(c, [{ role: 'me', text: 'earlier' }, { role: 'cp', segs: [] }]);
  c.turnAt = c.history.length;
  c.history.push({ role: 'me', text: 'look at this\n\nFiles I attached: /tmp/a/pasted-090301.png' });
  c.busy = true;
  assert.deepEqual(conversationNow(c).map((m) => m.text || m.role), ['earlier', 'cp', 'look at this\n\nFiles I attached: /tmp/a/pasted-090301.png']);
});

test('a failed turn ends for every page following it, not only the one that sent the message', () => {
  const c = liveOutput({});
  const own = [], other = [];
  const mine = (e) => own.push(e.type);
  c.watchers.add(mine); c.watchers.add((e) => other.push(e.type));
  c.turnLog = [];
  endTurnFeed(c, mine, { error: new Error('agent went away') });
  assert.deepEqual(other, ['error', 'done']);
  assert.deepEqual(own, [], 'its own request reports the error itself');
  assert.equal(c.turnLog, null);
  assert.equal(c.watchers.size, 1, 'the other page leaves when its stream ends');
});

test('a turn that ends well still says done to every page', () => {
  const c = liveOutput({});
  const seen = [];
  const mine = (e) => seen.push(`mine:${e.type}`);
  c.watchers.add(mine); c.watchers.add((e) => seen.push(`other:${e.type}`));
  endTurnFeed(c, mine, { stopReason: 'end_turn' });
  assert.deepEqual(seen, ['mine:done', 'other:done']);
  assert.ok(!c.watchers.has(mine));
});

test('a pasted picture is found again by the path the message named, after its staged copy is gone', () => {
  const id = 'chat-with-picture-1';
  const kept = join(root, 'copilot', 'session-state', id, 'files', 'pasted-090301.png');
  mkdirSync(join(root, 'copilot', 'session-state', id, 'files'), { recursive: true });
  writeFileSync(kept, 'png bytes');
  logWrite(agentFilesFile, { where: 'file', what: kept, kind: 'attached', from: '/tmp/gone/attachments/ab12/pasted-090301.png', chats: [{ id }], decided: 'done' });
  const f = chatFile(id, '/tmp/gone/attachments/ab12/pasted-090301.png');
  assert.equal(f?.path, kept);
  assert.equal(f.type, 'image/png');
  assert.equal(chatFile('another-chat-1', '/tmp/gone/attachments/ab12/pasted-090301.png'), null, 'only that chat\'s');
});
