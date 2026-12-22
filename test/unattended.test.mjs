import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { unattendedLimits, limitError, sweep, denyOption, readPaused, DEFAULTS } from '../lib/unattended.mjs';
import { Ledger } from '../lib/ledger.mjs';

const MIN = 6e4;
const card = (id, options = [{ id: 'allow', kind: 'allow_once' }, { id: 'deny', kind: 'reject_once' }]) => [id, { id, options }];

test('limits come from settings, out-of-range values fall back to the defaults', () => {
  assert.deepEqual(unattendedLimits({}), DEFAULTS);
  assert.deepEqual(unattendedLimits({ AGENT_UNATTENDED_MINUTES: '30', AGENT_UNATTENDED_ASK_MINUTES: '10', AGENT_UNATTENDED_CHATS: '0' }), { minutes: 30, askMinutes: 10, chatsPerDay: 0 });
  assert.equal(unattendedLimits({ AGENT_UNATTENDED_MINUTES: '2' }).minutes, 60);
  assert.equal(unattendedLimits({ AGENT_UNATTENDED_CHATS: 'lots' }).chatsPerDay, 20);
  assert.equal(limitError('AGENT_UNATTENDED_MINUTES', '30'), null);
  assert.equal(limitError('AGENT_UNATTENDED_MINUTES', ''), null);
  assert.match(limitError('AGENT_UNATTENDED_MINUTES', '1'), /5 to 720/);
  assert.match(limitError('AGENT_UNATTENDED_CHATS', '201'), /0 to 200/);
  assert.equal(limitError('AGENT_NUDGES', '99'), null); // not one of these
});

test('an ask nobody answers is denied after the limit, with the card\'s own Deny', () => {
  const limits = { minutes: 60, askMinutes: 10, chatsPerDay: 20 };
  const seen = new Map();
  const c = { unattended: 1, busy: true, pending: new Map([card('a')]) };
  assert.deepEqual(sweep([['chat1', c]], { now: 2 * MIN, limits, seen }), []);
  assert.deepEqual(sweep([['chat1', c]], { now: 11 * MIN, limits, seen }), []); // first seen at 2 min
  assert.deepEqual(sweep([['chat1', c]], { now: 12 * MIN, limits, seen }), [{ id: 'chat1', deny: 'a', option: 'deny' }]);
  // Answered meanwhile: forgotten.
  c.pending.clear();
  sweep([['chat1', c]], { now: 13 * MIN, limits, seen });
  assert.equal(seen.size, 0);
});

test('chats a person watches are left alone; long unattended turns are stopped', () => {
  const limits = { minutes: 30, askMinutes: 10, chatsPerDay: 20 };
  const seen = new Map();
  const mine = { unattended: 0, busy: true, pending: new Map([card('b')]) };
  assert.deepEqual(sweep([['m', mine]], { now: 99 * MIN, limits, seen }), []);
  const long = { unattended: MIN, busy: true, pending: new Map() };
  assert.deepEqual(sweep([['u', long]], { now: 30 * MIN, limits, seen }), []);
  assert.deepEqual(sweep([['u', long]], { now: 31 * MIN, limits, seen }), [{ id: 'u', stop: true }]);
  long.busy = false; // its turn ended: nothing to stop
  assert.deepEqual(sweep([['u', long]], { now: 40 * MIN, limits, seen }), []);
});

test('denyOption picks the first reject, or none', () => {
  assert.equal(denyOption({ options: [{ id: 'x', kind: 'allow_once' }, { id: 'no', kind: 'reject_always' }] }), 'no');
  assert.equal(denyOption({ options: [{ id: 'x', kind: 'allow_once' }] }), null);
  assert.equal(denyOption(null), null);
});

test('the paused flag', () => {
  assert.equal(readPaused('{"pausedAt":123}'), 123);
  assert.equal(readPaused('{}'), null);
  assert.equal(readPaused('nope'), null);
});

test('the ledger counts the day\'s chats and finds a run by its chat', () => {
  const l = new Ledger(join(mkdtempSync(join(tmpdir(), 'ledger-')), 'runs.db'), { pid: 1 });
  const a = l.begin({ kind: 'schedule', triggerId: 's1', at: 100 });
  l.update(a.id, { session: 'chat-a' });
  l.begin({ kind: 'schedule', triggerId: 's1', status: 'skipped', at: 100 }); // no chat
  const w = l.begin({ kind: 'watch', triggerId: 'w1', at: 100 });
  l.update(w.id, { kind: 'watch-chat', session: 'chat-w' });
  l.begin({ kind: 'watch', triggerId: 'w1', status: 'skipped', at: 100 });
  assert.equal(l.chatsSince(0), 2);
  assert.equal(l.chatsSince(101), 0);
  assert.equal(l.bySession('chat-w').id, w.id);
  assert.equal(l.bySession('nope'), null);
});
