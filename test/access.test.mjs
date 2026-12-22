import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { spawn } from 'node:child_process';
import { request } from 'node:http';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { accessConfig, checkToken, teamKeys, accessGate } from '../lib/access.mjs';
import { waitUp } from '../lib/demo.mjs';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (claims, { kid = 'k1', key = privateKey, alg = 'RS256' } = {}) => {
  const head = enc({ alg, kid, typ: 'JWT' }), body = enc(claims);
  return `${head}.${body}.${sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url')}`;
};
const cfg = accessConfig({ CLEARSKY_ALLOWED_HOSTS: 'Clearsky.Example.com', CLEARSKY_CF_ACCESS_TEAM: 'https://acme.cloudflareaccess.com', CLEARSKY_CF_ACCESS_AUD: 'aud1', CLEARSKY_CF_ACCESS_EMAIL: 'me@example.com' });
const now = Date.now();
const good = { iss: 'https://acme.cloudflareaccess.com', aud: ['aud1'], email: 'Me@example.com', exp: now / 1000 + 600, nbf: now / 1000 - 10 };
const keys = async (kid) => (kid === 'k1' ? publicKey : null);

test('the settings: hosts, team and AUD tag', () => {
  assert.deepEqual(cfg.hosts, ['clearsky.example.com']);
  assert.deepEqual(cfg.access, { team: 'acme', aud: 'aud1', issuer: 'https://acme.cloudflareaccess.com', emails: ['me@example.com'] });
  assert.equal(accessConfig({ CLEARSKY_CF_ACCESS_TEAM: 'acme' }).access, null, 'no AUD tag, no Access check');
  assert.deepEqual(accessConfig({}), { hosts: [], access: null });
});

test('only a token Access signed, for this team, application and email, gets in', async () => {
  assert.deepEqual(await checkToken(jwt(good), cfg.access, keys, now), { ok: true, email: 'me@example.com' });
  const why = async (claims, opts) => (await checkToken(jwt(claims, opts), cfg.access, keys, now)).why;
  assert.equal(await why(good, { key: other.privateKey }), 'bad signature');
  assert.equal(await why(good, { kid: 'k9' }), 'unknown signing key');
  assert.equal(await why(good, { alg: 'HS256' }), 'unexpected algorithm HS256');
  assert.equal(await why({ ...good, iss: 'https://evil.cloudflareaccess.com' }), 'another team\'s token');
  assert.equal(await why({ ...good, aud: ['other'] }), 'another application\'s token');
  assert.equal(await why({ ...good, exp: now / 1000 - 120 }), 'expired token');
  assert.equal(await why({ ...good, exp: undefined }), 'expired token');
  assert.equal(await why({ ...good, nbf: now / 1000 + 600 }), 'token not valid yet');
  assert.equal(await why({ ...good, email: 'you@example.com' }), 'you@example.com isn\'t allowed');
  assert.equal((await checkToken('', cfg.access, keys, now)).why, 'no Access token');
  assert.equal((await checkToken('a.b.c', cfg.access, keys, now)).why, 'unreadable token');
  assert.ok((await checkToken(jwt({ ...good, email: 'you@example.com' }), { ...cfg.access, emails: [] }, keys, now)).ok, 'no email list: whoever Access let in');
});

test('the team\'s keys are fetched once, and again for a new key, at most once a minute', async () => {
  let t = 0, calls = 0;
  const jwk = publicKey.export({ format: 'jwk' });
  const get = async (url) => { calls++; assert.equal(url, 'https://acme.cloudflareaccess.com/cdn-cgi/access/certs'); return { ok: true, json: async () => ({ keys: [{ ...jwk, kid: 'k1' }] }) }; };
  const key = teamKeys('https://acme.cloudflareaccess.com', { fetch: get, now: () => t });
  t = 100_000;
  assert.ok(await key('k1'));
  assert.ok(await key('k1'));
  assert.equal(calls, 1);
  assert.equal(await key('k2'), null);
  assert.equal(calls, 1, 'not again within the minute');
  t += 61_000;
  assert.equal(await key('k2'), null);
  assert.equal(calls, 2, 'a key it doesn\'t know: fetched again');
});

test('the gate: this machine as before, outside names only with a good token, webhooks by their own secret', async () => {
  const gate = accessGate(cfg, { key: keys });
  const req = (token) => ({ headers: token ? { 'cf-access-jwt-assertion': token } : {} });
  assert.equal(await gate(req(), '/api/settings', { loopback: true }), null);
  assert.match((await gate(req(), '/api/settings', { loopback: false })).error, /no Access token/);
  assert.equal(await gate(req(jwt(good)), '/api/settings', { loopback: false }), null);
  assert.equal(await gate(req(), '/hooks/grafana/abc', { loopback: false }), null);
  const open = accessGate(accessConfig({ CLEARSKY_ALLOWED_HOSTS: 'x.example.com' }));
  assert.match((await open(req(), '/', { loopback: false })).error, /only behind Cloudflare Access/, 'a tunnel without Access fails closed');
});

test('the server: another name is answered only through Access', async () => {
  const bin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'clearsky.mjs');
  const port = 17700 + Math.floor(Math.random() * 200);
  const env = { ...process.env, CLEARSKY_ALLOWED_HOSTS: 'clearsky.example.com', CLEARSKY_CF_ACCESS_TEAM: 'acme', CLEARSKY_CF_ACCESS_AUD: 'aud1' };
  delete env.CLEARSKY_DEMO_HOME;
  const child = spawn(process.execPath, [bin, 'try', '--no-open', '--port', String(port)], { env, stdio: 'ignore' });
  const get = (path, host, headers = {}) => new Promise((ok, fail) => {
    request({ host: '127.0.0.1', port, path, headers: { host, ...headers } }, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => ok({ status: res.statusCode, body: b })); }).on('error', fail).end();
  });
  try {
    assert.ok(await waitUp(port, 20_000), 'the demo is up');
    assert.equal((await get('/api/team', `127.0.0.1:${port}`)).status, 200, 'this machine needs no token');
    const r = await get('/api/team', 'clearsky.example.com');
    assert.equal(r.status, 403);
    assert.match(r.body, /no Access token/);
    assert.equal((await get('/', 'clearsky.example.com', { 'cf-access-jwt-assertion': 'x.y.z' })).status, 403, 'not even the page');
    assert.equal((await get('/hooks/nope', 'clearsky.example.com')).status, 404, 'webhooks pass the gate (their routes check their own secret)');
    assert.equal((await get('/api/team', 'evil.example.com')).status, 421, 'any other name: wrong host');
  } finally {
    const csrf = (await fetch(`http://127.0.0.1:${port}/`).then((x) => x.text()).catch(() => '')).match(/name="csrf" content="(\w+)"/)?.[1];
    await fetch(`http://127.0.0.1:${port}/api/demo/stop`, { method: 'POST', headers: { 'x-clearsky-token': csrf || '', 'content-type': 'application/json' }, body: '{}' }).catch(() => {});
    await new Promise((ok) => { setTimeout(ok, 1000); });
    child.kill();
  }
});
