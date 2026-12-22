// Where a task stands (lib/tasks.mjs): the stage from the chat, its review record, its check and
// its PRs; the chip; the round timeline from the agent log; and PRs matched to the open list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STAGES, stageOf, chipOf, timelineOf, prsOf, factKey, mergedAtOf, knownOf } from '../lib/tasks.mjs';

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
  assert.equal(stageOf({ status: 'closed', prs: [{ state: 'merged' }] }), 'merged');
  // A closed (not merged) PR leaves the task where its review is.
  assert.equal(stageOf({ status: 'closed', review: { verdict: 'ready' }, prs: [{ state: 'closed' }] }), 'ready');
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
  assert.deepEqual(t[2].items, []);
});

test('a round keeps its findings and what the checker disproved, checked again', () => {
  const [r] = timelineOf([{ at: '1', where: 'review', decided: 'reviewed', verdict: 'fix first', round: 1, full: true,
    items: [{ severity: 'major', file: 'a.js', line: 3, what: 'off by one', by: ['code'] }, 'junk'],
    disproved: [{ severity: 'nope', file: 'b.js', line: 'x', what: 'null deref', by: ['code'], why: 'b.js:2 guards it', same_as: null }] }]);
  assert.deepEqual(r.items, [{ severity: 'major', file: 'a.js', line: 3, what: 'off by one', by: ['code'] }]);
  assert.deepEqual(r.disproved, [{ severity: 'minor', file: 'b.js', line: null, what: 'null deref', by: ['code'], why: 'b.js:2 guards it', same_as: null }]);
  assert.equal(r.full, true);
});

test('PRs are matched to the open list by number or branch', () => {
  const open = [{ repo: 'acme/app', number: 5, branch: 'feat', draft: false, ci: 'SUCCESS', url: 'u' }];
  const prs = prsOf([{ repo: 'acme/app', branch: 'feat' }, { repo: 'acme/app', number: 5 }, { repo: 'acme/app', number: 4 }, { repo: 'acme/app', branch: 'other' }], open);
  // #4 isn't among your open PRs, but GitHub hasn't said what it is: left out, not merged.
  assert.deepEqual(prs.map((p) => [p.number, p.state]), [[5, 'open']]);
});

test('a PR missing from your open PRs is only merged when GitHub says so', () => {
  const facts = new Map([
    ['acme/app#4', { state: 'open', ci: 'PENDING', pendingReviewers: ['sam'] }], // someone else's, or another org
    ['acme/app#6', { state: 'merged' }],
    ['acme/app#7', { state: 'closed' }],
    ['acme/app#8', { state: 'none' }], // an issue the chat commented on
  ]);
  const prs = prsOf([4, 6, 7, 8, 9].map((number) => ({ repo: 'acme/app', number })), [], { facts });
  assert.deepEqual(prs.map((p) => [p.number, p.state]), [[4, 'open'], [6, 'merged'], [7, 'closed']]);
  // An open PR waiting for reviewers is CI and reviewers, never Merged, even beside a merged one.
  const t = { status: 'closed', prs: prs.filter((p) => p.number !== 6 && p.number !== 7) };
  assert.equal(stageOf(t), 'ci');
  assert.deepEqual(chipOf(t), { text: 'CI running', tone: 'wait' });
  assert.equal(stageOf({ status: 'closed', prs }), 'ci');
  assert.equal(stageOf({ status: 'closed', prs: prsOf([{ repo: 'acme/app', number: 6 }], [], { facts }) }), 'merged');
});

test('a PR found by its branch counts once merged: the task is Merged, not Working', () => {
  const ref = { repo: 'acme/app', branch: 'feat', since: '2026-12-01T10:00:00.000Z' };
  assert.equal(factKey(ref), 'acme/app@feat@2026-12-01T10:00:00.000Z');
  // While open it's in your open PRs; once merged it isn't, and GitHub's answer says what it is.
  assert.deepEqual(prsOf([ref], []), []);
  const facts = new Map([[factKey(ref), { state: 'merged', number: 12, url: 'u', mergedAt: '2026-12-02T09:00:00Z' }]]);
  const prs = prsOf([ref, { repo: 'acme/app', number: 12 }], [], { facts });
  assert.deepEqual(prs, [{ repo: 'acme/app', number: 12, url: 'u', state: 'merged', mergedAt: '2026-12-02T09:00:00Z' }]);
  assert.equal(stageOf({ status: 'waiting', review: { verdict: 'ready' }, prs }), 'merged');
  assert.equal(mergedAtOf(prs), '2026-12-02T09:00:00Z');
  // A branch with no PR yet stays out.
  assert.deepEqual(prsOf([ref], [], { facts: new Map([[factKey(ref), { state: 'none' }]]) }), []);
});

