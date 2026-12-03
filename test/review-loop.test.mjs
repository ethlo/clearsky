import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { reviewRounds, saidDone, changeId, roundFor, limitOf, nextStep, grantRound, afterRestart, findingsMessage, limitMessage } from '../lib/review-loop.mjs';
import { chatReviews, setChatReview } from '../lib/state.mjs';

const run = promisify(execFile);
const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);

test('rounds: 3 by default, 1 to 6, 0 turns automatic reviews off', () => {
  assert.equal(reviewRounds({}), 3);
  assert.equal(reviewRounds({ AGENT_REVIEW_ROUNDS: '5' }), 5);
  assert.equal(reviewRounds({ AGENT_REVIEW_ROUNDS: '99' }), 6);
  assert.equal(reviewRounds({ AGENT_REVIEW_ROUNDS: '0' }), 0);
  assert.equal(reviewRounds({ AGENT_REVIEW_ROUNDS: 'x' }), 3);
});

test('the chat says it is done with a DONE: line, not with the word', () => {
  assert.equal(saidDone('Fixed the parser.\n\nDONE: refunds in other currencies are refused, with a test.'), true);
  assert.equal(saidDone('**DONE:** the endpoint works.'), true);
  assert.equal(saidDone('I am done with the first part. Next I will run the tests.'), false);
  assert.equal(saidDone('DONE:'), false);
});

test('the change id: same after a commit, different after any edit, real index untouched', async () => {
  const d = mkdtempSync(join(tmpdir(), 'cs-change-'));
  const g = (...a) => execFileSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a]);
  g('init', '-q', '-b', 'main');
  assert.match(await changeId(run, d), /^[0-9a-f]{40}$/, 'a repo with no commit yet has one too');
  writeFileSync(join(d, 'a.txt'), 'one\n');
  writeFileSync(join(d, '.gitignore'), 'out/\n');
  const before = await changeId(run, d);
  assert.equal(String(g('status', '--porcelain')), '?? .gitignore\n?? a.txt\n', 'nothing staged in the real index');
  g('add', '.'); g('commit', '-qm', 'x');
  assert.equal(await changeId(run, d), before, 'committing changes nothing');
  execFileSync('mkdir', ['-p', join(d, 'out')]); writeFileSync(join(d, 'out', 'build.log'), 'x');
  assert.equal(await changeId(run, d), before, 'ignored files do not count');
  writeFileSync(join(d, 'a.txt'), 'two\n');
  assert.notEqual(await changeId(run, d), before);
  assert.equal(await changeId(run, join(d, 'nope')), null);
});

test('rounds count up only on a new change after fix first', () => {
  assert.equal(roundFor(null, A), 1);
  assert.equal(roundFor({ round: 1, changeId: A, verdict: 'fix_first' }, B), 2);
  assert.equal(roundFor({ round: 2, changeId: A, verdict: 'fix_first' }, A), 2, 'same change again: same round');
  assert.equal(roundFor({ round: 2, changeId: A, verdict: null }, B), 2, 'no verdict (failed, restart): that round again');
  assert.equal(roundFor({ round: 3, changeId: A, verdict: 'ready' }, B), 1, 'new work after ready: a new loop');
  assert.equal(limitOf({ extra: 1 }, 3), 4);
});

test('what a finished turn calls for', () => {
  const R = 3;
  assert.equal(nextStep(null, { id: A, done: false, rounds: R }), null, 'not done, no review yet');
  assert.equal(nextStep(null, { id: A, done: true, rounds: R }), 'review');
  assert.equal(nextStep(null, { id: null, done: true, rounds: R }), null, 'not a repo');
  assert.equal(nextStep(null, { id: A, done: true, rounds: 0 }), null, 'off');
  assert.equal(nextStep({ round: 1, changeId: A, verdict: 'ready' }, { id: A, done: true, rounds: R }), null, 'ready for this change');
  assert.equal(nextStep({ round: 1, changeId: A, verdict: 'ready' }, { id: B, done: false, rounds: R }), null, 'changed after ready, not done yet');
  assert.equal(nextStep({ round: 1, changeId: A, verdict: 'ready' }, { id: B, done: true, rounds: R }), 'review');
  assert.equal(nextStep({ round: 1, changeId: A, verdict: 'fix_first' }, { id: B, done: false, rounds: R }), 'review', 'fixed: next round without waiting for DONE');
  assert.equal(nextStep({ round: 1, changeId: A, verdict: 'fix_first' }, { id: A, done: true, rounds: R }), null, 'nothing changed');
  assert.equal(nextStep({ round: 3, changeId: A, verdict: 'fix_first' }, { id: B, done: true, rounds: R }), 'limit');
  assert.equal(nextStep({ round: 3, changeId: A, verdict: 'fix_first', limitAt: B }, { id: B, done: true, rounds: R }), null, 'told once per change');
  assert.equal(nextStep({ round: 3, changeId: A, verdict: 'fix_first', extra: 1 }, { id: B, done: true, rounds: R }), 'review', 'one more round from you');
  assert.equal(nextStep({ round: 1, changeId: A, verdict: null, status: 'failed' }, { id: A, done: true, rounds: R }), 'review');
  assert.equal(nextStep({ round: 1, changeId: A, verdict: null, status: 'running' }, { id: A, done: true, rounds: R }), null);
});

test('a message of yours after the limit allows one more round; a restart reruns a cut-off round', () => {
  assert.equal(grantRound({ round: 3, verdict: 'fix_first' }), null);
  assert.deepEqual(grantRound({ round: 3, verdict: 'fix_first', limitAt: B, extra: 1 }), { round: 3, verdict: 'fix_first', extra: 2 });
  assert.deepEqual(afterRestart({ round: 2, status: 'running', verdict: null }), { round: 2, status: 'interrupted', verdict: null });
  assert.equal(nextStep(afterRestart({ round: 2, changeId: A, status: 'running', verdict: null }), { id: A, done: true, rounds: 3 }), 'review');
});

test('the review record survives in state.json', () => {
  const f = join(mkdtempSync(join(tmpdir(), 'cs-state-')), 'state.json');
  setChatReview(f, 'chat1', { round: 2, changeId: C, verdict: 'fix_first' });
  assert.deepEqual(chatReviews(f).chat1, { round: 2, changeId: C, verdict: 'fix_first' });
  setChatReview(f, 'chat1', null);
  assert.deepEqual(chatReviews(f), {});
});

test('what the chat is told', () => {
  assert.match(findingsMessage('1. major: a.js:1: x\n\nVERDICT: fix first', { round: 1, limit: 3 }), /round 1 of 3 says fix first[\s\S]*1\. major[\s\S]*DONE: line again/);
  assert.match(limitMessage({ round: 3 }), /after 3 rounds, which is the limit[\s\S]*Stop changing the code/);
});
