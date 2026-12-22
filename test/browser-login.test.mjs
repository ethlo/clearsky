import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loginProfile } from '../lib/browser-login.mjs';

test('a login\'s browser profile is made in your home, private, not in /tmp', () => {
  const home = mkdtempSync(join(tmpdir(), 'clearsky-home-'));
  const p = loginProfile(home);
  assert.ok(p.startsWith(join(home, '.cache', 'clearsky', 'logins', 'login-')));
  assert.equal(statSync(p).mode & 0o777, 0o700);
  assert.equal(statSync(join(home, '.cache', 'clearsky', 'logins')).mode & 0o777, 0o700);
});
