import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { npmLogins, sandboxNpmrc, npmSandbox, nerfDart } from '../lib/npm.mjs';
import { npmExports } from '../lib/vm.mjs';
import { vmNpm } from '../bin/clearsky.mjs';
import { srtSettings } from '../lib/sandbox.mjs';

const RC = `registry=https://registry.npmjs.org/
@acme:registry=https://npm.acme.example/api/npm/npm/
//npm.acme.example/api/npm/npm/:_authToken=tok-123
//other.example/:username=alex
//other.example/:_password=${Buffer.from('s3cret').toString('base64')}
//basic.example:8443/repo/:_auth="YWxleDpwdw=="
//env.example/:_authToken=\${MY_NPM_TOKEN}
//unset.example/:_authToken=\${NOT_SET_HERE}
save-exact=true
`;

test('the logins in an .npmrc, per registry, as they go in the header', () => {
  const { logins, skipped } = npmLogins(RC, { MY_NPM_TOKEN: 'from-env' });
  assert.deepEqual(logins.map((l) => [l.dart, l.host, l.kind, l.value]), [
    ['//npm.acme.example/api/npm/npm/', 'npm.acme.example', 'token', 'tok-123'],
    ['//other.example/', 'other.example', 'basic', Buffer.from('alex:s3cret').toString('base64')],
    ['//basic.example:8443/repo/', 'basic.example', 'basic', 'YWxleDpwdw=='],
    ['//env.example/', 'env.example', 'token', 'from-env'],
  ]);
  assert.deepEqual(skipped, ['unset.example']);
});

test('an old-style login with no registry in its key is for the default registry', () => {
  const { logins } = npmLogins('registry=https://npm.acme.example/repo\n_authToken=t\n', {});
  assert.deepEqual(logins.map((l) => [l.dart, l.kind]), [['//npm.acme.example/repo/', 'token']]);
  assert.equal(nerfDart('https://npm.acme.example'), '//npm.acme.example/');
});

test('the copy keeps your registries and settings, and has variables instead of logins', () => {
  const { logins } = npmLogins(RC, { MY_NPM_TOKEN: 'from-env' });
  const out = sandboxNpmrc(RC, logins.map((l, i) => ({ ...l, env: `CLEARSKY_NPM_${i}` })));
  for (const secret of ['tok-123', 'alex', 'YWxleDpwdw', 'from-env', 'MY_NPM_TOKEN', 'NOT_SET_HERE', '_password']) assert.ok(!out.includes(secret), secret);
  assert.match(out, /^@acme:registry=https:\/\/npm\.acme\.example\/api\/npm\/npm\/$/m);
  assert.match(out, /^save-exact=true$/m);
  assert.match(out, /^\/\/npm\.acme\.example\/api\/npm\/npm\/:_authToken=\$\{CLEARSKY_NPM_0\}$/m);
  assert.match(out, /^\/\/other\.example\/:_auth=\$\{CLEARSKY_NPM_1\}$/m);
});

test('the sandbox gets the copy; srt adds the login only for the registry host', () => {
  const home = mkdtempSync(join(tmpdir(), 'npm-'));
  writeFileSync(join(home, '.npmrc'), RC);
  const n = npmSandbox({ home, out: join(home, 'out'), env: { MY_NPM_TOKEN: 'from-env' } });
  assert.equal(n.env.CLEARSKY_NPM_0, 'tok-123');
  assert.ok(!readFileSync(n.npmrc, 'utf8').includes('tok-123'));
  assert.deepEqual(n.hosts, ['npm.acme.example', 'other.example', 'basic.example', 'env.example']);
  const ca = { cert: '/ca.pem', key: '/ca.key' };
  const r = srtSettings({ cwd: join(home, 'w'), home, npm: n, ca, exists: () => true });
  assert.ok(r.network.allowedDomains.includes('npm.acme.example'));
  assert.ok(!r.network.tlsTerminate.excludeDomains.includes('npm.acme.example'));
  assert.ok(r.network.tlsTerminate.excludeDomains.includes('registry.npmjs.org') || !r.network.allowedDomains.includes('registry.npmjs.org'));
  assert.deepEqual(r.credentials.envVars[0], { name: 'CLEARSKY_NPM_0', mode: 'mask', injectHosts: ['npm.acme.example'] });
  assert.equal(npmSandbox({ home: join(home, 'none'), out: join(home, 'out2') }), null);
});

test("the VM gets the copy with srt's stand-ins, and Node trusts Clearsky's CA", () => {
  const home = mkdtempSync(join(tmpdir(), 'npm-vm-'));
  writeFileSync(join(home, '.npmrc'), '//a.example/:_authToken=x\n//b.example/:_authToken=y\n');
  const n = npmSandbox({ home, out: join(home, 'out'), env: {} });
  const v = vmNpm(n, { masked: () => ({ CLEARSKY_NPM_0: 'fake_value_1' }) });
  assert.match(v.rc, /a\.example\/:_authToken=\$\{CLEARSKY_NPM_0\}/);
  assert.ok(!v.rc.includes('CLEARSKY_NPM_1'), 'a login without a stand-in is left out');
  const e = npmExports({ env: v.env, ca: true });
  assert.match(e, / CLEARSKY_NPM_0='fake_value_1'/);
  assert.match(e, /NODE_EXTRA_CA_CERTS=\/usr\/local\/share\/ca-certificates\/clearsky-sandbox\.crt/);
  assert.ok(!e.includes('CLEARSKY_NPM_DOCKER'));
  const d = npmExports({ env: v.env, ca: true, rc: true });
  assert.match(d, /CLEARSKY_NPM_DOCKER='-v \/home\/\w+\/\.npmrc:\/clearsky\/npmrc:ro -e NPM_CONFIG_USERCONFIG=\/clearsky\/npmrc -e CLEARSKY_NPM_0 -v \S+clearsky-sandbox\.crt:\/clearsky\/ca\.crt:ro -e NODE_EXTRA_CA_CERTS=\/clearsky\/ca\.crt'/);
  assert.equal(npmExports({}), '');
  assert.equal(vmNpm(null), null);
});

test('a login on a line npm cannot read (settings run together) never reaches the copy', () => {
  const rc = 'always-auth=true //npm.acme.example/repo/:_auth=c2VjcmV0 registry=https://npm.acme.example/repo/\n';
  const { logins } = npmLogins(rc, {});
  assert.deepEqual(logins, []);
  const out = sandboxNpmrc(rc, []);
  assert.ok(!out.includes('c2VjcmV0'));
  const home = mkdtempSync(join(tmpdir(), 'npm-one-'));
  writeFileSync(join(home, '.npmrc'), rc);
  const n = npmSandbox({ home, out: join(home, 'out'), env: {} });
  assert.equal(n.hidden, 1);
  assert.ok(!readFileSync(n.npmrc, 'utf8').includes('c2VjcmV0'));
});
