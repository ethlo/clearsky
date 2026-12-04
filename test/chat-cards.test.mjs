import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeCards, takeDown, openCards } from '../lib/chat-cards.mjs';

const chat = () => ({ waiting: new Map(), pending: new Map(), shared: new Set(), events: [], emit(e) { this.events.push(e); } });

test('a card left open when the turn ends is taken down as expired, so the chat no longer needs you', () => {
  const c = chat(), got = [];
  c.waiting.set('h1', (a) => got.push(a));
  c.pending.set('h1', { type: 'permission', id: 'h1' });
  assert.equal(closeCards(c), 1);
  assert.deepEqual(got, [{ outcome: 'cancelled', expired: true }]);
  assert.equal(c.waiting.size, 0);
  assert.equal(c.pending.size, 0);
  assert.deepEqual(c.events, [{ type: 'permission-done', id: 'h1', expired: true }]);
});

test('a card other working chats show too only leaves this chat', () => {
  const c = chat(), got = [];
  c.waiting.set('g1', (a) => got.push(a));
  c.shared.add('g1');
  closeCards(c);
  assert.deepEqual(got, [], 'not answered: the other chat can still answer it');
  assert.equal(c.waiting.size, 0);
  assert.equal(c.shared.size, 0);
});

test('nothing open: nothing to do', () => assert.equal(closeCards(chat()), 0));

test('one card taken down says why, and only once', () => {
  const c = chat(), got = [];
  c.waiting.set('h2', (a) => got.push(a));
  c.pending.set('h2', { type: 'permission', id: 'h2' });
  assert.equal(takeDown(c, 'h2', 'The request stopped waiting for this'), true);
  assert.equal(takeDown(c, 'h2'), false);
  assert.deepEqual(got, [{ outcome: 'cancelled', expired: true }]);
  assert.deepEqual(c.events, [{ type: 'permission-done', id: 'h2', expired: true, note: 'The request stopped waiting for this' }]);
});

test('a chat that is not working shows its open cards when opened; a working one leaves them to its turn', () => {
  const c = chat();
  c.waiting.set('h3', () => {});
  c.pending.set('h3', { type: 'permission', id: 'h3' });
  c.pending.set('old', { type: 'permission', id: 'old' }); // answered already: not shown
  assert.deepEqual(openCards({ ...c, busy: false }).map((e) => e.id), ['h3']);
  assert.deepEqual(openCards({ ...c, busy: true }), []);
  assert.deepEqual(openCards(undefined), []);
});
