import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { changeOf, reviewPrompt } from '../lib/review.mjs';

const repo = () => {
  const d = mkdtempSync(join(tmpdir(), 'cs-change-'));
  const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a]).toString();
  const origin = join(d, 'origin'), work = join(d, 'work'), other = join(d, 'other');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, work]);
  writeFileSync(join(work, 'a.txt'), 'one\n');
  g(work, 'add', '.'); g(work, 'commit', '-qm', 'base'); g(work, 'push', '-q', 'origin', 'main');
  return { d, g, origin, work, other };
};

test('every new file is in the diff, not only the first 50', async () => {
  const { work } = repo();
  for (let i = 0; i < 60; i++) writeFileSync(join(work, `n${String(i).padStart(2, '0')}.txt`), `file ${i}\n`);
  const c = await changeOf(work, 'main');
  assert.equal(c.untracked.length, 60);
  assert.match(c.diff, /\+file 59/);
  assert.equal(c.cut, false);
});

test('new files past the size limit are cut and named, never dropped silently', async () => {
  const { work } = repo();
  for (let i = 0; i < 5; i++) writeFileSync(join(work, `n${i}.txt`), 'x'.repeat(1000));
  const c = await changeOf(work, 'main', { maxChars: 2500 });
  assert.equal(c.cut, true);
  assert.equal(c.diff.length, 2500);
  assert.match(reviewPrompt({ goal: 'g', change: c }), /New files not yet added to git[^\n]*n4\.txt[\s\S]*cut short/);
});

test('the base is fetched first, so work merged meanwhile is not counted as this change', async () => {
  const { g, origin, work, other } = repo();
  g(work, 'checkout', '-qb', 'feat');
  writeFileSync(join(work, 'feat.txt'), 'mine\n');
  g(work, 'add', '.'); g(work, 'commit', '-qm', 'feat');
  // Someone else merges to main, and this branch is rebased onto it without fetching through origin/main.
  execFileSync('git', ['clone', '-q', origin, other]);
  writeFileSync(join(other, 'theirs.txt'), 'theirs\n');
  g(other, 'add', '.'); g(other, 'commit', '-qm', 'theirs'); g(other, 'push', '-q', 'origin', 'main');
  g(work, 'pull', '-q', '--rebase', origin, 'main');
  const c = await changeOf(work, 'main');
  assert.equal(c.fetched, true);
  assert.doesNotMatch(c.diff, /theirs/);
  assert.match(c.diff, /\+mine/);
});

test('without a reachable origin the local copy is used, and the reviewer is told', async () => {
  const { g, work } = repo();
  g(work, 'remote', 'set-url', 'origin', '/nonexistent/repo');
  writeFileSync(join(work, 'a.txt'), 'two\n');
  const c = await changeOf(work, 'main');
  assert.equal(c.fetched, false);
  assert.match(c.diff, /\+two/);
  assert.match(reviewPrompt({ goal: 'g', change: c }), /main couldn't be fetched just now/);
});
