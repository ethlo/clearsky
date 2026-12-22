import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseChecks, applyChecks, runReview, disprovePrompt, renderVerdict, checksCorrection, disproveModel } from '../lib/review.mjs';

const block = (o) => `Checked.\n\n\`\`\`checks\n${JSON.stringify(o)}\n\`\`\`\n`;
const f = (id, severity, by = 'code', o = {}) => ({ id, severity, file: 'a.js', line: 1, what: `w${id}`, case: 'c', fix: 'x', by: [by], ...o });
const change = { branch: 'feat', base: 'main', stat: ' a.js | 1 +', untracked: [], diff: '+x', cut: false };

test('the checks block: one entry per finding, closed fields, else an error the checker can act on', () => {
  const ids = ['F1', 'F2'];
  const ok = parseChecks(block({ checks: [{ id: 'F1', holds: true, why: 'a.js:3 has no guard' }, { id: 'F2', holds: false, why: 'b.js:9 checks it', same_as: null, severity: null }] }), ids);
  assert.deepEqual(ok, { ok: true, checks: { F1: { holds: true, why: 'a.js:3 has no guard', same_as: null, severity: null }, F2: { holds: false, why: 'b.js:9 checks it', same_as: null, severity: null } } });
  const bad = (o) => parseChecks(typeof o === 'string' ? o : block(o), ids).error;
  assert.match(bad('no block'), /no ```checks block/);
  assert.match(bad('```checks\n{nope\n```'), /not valid JSON/);
  assert.match(bad({ checks: [{ id: 'F1', holds: true, why: 'w' }] }), /no entry for F2/);
  assert.match(bad({ checks: [{ id: 'F1', holds: true, why: 'w' }, { id: 'F1', holds: true, why: 'w' }] }), /F1 is checked twice/);
  assert.match(bad({ checks: [{ id: 'F9', holds: true, why: 'w' }] }), /id must be one of F1, F2/);
  assert.match(bad({ checks: [{ id: 'F1', holds: 'yes', why: 'w' }] }), /holds must be true or false/);
  assert.match(bad({ checks: [{ id: 'F1', holds: true, why: '' }] }), /why must be a non-empty string/);
  assert.match(bad({ checks: [{ id: 'F1', holds: true, why: 'w', same_as: 'F1' }] }), /same_as must be another finding's id/);
  assert.match(bad({ checks: [{ id: 'F1', holds: true, why: 'w', severity: 'huge' }] }), /severity must be/);
  assert.match(bad({ checks: [{ id: 'F1', holds: true, why: 'w', extra: 1 }] }), /unknown field extra/);
  assert.match(bad({ checks: [], more: 1 }), /unknown field more/);
  assert.match(checksCorrection('x'), /```checks\n\{"checks"/);
});

test('what holds up stays; disproved ones go with why; a repeat merges into the one it repeats; severity only goes down', () => {
  const findings = [f('F1', 'blocker'), f('F2', 'major', 'acceptance'), f('F3', 'major'), f('F4', 'minor')];
  const r = applyChecks(findings, {
    F1: { holds: true, why: 'y', same_as: null, severity: 'major' }, // lowered
    F2: { holds: true, why: 'same problem', same_as: 'F1', severity: null }, // merged into F1
    F3: { holds: false, why: 'guarded at a.js:2', same_as: null, severity: null },
    F4: { holds: true, why: 'y', same_as: null, severity: 'blocker' }, // never raised
  });
  assert.deepEqual(r.findings.map((x) => [x.id, x.severity, x.by]), [['F1', 'major', ['code', 'acceptance']], ['F4', 'minor', ['code']]]);
  assert.equal(r.findings[0].was, 'blocker');
  assert.deepEqual(r.dropped.map((x) => [x.id, x.why, x.same_as || null]), [['F2', 'same problem', 'F1'], ['F3', 'guarded at a.js:2', null]]);
  // A repeat of a finding that didn't hold stands on its own.
  const alone = applyChecks([f('F1', 'major'), f('F2', 'major')], { F1: { holds: false, why: 'n', same_as: null, severity: null }, F2: { holds: true, why: 'y', same_as: 'F1', severity: null } });
  assert.deepEqual(alone.findings.map((x) => x.id), ['F2']);
});

// A fake agent per role: the reviewers' answers, and the checker's.
const asker = (answers) => {
  const asked = [];
  const ask = async (prompt, { role, model, parse }) => { asked.push({ role, model, prompt }); const v = parse(answers[role] ?? ''); return { role, model, v, session: `s-${role}` }; };
  return { ask, asked };
};
const verdict = (o) => `\`\`\`verdict\n${JSON.stringify(o)}\n\`\`\``;
const finding = (o = {}) => ({ severity: 'major', file: 'a.js', line: 3, what: 'off by one', case: 'last item', fix: 'use <=', ...o });
const plan = [{ role: 'acceptance' }, { role: 'code' }];
const stages = [{ plan, focused: true }];

test('no blocker or major finding: no checker runs, and it is ready', async () => {
  const { ask, asked } = asker({ acceptance: verdict({ verdict: 'ready', summary: 's', findings: [] }), code: verdict({ verdict: 'fix_first', summary: 's', findings: [finding({ severity: 'minor' })] }) });
  const r = await runReview({ stages, ctx: { goal: 'g', change }, ask });
  assert.equal(r.v.verdict, 'ready');
  assert.deepEqual(r.checks, []);
  assert.deepEqual(asked.map((a) => a.role), ['acceptance', 'code']);
});

test('the checker disproves the only major finding: ready, and the chat is told one was left out', async () => {
  const { ask, asked } = asker({
    acceptance: verdict({ verdict: 'ready', summary: 's', findings: [] }),
    code: verdict({ verdict: 'fix_first', summary: 's', findings: [finding(), finding({ severity: 'minor', what: 'typo in message' })] }),
    disprove: block({ checks: [{ id: 'F1', holds: false, why: 'a.js:1 stops before the last item' }, { id: 'F2', holds: true, why: 'a.js:9' }] }),
  });
  const r = await runReview({ stages, ctx: { goal: 'g', change }, ask, model: 'other-model' });
  assert.equal(r.v.verdict, 'ready');
  assert.deepEqual(r.v.findings.map((x) => x.what), ['typo in message']);
  assert.equal(r.v.dropped[0].why, 'a.js:1 stops before the last item');
  assert.equal(asked[2].role, 'disprove');
  assert.equal(asked[2].model, 'other-model');
  assert.match(asked[2].prompt, /F1 \[major\] a\.js:3: off by one[\s\S]*F2 \[minor\][\s\S]*## The goal\ng/);
  assert.match(renderVerdict(r.v), /disproved or merged 1 more finding against the code; it is left out[\s\S]*VERDICT: ready$/);
});

test('a finding that holds keeps it fix first', async () => {
  const { ask } = asker({
    acceptance: verdict({ verdict: 'fix_first', summary: 's', findings: [finding({ what: 'not wired up' })] }),
    code: verdict({ verdict: 'ready', summary: 's', findings: [] }),
    disprove: block({ checks: [{ id: 'F1', holds: true, why: 'nothing calls it (grep)' }] }),
  });
  const r = await runReview({ stages, ctx: { goal: 'g', change }, ask });
  assert.equal(r.v.verdict, 'fix_first');
  assert.match(renderVerdict(r.v), /1\. major: a\.js:3: not wired up \(acceptance\)/);
});

test('a checker with no readable answer lets every finding stand, marked unchecked', async () => {
  const { ask } = asker({ acceptance: verdict({ verdict: 'ready', summary: 's', findings: [] }), code: verdict({ verdict: 'fix_first', summary: 's', findings: [finding()] }), disprove: 'I think they are all fine.' });
  const r = await runReview({ stages, ctx: { goal: 'g', change }, ask });
  assert.equal(r.v.verdict, 'fix_first');
  assert.equal(r.v.unchecked, true);
  assert.equal(r.v.findings.length, 1);
  assert.match(renderVerdict(r.v), /these are unchecked/);
});

test('an unreadable reviewer makes the review unreadable, and no checker runs', async () => {
  const { ask, asked } = asker({ acceptance: 'hmm', code: verdict({ verdict: 'fix_first', summary: 's', findings: [finding()] }) });
  const r = await runReview({ stages, ctx: { goal: 'g', change }, ask });
  assert.equal(r.v.ok, false);
  assert.equal(asked.length, 2);
});

test('the checker gets the findings, the goal and the code, is told not to add any, and its model is the first review model', () => {
  const p = disprovePrompt({ goal: 'g', change, findings: [f('F1', 'major')] });
  assert.match(p, /try to disprove each one/);
  assert.match(p, /Don't add findings of your own/);
  assert.match(p, /```diff\n\+x\n```/);
  assert.equal(disproveModel({ AGENT_REVIEW_MODEL: 'a, b' }), 'a');
  assert.equal(disproveModel({ AGENT_MODEL: 'm' }), 'm');
  assert.equal(disproveModel({}), undefined);
});

import { reviewDepth, reviewStages, reviewPrompt } from '../lib/review.mjs';

test('review depth: focused rounds, the full pass before ready by default; full or focused on request', () => {
  assert.equal(reviewDepth({}), 'focused-then-full');
  assert.equal(reviewDepth({ AGENT_REVIEW_DEPTH: 'Full' }), 'full');
  assert.equal(reviewDepth({ AGENT_REVIEW_DEPTH: 'nonsense' }), 'focused-then-full');
  const roles = (env) => reviewStages(env).map((s) => [s.focused, s.plan.map((p) => p.role)]);
  assert.deepEqual(roles({}), [[true, ['acceptance', 'code']], [false, ['contracts', 'claims']]]);
  assert.deepEqual(roles({ AGENT_REVIEW_DEPTH: 'full' }), [[false, ['acceptance', 'code', 'contracts', 'claims']]]);
  assert.deepEqual(roles({ AGENT_REVIEW_DEPTH: 'focused', AGENT_REVIEWERS: 'code' }), [[true, ['all']]]);
  assert.deepEqual(reviewStages({ AGENT_REVIEW_MODEL: 'a, b' })[1].plan.map((p) => p.model), ['b', 'b'], 'the hunters use the code reviewer\'s model');
  assert.match(reviewPrompt({ goal: 'g', change, role: 'code', focused: true }), /focused round: report bugs/);
  assert.doesNotMatch(reviewPrompt({ goal: 'g', change, role: 'code' }), /focused round/);
  assert.match(reviewPrompt({ goal: 'g', change, role: 'contracts' }), /contracts hunter[\s\S]*every caller/);
  assert.match(reviewPrompt({ goal: 'g', change, role: 'claims' }), /claims hunter[\s\S]*acceptance criterion/);
});

const two = [{ plan, focused: true }, { plan: [{ role: 'contracts' }, { role: 'claims' }], focused: false }];
const empty = verdict({ verdict: 'ready', summary: 's', findings: [] });

test('the full pass runs only once the focused round says ready, and its findings go through the checker too', async () => {
  const { ask, asked } = asker({
    acceptance: empty, code: verdict({ verdict: 'ready', summary: 's', findings: [finding({ severity: 'minor', what: 'nit' })] }),
    contracts: verdict({ verdict: 'fix_first', summary: 's', findings: [finding({ what: 'caller passes a string' })] }), claims: empty,
    disprove: block({ checks: [{ id: 'F2', holds: true, why: 'b.js:4 passes "3"' }] }),
  });
  const progress = [];
  const r = await runReview({ stages: two, ctx: { goal: 'g', change }, ask, progress: (t) => progress.push(t) });
  assert.deepEqual(asked.map((a) => a.role), ['acceptance', 'code', 'contracts', 'claims', 'disprove']);
  assert.match(asked[0].prompt, /focused round/);
  assert.doesNotMatch(asked[2].prompt, /focused round/);
  assert.match(asked[4].prompt, /F2 \[major\] a\.js:3: caller passes a string/, 'ids go on from the first stage');
  assert.doesNotMatch(asked[4].prompt, /nit/, 'the checker sees only this stage\'s findings');
  assert.equal(r.v.verdict, 'fix_first');
  assert.deepEqual(r.v.findings.map((x) => [x.id, x.what]), [['F2', 'caller passes a string'], ['F1', 'nit']]);
  assert.equal(r.stages, 2);
  assert.match(progress[0], /focused review says ready; the full pass \(contracts and claims\)/);
});

test('a focused round that says fix first skips the full pass', async () => {
  const { ask, asked } = asker({ acceptance: empty, code: verdict({ verdict: 'fix_first', summary: 's', findings: [finding()] }), disprove: block({ checks: [{ id: 'F1', holds: true, why: 'y' }] }) });
  const r = await runReview({ stages: two, ctx: { goal: 'g', change }, ask });
  assert.equal(r.v.verdict, 'fix_first');
  assert.equal(r.stages, 1);
  assert.deepEqual(asked.map((a) => a.role), ['acceptance', 'code', 'disprove']);
});

test('ready after both stages, with what the checker dropped from each', async () => {
  const { ask } = asker({
    acceptance: empty, code: verdict({ verdict: 'fix_first', summary: 's', findings: [finding()] }),
    contracts: verdict({ verdict: 'fix_first', summary: 's', findings: [finding({ what: 'x' })] }), claims: empty,
  });
  const dropAll = async (p, o) => (o.role === 'disprove'
    ? { role: 'disprove', v: o.parse(block({ checks: (p.match(/^F\d+/gm) || []).map((id) => ({ id, holds: false, why: `no ${id}` })) })) }
    : ask(p, o));
  const r = await runReview({ stages: two, ctx: { goal: 'g', change }, ask: dropAll });
  assert.equal(r.v.verdict, 'ready');
  assert.equal(r.stages, 2);
  assert.deepEqual(r.v.dropped.map((x) => [x.id, x.why]), [['F1', 'no F1'], ['F2', 'no F2']]);
});

test('an unreadable hunter makes the round unreadable', async () => {
  const { ask } = asker({ acceptance: empty, code: empty, contracts: empty, claims: 'no block' });
  const r = await runReview({ stages: two, ctx: { goal: 'g', change }, ask });
  assert.equal(r.v.ok, false);
  assert.match(r.v.error, /the claims hunter: there is no ```verdict block/);
});

import { findingItems } from '../lib/review.mjs';
test('the log keeps short findings, at most 30', () => {
  const items = findingItems(Array.from({ length: 40 }, (_, i) => f(`F${i + 1}`, 'major', 'code', { what: 'x'.repeat(500), why: 'y' })), true);
  assert.equal(items.length, 30);
  assert.equal(items[0].what.length, 300);
  assert.deepEqual(Object.keys(items[0]), ['severity', 'file', 'line', 'what', 'by', 'why', 'same_as']);
  assert.deepEqual(Object.keys(findingItems([f('F1', 'minor')])[0]), ['severity', 'file', 'line', 'what', 'by']);
});