test('the demo tasks show the board at every Clearsky and GitHub stage but plain work', async () => {
  const { tasks } = await import('../scripts/demo/data.mjs');
  const d = await tasks();
  assert.equal(d.tasks.length, 13);
  // The columns are the demo projects' statuses, in the order their tickets move through them.
  assert.deepEqual(d.columns.map((c) => c.label), ['To Do', 'In Progress', 'Code Review', 'In QA', 'Blocked', 'Done']);
  assert.ok(d.tasks.every((t) => d.columns.some((c) => c.id === t.column)), 'every task has a column');
  assert.deepEqual(d.stages, STAGES);
  const seen = new Set(d.tasks.map((t) => t.stage));
  for (const s of STAGES.filter((x) => x.id !== 'working')) assert.ok(seen.has(s.id), `a demo task at ${s.id}`);
  assert.ok(d.tasks.some((t) => t.origin === 'schedule') && d.tasks.some((t) => t.origin === 'handoff'), 'All shows more than Mine');
});

test('the moves table: what each drop does, and GitHub\'s stages are never targets', async () => {
  const { MOVES, moveOf, movedBackText } = await import('../lib/tasks.mjs');
  assert.deepEqual(moveOf('fix', 'ready'), { ok: true, does: 'force' });
  assert.deepEqual(moveOf('needs', 'review'), { ok: true, does: 'review' });
  assert.deepEqual(moveOf('ci', 'working'), { ok: true, does: 'tell' });
  assert.deepEqual(moveOf('review', 'fix'), { ok: true, does: 'findings' });
  assert.deepEqual(moveOf('working', 'checks'), { ok: true, does: 'check' });
  assert.deepEqual(moveOf('pr', 'stop'), { ok: true, does: 'stop' });
  for (const to of ['pr', 'ci', 'merged', 'needs']) assert.equal(moveOf('working', to).ok, false, `${to} is not a target`);
  assert.match(moveOf('working', 'merged').why, /GitHub/);
  assert.equal(moveOf('ready', 'ready').ok, false);
  assert.equal(moveOf('merged', 'working').ok, false, 'a merged task stays merged');
  assert.equal(moveOf('pr', 'ready').ok, false, 'a PR stage can only go back to Working or stop');
  // Every target's sources are stages, and no target is one of GitHub's.
  for (const [to, m] of Object.entries(MOVES)) {
    assert.ok(!STAGES.find((s) => s.id === to)?.github, to);
    for (const f of m.from) assert.ok(STAGES.some((s) => s.id === f), `${to} from ${f}`);
  }
  assert.match(movedBackText('add a test'), /moved this task back to Working: add a test/);
});

test('a forced ready holds on a failing check unless you skipped it too', async () => {
  const { readyFor } = await import('../lib/review-loop.mjs');
  const forced = { changeId: 'x', verdict: 'ready', forced: true, skipCheck: false };
  assert.equal(readyFor(forced, 'x'), true);
  assert.equal(readyFor(forced, 'x', { checkFailed: true }), false);
  assert.equal(readyFor({ ...forced, skipCheck: true }, 'x', { checkFailed: true }), true);
  assert.equal(readyFor(forced, 'y'), false, 'any edit drops it');
  assert.equal(readyFor({ changeId: 'x', verdict: 'ready' }, 'x', { checkFailed: true }), true, 'a reviewed ready already ran after the check');
  assert.equal(chipOf({ status: 'waiting', review: forced }).text, 'Ready: forced by you');
});

test('moves show in the timeline', () => {
  const t = timelineOf([{ at: '1', where: 'move', from: 'fix', to: 'ready', note: null, skipCheck: true }]);
  assert.deepEqual(t, [{ at: '1', kind: 'move', from: 'fix', to: 'ready', note: null, skipCheck: true }]);
});

