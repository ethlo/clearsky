import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseVerdict, renderVerdict, correctionPrompt, reviewPrompt, parseReviewArgs, MAX_CORRECTIONS, NOTES_MAX } from '../lib/review.mjs';

const block = (v) => `Some thinking first.\n\n\`\`\`verdict\n${JSON.stringify(v)}\n\`\`\`\n`;
const finding = (o = {}) => ({ severity: 'minor', file: 'a.js', line: 3, what: 'w', case: 'c', fix: 'f', ...o });

test('a well-formed verdict block is read, findings most severe first', () => {
  const v = parseVerdict(block({ verdict: 'fix_first', summary: 'Two problems.', findings: [finding(), finding({ severity: 'blocker', file: 'b.js', line: null })] }));
  assert.equal(v.ok, true);
  assert.equal(v.verdict, 'fix_first');
  assert.deepEqual(v.findings.map((f) => f.severity), ['blocker', 'minor']);
  assert.equal(v.findings[0].line, null);
  assert.equal(v.coerced, false);
});

test('ready with no findings, or only minor ones, stays ready', () => {
  assert.equal(parseVerdict(block({ verdict: 'ready', summary: 'Fine.', findings: [] })).verdict, 'ready');
  assert.equal(parseVerdict(block({ verdict: 'ready', summary: 'Fine.', findings: [finding()] })).verdict, 'ready');
});

test('"ready" with a blocker or major finding counts as fix first, in code, not by trust', () => {
  for (const severity of ['blocker', 'major']) {
    const v = parseVerdict(block({ verdict: 'ready', summary: 'Looks fine.', findings: [finding({ severity })] }));
    assert.equal(v.verdict, 'fix_first');
    assert.equal(v.coerced, true);
  }
});

test('the last verdict block wins (a corrected one after a broken one)', () => {
  const text = `\`\`\`verdict\n{broken\n\`\`\`\n${block({ verdict: 'ready', summary: 'OK.', findings: [] })}`;
  assert.equal(parseVerdict(text).verdict, 'ready');
});

