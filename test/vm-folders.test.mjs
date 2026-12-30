import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VmImage, ChatVm } from '../lib/vm.mjs';
import { vmFolder } from '../lib/app/chat-builds.mjs';

const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });

// A repository and a second worktree of it, side by side, as a chat working on two branches has.
function repoWithWorktree() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vm-folders-')));
  const main = join(dir, 'app'), other = join(dir, 'app-feature');
  mkdirSync(join(main, 'src'), { recursive: true });
  writeFileSync(join(main, 'src', 'a.txt'), 'a');
  git(main, 'init', '-q'); git(main, 'add', '.'); git(main, 'commit', '-qm', 'one');
  git(main, 'worktree', 'add', '-q', '-b', 'feature', other);
  return { dir, main, other };
}

test('a command in another worktree of the chat uses that checkout in the same VM', () => {
  const { dir, main, other } = repoWithWorktree();
  assert.equal(vmFolder(join(main, 'src'), [dir]), main);
  // The VM already has the first checkout: the second is a folder of its own, not a new VM.
  assert.equal(vmFolder(join(other, 'src'), [dir], [main]), other);
  assert.equal(vmFolder(join(main, 'src'), [dir], [main, other]), main);
  // A subfolder copied on its own (no git there) keeps being used for what's in it.
  const plain = join(dir, 'plain', 'sub'); mkdirSync(plain, { recursive: true });
  assert.equal(vmFolder(plain, [dir], [join(dir, 'plain')]), join(dir, 'plain'));
  assert.equal(vmFolder(plain, [dir]), plain);
  // A checkout outside the chat's folders isn't taken in whole: only the folder the chat has.
  assert.equal(vmFolder(join(main, 'src'), [join(main, 'src')]), join(main, 'src'));
});

test('each folder is copied into the one VM on its first command there, and back after each', async () => {
  const { dir, main, other } = repoWithWorktree();
  // Stand-ins for ssh and rsync that note how they were called.
  const bin = join(dir, 'bin'); mkdirSync(bin);
  const calls = join(dir, 'calls.log');
  for (const name of ['ssh', 'rsync']) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> ${JSON.stringify(calls)}\nexit 0\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}:${PATH}`;
  try {
    const image = new VmImage({ dir: join(dir, 'img') });
    const vm = new ChatVm({ id: 'f1', cwd: main, image, proxy: { port: 1, url: 'http://' } });
    Object.assign(vm, { state: 'running', copy: true, sshPort: 2222, start: async () => {}, copyImages: async () => {}, refresh: () => {} });
    const seen = [];
    const go = async (folder) => { const err = []; const code = await vm.exec(['true'], join(folder, 'src'), () => {}, (d) => err.push(d), { folder }); seen.push(code); return err.join(''); };
    await go(main);
    await go(other);
    await go(main);
    assert.deepEqual(seen, [0, 0, 0]);
    assert.equal(vm.state, 'running');
    assert.deepEqual([...vm.folders.keys()], [main, other]);
    const log = readFileSync(calls, 'utf8').split('\n');
    const ins = log.filter((l) => l.startsWith('rsync') && l.includes('--delete') && !l.includes('--dry-run'));
    assert.equal(ins.length, 3);
    assert.ok(ins[0].includes(`${main}/ `) && ins[1].includes(`${other}/ `) && ins[2].includes(`${main}/ `));
    // The folder is made in the VM once per folder, before its first copy.
    assert.equal(log.filter((l) => l.startsWith('ssh') && l.includes('mkdir -p') && l.includes(other)).length, 1);
    assert.ok(vm.events.some((e) => e.text.startsWith('Also copying') && e.text.includes('containers')));
    assert.ok(vm.view().shares.some((s) => s.includes('app-feature') && s.includes('copied in and back')));
    // Without rsync the VM holds only the folder it started in: another one is refused, not moved.
    vm.copy = false;
    const err = await go(other);
    assert.equal(seen.at(-1), 1);
    assert.match(err, /shares only/);
    assert.equal(vm.state, 'running');
  } finally { process.env.PATH = PATH; }
});