test('a chat is a talk unless it was started on a ticket or PR, or you made it a task', async () => {
  const { kindOf } = await import('../lib/tasks.mjs');
  assert.equal(kindOf({}), 'talk');
  assert.equal(kindOf({ refs: ['issue:PAY-1'] }), 'task');
  assert.equal(kindOf({ refs: ['pr:acme/app#5'] }), 'task');
  assert.equal(kindOf({ refs: ['gh:acme/app#7'] }), 'task');
  assert.equal(kindOf({ explicit: 'task' }), 'task');
  assert.equal(kindOf({ explicit: 'talk', refs: ['issue:PAY-1'] }), 'talk', 'your choice wins');
});

test('a task\'s PRs are its own: started on, pushed, kept; not ones it only commented on or reviewed', () => {
  const mapped = { nodes: [{ kind: 'repo', key: 'acme/app', first: '2026-12-01T10:10:00.000Z', prs: [7, 9], ownPrs: [9], branches: ['feat'] }] };
  const known = knownOf({ mapped, refs: ['pr:acme/app#3', 'issue:PAY-1'], stored: ['acme/app#12', 'acme/app#3'] });
  assert.deepEqual(known.map(factKey), ['acme/app#3', 'acme/app#12', 'acme/app#9', 'acme/app@feat@2026-12-01T10:00:00.000Z']);
  // #7 was only commented on or reviewed: not there. The ticket isn't asked when a PR is known.
  assert.ok(!known.some((k) => k.number === 7 || k.ticket));
});

test('a task started on a ticket, with no PR of its own known, takes your PRs for the ticket', () => {
  const known = knownOf({ refs: ['issue:PAY-1'] });
  assert.deepEqual(known, [{ ticket: 'PAY-1' }]);
  assert.deepEqual(prsOf(known, []), []); // not asked yet: nothing shown
  const facts = new Map([['ticket:PAY-1', { state: 'list', prs: [{ repo: 'acme/app', number: 4, state: 'merged', url: 'u', mergedAt: '2026-12-02T09:00:00Z' }] }]]);
  assert.equal(stageOf({ status: 'closed', prs: prsOf(known, [], { facts }) }), 'merged');
  // An open one takes the live facts from your open PRs.
  const open = [{ repo: 'acme/app', number: 5, branch: 'x', draft: false, ci: 'PENDING', url: 'u5' }];
  const f2 = new Map([['ticket:PAY-1', { state: 'list', prs: [{ repo: 'acme/app', number: 5, state: 'open' }] }]]);
  assert.equal(stageOf({ status: 'waiting', prs: prsOf(known, open, { facts: f2 }) }), 'ci');
});

test('the board column follows the ticket, else the PR', async () => {
  const { phaseOf, phaseOfStatus, statusFor, phaseMoveOf, learnStatuses } = await import('../lib/tasks.mjs');
  assert.equal(phaseOf({ ticket: { tracker: 'jira', status: 'To Do', category: 'new' }, prs: [{ state: 'open' }] }), 'todo');
  assert.equal(phaseOf({ ticket: { tracker: 'jira', status: 'Code Review', category: 'indeterminate' } }), 'review');
  assert.equal(phaseOf({ ticket: { tracker: 'jira', status: 'Blocked', category: 'indeterminate' } }), 'progress');
  assert.equal(phaseOf({ ticket: { tracker: 'jira', status: 'Closed', category: 'done' } }), 'done');
  assert.equal(phaseOf({ ticket: { tracker: 'github', state: 'closed' } }), 'done');
  assert.equal(phaseOf({ ticket: { tracker: 'github', state: 'open' }, prs: [{ state: 'open', draft: false }] }), 'review');
  assert.equal(phaseOf({ prs: [{ state: 'open', draft: true }] }), 'progress');
  assert.equal(phaseOf({ prs: [{ state: 'merged' }] }), 'done');
  assert.equal(phaseOf({}), 'progress');
  assert.equal(phaseOfStatus({ name: 'x', category: null }), null);
  const known = [{ name: 'Backlog', category: 'new' }, { name: 'Doing', category: 'indeterminate' }, { name: 'Peer Review', category: 'indeterminate' }, { name: 'Resolved', category: 'done' }];
  assert.deepEqual(['todo', 'progress', 'review', 'done'].map((p) => statusFor(p, known)), ['Backlog', 'Doing', 'Peer Review', 'Resolved']);
  assert.equal(statusFor('progress', []), 'In Progress');
  assert.equal(statusFor('done', [{ name: 'Done', category: 'done' }, { name: 'Won\'t do', category: 'done' }]), 'Done');
  assert.equal(phaseMoveOf({ phase: 'progress' }, 'done').ok, false);
  assert.equal(phaseMoveOf({ phase: 'progress', ticketRef: 'gh:acme/app#3' }, 'review').ok, false);
  assert.equal(phaseMoveOf({ phase: 'progress', ticketRef: 'issue:PAY-1' }, 'review').ok, true);
  const st = learnStatuses([{ key: 'PAY-1', status: 'Done', statusCategory: 'done' }, { key: 'PAY-2', status: 'To Do', statusCategory: 'new' }]);
  assert.deepEqual(st.PAY.map((s) => s.name), ['To Do', 'Done']);
});