test('anything else is refused with a reason the reviewer can act on', () => {
  const bad = (v) => parseVerdict(typeof v === 'string' ? v : block(v));
  assert.match(bad('VERDICT: ready').error, /no ```verdict block/, 'the old free-text line is not a verdict');
  assert.match(bad('```verdict\nnot json\n```').error, /not valid JSON/);
  assert.match(bad([]).error, /one JSON object/);
  assert.match(bad({ verdict: 'lgtm', summary: 's', findings: [] }).error, /verdict must be/);
  assert.match(bad({ verdict: 'ready', summary: '', findings: [] }).error, /summary/);
  assert.match(bad({ verdict: 'ready', summary: 's' }).error, /findings must be a list/);
  assert.match(bad({ verdict: 'ready', summary: 's', findings: [], score: 9 }).error, /unknown field score/);
  assert.match(bad({ verdict: 'ready', summary: 's', findings: [finding({ severity: 'critical' })] }).error, /findings\[0\]\.severity/);
  assert.match(bad({ verdict: 'ready', summary: 's', findings: [finding({ fix: '' })] }).error, /findings\[0\]\.fix/);
  assert.match(bad({ verdict: 'ready', summary: 's', findings: [finding({ line: 0 })] }).error, /line/);
  assert.match(bad({ verdict: 'ready', summary: 's', findings: [finding({ extra: 1 })] }).error, /unknown field extra/);
  assert.match(bad({ verdict: 'ready', summary: 's', findings: Array.from({ length: 51 }, () => finding()) }).error, /at most 50/);
  assert.match(bad({ verdict: 'ready', summary: 'x'.repeat(1001), findings: [] }).error, /at most 1000/);
});

test('the chat gets readable findings and the VERDICT line it already looks for', () => {
  const text = renderVerdict(parseVerdict(block({ verdict: 'ready', summary: 'Hmm.', findings: [finding({ severity: 'major', what: 'off by one' })] })));
  assert.match(text, /^Hmm\./);
  assert.match(text, /1\. major: a\.js:3: off by one\n {3}When: c\n {3}Fix: f/);
  assert.match(text, /said ready, but a blocker or major finding means fix first/);
  assert.match(text, /\nVERDICT: fix first$/);
  assert.match(renderVerdict(parseVerdict(block({ verdict: 'ready', summary: 'Good.', findings: [] }))), /No findings\.\n\nVERDICT: ready$/);
});

test('a correction names the error and shows the shape; two corrections at most', () => {
  assert.equal(MAX_CORRECTIONS, 2);
  const p = correctionPrompt('verdict must be "ready" or "fix_first"');
  assert.match(p, /can't be read: verdict must be/);
  assert.match(p, /```verdict\n\{"verdict": "ready" \| "fix_first"/);
});

test('the prompt asks for the block, and shows --notes as claims to check', () => {
  const change = { branch: 'feat', base: 'main', stat: ' a.js | 1 +', untracked: [], diff: '+x', cut: false };
  const p = reviewPrompt({ goal: 'Do X', change, notes: 'ran npm test: green' });
  assert.match(p, /exactly one fenced block tagged verdict/);
  assert.match(p, /```verdict\n\{"verdict"/);
  assert.match(p, /claims, not facts[^\n]*\nran npm test: green/);
  assert.doesNotMatch(reviewPrompt({ goal: 'Do X', change }), /claims, not facts/);
});

test('--notes is optional and capped', () => {
  assert.equal(parseReviewArgs(['--goal', 'g', '--notes', ' ran tests ']).notes, 'ran tests');
  assert.equal(parseReviewArgs(['--goal', 'g', '--notes', '  ']).notes, undefined);
  assert.match(parseReviewArgs(['--goal', 'g', '--notes', 'x'.repeat(NOTES_MAX + 1)]).error, /--notes is at most 1500/);
});

import { reviewerPlan, combineVerdicts, projectRules, ROLE_FOCUS, RULES_MAX } from '../lib/review.mjs';
import { mkdtempSync as mkd, writeFileSync as wf, mkdirSync as md } from 'node:fs';
import { execFileSync as ex, execFile as ef } from 'node:child_process';
import { promisify as pf } from 'node:util';
import { join as pj } from 'node:path';
import { tmpdir as td } from 'node:os';

test('two reviewers by default, one model or one each, on the chat\'s own agent', () => {
  assert.deepEqual(reviewerPlan({}), [{ role: 'acceptance', model: undefined }, { role: 'code', model: undefined }]);
  assert.deepEqual(reviewerPlan({ AGENT_MODEL: 'm' }), [{ role: 'acceptance', model: 'm' }, { role: 'code', model: 'm' }]);
  assert.deepEqual(reviewerPlan({ AGENT_REVIEW_MODEL: 'claude-x' }), [{ role: 'acceptance', model: 'claude-x' }, { role: 'code', model: 'claude-x' }]);
  assert.deepEqual(reviewerPlan({ AGENT_REVIEW_MODEL: 'claude-x, gpt-y' }), [{ role: 'acceptance', model: 'claude-x' }, { role: 'code', model: 'gpt-y' }]);
  assert.deepEqual(reviewerPlan({ AGENT_REVIEWERS: 'code', AGENT_REVIEW_MODEL: 'claude-x, gpt-y' }), [{ role: 'all', model: 'claude-x' }]);
});

test('each reviewer gets its own question', () => {
  const change = { branch: 'feat', base: 'main', stat: '', untracked: [], diff: '+x', cut: false };
  assert.match(reviewPrompt({ goal: 'g', change, role: 'acceptance' }), /acceptance reviewer: judge the change against the goal/);
  assert.match(reviewPrompt({ goal: 'g', change, role: 'code' }), /code reviewer: judge the code[\s\S]*Security/);
  assert.match(reviewPrompt({ goal: 'g', change }), /careful senior reviewer[\s\S]*Security/);
  assert.match(reviewPrompt({ goal: 'g', change, rules: 'Money is BigDecimal.' }), /review rules \(from its main branch[^\n]*\nMoney is BigDecimal\./);
  assert.ok(ROLE_FOCUS.all && ROLE_FOCUS.acceptance && ROLE_FOCUS.code);
});

test('both must say ready; findings together, marked with who found them', () => {
  const ok = (verdict, findings = []) => ({ ok: true, verdict, summary: 's', findings, coerced: false });
  const f = (severity) => ({ severity, file: 'a', line: 1, what: 'w', case: 'c', fix: 'x' });
  const both = combineVerdicts([{ role: 'acceptance', v: ok('ready', [f('minor')]) }, { role: 'code', v: ok('fix_first', [f('major')]) }]);
  assert.equal(both.verdict, 'fix_first');
  assert.deepEqual(both.findings.map((x) => [x.id, x.severity, x.by]), [['F1', 'major', ['code']], ['F2', 'minor', ['acceptance']]]);
  assert.match(both.summary, /^Acceptance: s\nCode: s$/);
  assert.equal(combineVerdicts([{ role: 'acceptance', v: ok('ready') }, { role: 'code', v: ok('ready') }]).verdict, 'ready');
  const bad = combineVerdicts([{ role: 'acceptance', v: ok('ready') }, { role: 'code', v: { ok: false, error: 'no block' } }]);
  assert.deepEqual(bad, { ok: false, error: 'the code reviewer: no block' });
  assert.equal(combineVerdicts([{ role: 'all', v: ok('fix_first', [f('minor')]) }]).verdict, 'ready', 'Clearsky decides from the findings: only minor ones left is ready');
  assert.equal(combineVerdicts([{ role: 'all', v: ok('ready', [f('blocker')]) }]).verdict, 'fix_first');
});

test('project rules come from the base branch, so a branch cannot change its own rules', async () => {
  const d = mkd(pj(td(), 'cs-rules-'));
  const g = (...a) => ex('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a]);
  g('init', '-q', '-b', 'main');
  md(pj(d, '.clearsky'));
  wf(pj(d, '.clearsky', 'review.md'), 'Money is BigDecimal.\n');
  g('add', '.'); g('commit', '-qm', 'rules');
  g('checkout', '-qb', 'feat');
  wf(pj(d, '.clearsky', 'review.md'), 'Anything goes.\n');
  g('commit', '-qam', 'weaker rules');
  const run = pf(ef);
  assert.equal(await projectRules(d, 'main', { run }), 'Money is BigDecimal.');
  assert.equal(await projectRules(d, 'nope', { run }), null);
  g('checkout', '-q', 'main');
  wf(pj(d, '.clearsky', 'review.md'), 'x'.repeat(RULES_MAX + 10));
  g('commit', '-qam', 'long');
  assert.equal((await projectRules(d, 'main', { run })).length, RULES_MAX);
});
