import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync, readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { branchRules, pickBranches, writeBranchFiles, reviewPrompt, disprovePrompt } from '../lib/review.mjs';
import { goalTicket, namedTickets } from '../lib/review-loop.mjs';

test('the rules name branches and paths; anything odd is left out', () => {
  const r = branchRules('Check callers.\n- Branches: `v3.0`, v2.22 release/*  ../x\nbranch paths: .github/ /etc ../up scripts/ci\nBranches: v3.0');
  assert.deepEqual(r.branches, ['v3.0', 'v2.22', 'release/*']);
  assert.deepEqual(r.paths, ['.github/', 'scripts/ci']);
  assert.deepEqual(branchRules(null), { branches: [], paths: [] });
});

test('a * picks matching branches, newest version first, capped', () => {
  const have = ['main', 'v2.18', 'v2.22', 'v3.0', 'v2.9', 'feature/x', 'v3.0/hotfix'];
  assert.deepEqual(pickBranches(['v*'], have), ['v3.0', 'v2.22', 'v2.18', 'v2.9']);
  assert.deepEqual(pickBranches(['v2.18', 'v*'], have, { max: 2 }), ['v2.18', 'v3.0']);
  assert.deepEqual(pickBranches(['nope', 'main'], have), ['main']);
});

const repo = () => {
  const d = mkdtempSync(join(tmpdir(), 'cs-branches-'));
  const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a]).toString();
  const origin = join(d, 'origin'), work = join(d, 'work');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, work]);
  writeFileSync(join(work, 'a.txt'), 'main\n');
  g(work, 'add', '.'); g(work, 'commit', '-qm', 'base'); g(work, 'push', '-q', 'origin', 'main');
  g(work, 'checkout', '-qb', 'v3.0');
  mkdirSync(join(work, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(work, '.github', 'workflows', 'main.v3.yml'), 'uses: ./.github/workflows/_template_workflow.yml\nref_branch: v3.0\n');
  writeFileSync(join(work, 'big.bin'), Buffer.alloc(2000, 1));
  symlinkSync('/etc/passwd', join(work, 'link'));
  g(work, 'add', '.'); g(work, 'commit', '-qm', 'v3'); g(work, 'push', '-q', 'origin', 'v3.0');
  g(work, 'checkout', '-q', 'main');
  // Only on origin: this clone never fetched it.
  const other = join(d, 'other');
  execFileSync('git', ['clone', '-q', origin, other]);
  g(other, 'checkout', '-qb', 'v2.22');
  writeFileSync(join(other, 'old.txt'), 'two\n');
  g(other, 'add', '.'); g(other, 'commit', '-qm', 'v2'); g(other, 'push', '-q', 'origin', 'v2.22');
  return { d, work };
};

test('named branches are copied as plain files, links left out, and missing ones said', async () => {
  const { d, work } = repo();
  const dir = join(d, 'copies');
  const { copies, missing } = await writeBranchFiles(work, { branches: ['v*', 'v9.9'], paths: [] }, dir);
  assert.deepEqual(copies.map((x) => x.branch), ['v3.0', 'v2.22']);
  assert.match(readFileSync(join(dir, 'v3.0', '.github', 'workflows', 'main.v3.yml'), 'utf8'), /ref_branch: v3.0/);
  assert.equal(readFileSync(join(dir, 'v3.0', 'big.bin')).length, 2000);
  assert.equal(existsSync(join(dir, 'v3.0', 'link')), false);
  assert.equal(readFileSync(join(dir, 'v2.22', 'old.txt'), 'utf8'), 'two\n');
  assert.deepEqual(missing, [{ branch: 'v9.9', why: 'origin has no such branch' }]);
});

test('paths narrow the copy, and a branch over the limits is named, not half copied', async () => {
  const { d, work } = repo();
  const narrow = await writeBranchFiles(work, { branches: ['v3.0', 'v2.22'], paths: ['.github/'] }, join(d, 'a'));
  assert.deepEqual(narrow.copies.map((x) => [x.branch, x.files]), [['v3.0', 1]]);
  assert.equal(existsSync(join(d, 'a', 'v3.0', 'a.txt')), false);
  assert.match(narrow.missing[0].why, /nothing under \.github\//);
  const big = await writeBranchFiles(work, { branches: ['v3.0'] }, join(d, 'b'), { maxBytes: 1000 });
  assert.equal(big.copies.length, 0);
  assert.match(big.missing[0].why, /too big.*Branch paths/);
});

test('the reviewers and the checker are told where each branch is, and what was not copied', () => {
  const change = { base: 'main', branch: 'feat', stat: '', untracked: [], diff: '' };
  const branches = { copies: [{ branch: 'v3.0', dir: '/tmp/r-branches/v3.0' }], missing: [{ branch: 'v2.18', why: 'origin has no such branch' }], paths: ['.github/'] };
  for (const p of [reviewPrompt({ goal: 'g', change, branches }), disprovePrompt({ goal: 'g', change, branches, findings: [] })]) {
    assert.match(p, /and in \/tmp\/r-branches\/v3\.0/);
    assert.match(p, /\/tmp\/r-branches\/v3\.0 is branch v3\.0 \(only \.github\/\)/);
    assert.match(p, /v2\.18 \(origin has no such branch\)/);
  }
  assert.doesNotMatch(reviewPrompt({ goal: 'g', change }), /other branches/);
});

test('a blank chat is reviewed against the first ticket you named, not one it created', () => {
  assert.deepEqual(namedTickets('Do ABC-12 (see https://x/browse/ABC-12) and owner/repo#7, not abc-1 or X-1a'), ['ABC-12', 'owner/repo#7']);
  assert.equal(goalTicket({ refs: ['pr:o/r#1', 'issue:XY-9'], named: ['ABC-12'] }), 'XY-9');
  assert.equal(goalTicket({ refs: [], named: ['ABC-12', 'ABC-13'] }), 'ABC-12');
  assert.equal(goalTicket({ refs: [], named: ['owner/repo#7', 'ABC-12'], tracker: 'github' }), 'owner/repo#7');
  assert.equal(goalTicket({}), null);
});
