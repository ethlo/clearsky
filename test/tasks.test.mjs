// Where a task stands (lib/tasks.mjs): the stage from the chat, its review record, its check and
// its PRs; the chip; the round timeline from the agent log; and PRs matched to the open list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STAGES, stageOf, chipOf, timelineOf, prsOf } from '../lib/tasks.mjs';

const rec = (o) => ({ round: 1, limit: 3, changeId: 'abc', status: 'done', ...o });

test('the stage follows the chat, its review, its check and its PRs', () => {
  assert.equal(stageOf({ status: 'working' }), 'working');
  assert.equal(stageOf({ status: 'needs-you', review: rec({ verdict: 'ready' }) }), 'needs');
  assert.equal(stageOf({ status: 'working', review: rec({ status: 'running', verdict: null }) }), 'review');
  assert.equal(stageOf({ status: 'working', check: { state: 'running' } }), 'checks');
  assert.equal(stageOf({ status: 'working', review: rec({ verdict: 'fix_first' }) }), 'fix');
  assert.equal(stageOf({ status: 'waiting', review: rec({ verdict: 'fix_first' }) }), 'fix');
  assert.equal(stageOf({ status: 'waiting', review: rec({ verdict: 'fix_first', round: 3, limitAt: 'abc' }) }), 'needs');
  assert.equal(stageOf({ status: 'waiting', review: rec({ verdict: 'ready' }) }), 'ready');
  // GitHub's facts win once the chat is free.
  assert.equal(stageOf({ status: 'waiting', review: rec({ verdict: 'ready' }), prs: [{ state: 'open', draft: true }] }), 'pr');
  assert.equal(stageOf({ status: 'waiting', prs: [{ state: 'open', draft: false, ci: 'PENDING' }] }), 'ci');
  assert.equal(stageOf({ status: 'closed', prs: [{ state: 'gone' }] }), 'merged');
  // A busy chat on an open PR is working on it again.
  assert.equal(stageOf({ status: 'working', prs: [{ state: 'open', ci: 'FAILURE' }] }), 'working');
  assert.deepEqual(STAGES.filter((s) => s.github).map((s) => s.id), ['pr', 'ci', 'merged']);
});

test('the chip says the round and the verdict', () => {
  assert.deepEqual(chipOf({ status: 'working', review: rec({ round: 2, verdict: 'fix_first' }) }), { text: 'Review 2/3: fix first', tone: 'bad' });
  assert.deepEqual(chipOf({ status: 'waiting', review: rec({ verdict: 'ready' }) }), { text: 'Review 1/3: ready', tone: 'good' });
  assert.equal(chipOf({ status: 'waiting', review: rec({ round: 3, verdict: 'fix_first', limitAt: 'abc' }) }).text, 'Review 3/3: needs you');
  assert.equal(chipOf({ status: 'waiting', check: { state: 'failed' } }).text, 'Checks failed');
  assert.equal(chipOf({ status: 'working' }).text, 'Working');
  assert.equal(chipOf({ status: 'waiting', prs: [{ state: 'open', ci: 'FAILURE' }] }).text, 'CI failing');
  assert.equal(chipOf({ status: 'waiting', prs: [{ state: 'open', ci: 'SUCCESS', pendingReviewers: ['sam'] }] }).text, 'Waiting for reviewers');
  assert.equal(chipOf({ status: 'waiting', prs: [{ state: 'open', ci: 'SUCCESS', approvals: ['sam'] }] }).text, 'Approved');
});

test('the timeline lists reviews and checks oldest first', () => {
  const log = [ // newest first, as readWrites gives it
    { at: '3', where: 'review', decided: 'reviewed', verdict: 'ready', round: 2, change: '0123456789abcdef', auto: true, findings: 0, reviewers: [{ role: 'code', verdict: 'ready' }] },
    { at: '2', where: 'check', what: 'npm test', decided: 'passed', code: 0 },
    { at: '1', where: 'review', decided: 'failed', round: 1, change: 'ffff' },
    { at: '0', where: 'github', what: 'git push to x' },
  ];
  const t = timelineOf(log);
  assert.deepEqual(t.map((e) => e.kind), ['review', 'check', 'review']);
  assert.equal(t[0].verdict, null);
  assert.deepEqual({ ...t[1] }, { at: '2', kind: 'check', what: 'npm test', passed: true, code: 0 });
  assert.equal(t[2].verdict, 'ready');
  assert.equal(t[2].change, '01234567');
  assert.deepEqual(t[2].reviewers, [{ role: 'code', model: null, verdict: 'ready' }]);
});

test('PRs are matched to the open list by number or branch', () => {
  const open = [{ repo: 'acme/app', number: 5, branch: 'feat', draft: false, ci: 'SUCCESS', url: 'u' }];
  const prs = prsOf([{ repo: 'acme/app', branch: 'feat' }, { repo: 'acme/app', number: 5 }, { repo: 'acme/app', number: 4 }, { repo: 'acme/app', branch: 'other' }], open);
  assert.deepEqual(prs.map((p) => [p.number, p.state]), [[5, 'open'], [4, 'gone']]);
  // Without GitHub data nothing is called gone.
  assert.deepEqual(prsOf([{ repo: 'acme/app', number: 4 }], [], { fresh: false }), []);
});

test('the demo tasks show the board at every Clearsky and GitHub stage but plain work', async () => {
  const { tasks } = await import('../scripts/demo/data.mjs');
  const d = await tasks();
  assert.equal(d.tasks.length, 12);
  assert.deepEqual(d.stages, STAGES);
  const seen = new Set(d.tasks.map((t) => t.stage));
  for (const s of STAGES.filter((x) => x.id !== 'working')) assert.ok(seen.has(s.id), `a demo task at ${s.id}`);
  assert.ok(d.tasks.some((t) => t.origin === 'schedule') && d.tasks.some((t) => t.origin === 'handoff'), 'All shows more than Mine');
});
