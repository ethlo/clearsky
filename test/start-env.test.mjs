// A refreshed gh login reaches new chats and a restarted Clearsky: GH_TOKEN that Clearsky put in
// its own environment for the sandbox must not stand in for gh's login (lib/start-env.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { ghEnv, restartEnv } from '../lib/start-env.mjs';

test('ghEnv drops the GH_TOKEN Clearsky set, keeps one you started with', () => {
  const now = { PATH: '/bin', GH_TOKEN: 'old', COPILOT_GITHUB_TOKEN: 'old', GITHUB_TOKEN: 'setting' };
  const mine = ghEnv(now, { PATH: '/bin' });
  assert.equal(mine.GH_TOKEN, undefined);
  assert.equal(mine.COPILOT_GITHUB_TOKEN, undefined);
  assert.equal(mine.GITHUB_TOKEN, 'setting');
  assert.equal(mine.PATH, '/bin');
  assert.equal(ghEnv(now, { GH_TOKEN: 'yours' }).GH_TOKEN, 'yours');
  assert.equal(now.GH_TOKEN, 'old', 'the environment itself is left as it is');
});

test('restartEnv is the start environment, not the current one', () => {
  const env = restartEnv({ CLEARSKY_STARTED_BY: 'restart' }, { PATH: '/bin', AGENT_SANDBOX: 'srt' });
  assert.deepEqual(env, { PATH: '/bin', AGENT_SANDBOX: 'srt', CLEARSKY_STARTED_BY: 'restart' });
});

// gh itself answers `gh auth token` with GH_TOKEN when it is set: a stand-in gh that does the same.
test('gh asked with ghEnv answers with its own login', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'clearsky-gh-'));
  writeFileSync(join(dir, 'gh'), '#!/bin/sh\necho "${GH_TOKEN:-refreshed}"\n');
  chmodSync(join(dir, 'gh'), 0o755);
  const env = { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, GH_TOKEN: 'old' };
  const ask = (e) => execFileSync('gh', ['auth', 'token'], { env: e, encoding: 'utf8' }).trim();
  assert.equal(ask(env), 'old');
  assert.equal(ask(ghEnv(env, {})), 'refreshed');
});
