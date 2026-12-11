import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as rate from '../lib/github-rate.mjs';

const h = (o) => new Headers(o);

test('notes what is left of each budget, and low() under 20%', () => {
  rate.reset();
  const now = Date.parse('2026-12-11T08:00:00Z'), reset = now / 1000 + 1800;
  rate.noteAnswer(h({ 'x-ratelimit-resource': 'graphql', 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '1200', 'x-ratelimit-used': '3800', 'x-ratelimit-reset': String(reset) }), 200, null, now);
  assert.equal(rate.low(now), false);
  rate.noteAnswer(h({ 'x-ratelimit-resource': 'graphql', 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '900', 'x-ratelimit-reset': String(reset) }), 200, null, now);
  assert.equal(rate.low(now), true);
  assert.equal(rate.low(reset * 1000 + 1), false, 'a reading after its reset says nothing');
  const s = rate.snapshot(now);
  assert.equal(s.budgets[0].remaining, 900);
  assert.equal(s.paused, null);
});

test('a used-up budget pauses every call until it resets', () => {
  rate.reset();
  const now = Date.parse('2026-12-11T08:00:00Z'), reset = now / 1000 + 600;
  assert.equal(rate.noteAnswer(h({ 'x-ratelimit-resource': 'graphql', 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }), 200,
    { errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] }, now), true);
  assert.throws(() => rate.guard(now + 1000), (e) => e.rateLimited && /GraphQL rate limit is used up/.test(e.message));
  assert.doesNotThrow(() => rate.guard(reset * 1000 + 2000));
});

test('the secondary limit waits for retry-after, or a minute', () => {
  rate.reset();
  const now = 1_000_000;
  assert.equal(rate.noteAnswer(h({ 'retry-after': '30' }), 403, { message: 'You have exceeded a secondary rate limit' }, now), true);
  assert.throws(() => rate.guard(now + 29_000), /slow down/);
  assert.doesNotThrow(() => rate.guard(now + 31_000));
  rate.reset();
  assert.equal(rate.noteAnswer(h({}), 429, { message: 'secondary rate limit' }, now), true);
  assert.throws(() => rate.guard(now + 59_000));
  assert.doesNotThrow(() => rate.guard(now + 61_000));
});

test('an ordinary refusal is not a rate limit', () => {
  rate.reset();
  assert.equal(rate.noteAnswer(h({ 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4000' }), 403, { message: 'Resource not accessible by integration' }), false);
  assert.equal(rate.noteAnswer(h({}), 404, { message: 'Not Found' }), false);
  assert.doesNotThrow(() => rate.guard());
});