test('board columns: the tracker\'s own statuses, in workflow order learned from moves, or yours', async () => {
  const { columnsFor, learnFlow, flowOrder } = await import('../lib/tasks.mjs');
  const S = (name, category) => ({ name, category });
  const statuses = { P: [S('Done', 'done'), S('Verify', 'indeterminate'), S('Doing', 'indeterminate'), S('Peer check', 'indeterminate'), S('Backlog', 'new')], Q: [S('Other', 'indeterminate')] };
  const tasks = [
    { id: 'a', phase: 'progress', ticket: 'P-1', ticketRef: 'issue:P-1', ticketStatus: 'Verify' },
    { id: 'b', phase: 'review', ticket: null, ticketRef: null },
    { id: 'c', phase: 'progress', ticket: 'P-2', ticketRef: 'issue:P-2', ticketStatus: 'Hold', ticketCategory: 'indeterminate' },
  ];
  // Nothing learned yet: by category, then by name; only the board's projects (not Q); a task's own status too.
  let r = columnsFor({ tracker: 'jira', tasks, statuses });
  assert.deepEqual(r.columns.map((c) => c.label), ['Backlog', 'Doing', 'Hold', 'Peer check', 'Verify', 'Done']);
  assert.equal(r.columnOf.a, 'status:Verify');
  assert.equal(r.columnOf.c, 'status:Hold');
  // No ticket, open PR: no review-like status here, so the first in-progress one.
  assert.equal(r.columnOf.b, 'status:Doing');
  // Moves seen on tickets put them in the workflow's order.
  const st = { last: {}, flow: {} };
  learnFlow([{ key: 'P-1', status: 'Backlog' }, { key: 'P-2', status: 'Doing' }], st);
  learnFlow([{ key: 'P-1', status: 'Doing' }, { key: 'P-2', status: 'Peer check' }], st);
  learnFlow([{ key: 'P-1', status: 'Peer check' }, { key: 'P-2', status: 'Verify' }], st);
  assert.equal(learnFlow([{ key: 'P-1', status: 'Peer check' }], st), false);
  learnFlow([{ key: 'P-2', status: 'Done' }], st);
  assert.equal(st.flow.P['Doing\u0000Peer check'], 2);
  r = columnsFor({ tracker: 'jira', tasks, statuses, flow: st.flow });
  assert.deepEqual(r.columns.map((c) => c.label), ['Backlog', 'Doing', 'Peer check', 'Verify', 'Hold', 'Done']);
  // Your order wins; a status you didn't place goes after the last placed one of its kind.
  r = columnsFor({ tracker: 'jira', tasks, statuses, flow: st.flow, order: ['Backlog', 'Verify', 'Doing', 'Done'] });
  assert.deepEqual(r.columns.map((c) => c.label), ['Backlog', 'Verify', 'Doing', 'Peer check', 'Hold', 'Done']);
  // A loop back counts less than the usual way forward.
  assert.deepEqual([...flowOrder(['b', 'a'], { 'a\u0000b': 3, 'b\u0000a': 1 }).keys()], ['a', 'b']);
  // Without Jira (or nothing known yet): the phases.
  r = columnsFor({ tracker: 'github', tasks });
  assert.deepEqual(r.columns.map((c) => c.id), ['todo', 'progress', 'review', 'done']);
  assert.equal(r.columnOf.b, 'review');
  assert.deepEqual(columnsFor({ tracker: 'jira', tasks: [tasks[1]] }).columns.map((c) => c.id), ['todo', 'progress', 'review', 'done']);
});
