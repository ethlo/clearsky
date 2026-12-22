import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildsWhere, buildsHint } from '../bin/clearsky.mjs';
import { validate } from '../lib/settings.mjs';

test('builds go to the chat\'s VM unless Settings say sandbox or there is no VM', () => {
  assert.equal(buildsWhere('', true), 'vm');
  assert.equal(buildsWhere(undefined, true), 'vm');
  assert.equal(buildsWhere('sandbox', true), 'sandbox');
  assert.equal(buildsWhere('', false), 'sandbox');
});

test('the chat is told where its builds run', () => {
  const vm = buildsHint('vm'), sb = buildsHint('sandbox');
  assert.match(vm, /Run every build and test in this chat's VM, never directly in the sandbox/);
  assert.match(vm, /bg vm <command>/);
  assert.doesNotMatch(vm, /always run them normally first/);
  assert.match(sb, /always run them normally\s+first, and use `vm` only after/);
});

test('Run builds in takes vm or sandbox', () => {
  assert.equal(validate({ AGENT_BUILDS: 'sandbox' }).AGENT_BUILDS, 'sandbox');
  assert.throws(() => validate({ AGENT_BUILDS: 'laptop' }), /vm or sandbox/);
});

test('a command in the VM\'s own checkout keeps its VM, also through a link; another folder moves it', async () => {
  const { within } = await import('../bin/clearsky.mjs');
  const links = { '/home/me/dev': '/data/dev' };
  const resolve = (p) => Object.entries(links).reduce((x, [from, to]) => (x === from || x.startsWith(`${from}/`) ? to + x.slice(from.length) : x), p);
  assert.ok(within('/data/dev/repo', '/data/dev/repo'));
  assert.ok(within('/home/me/dev/repo/mod/', '/data/dev/repo', resolve));
  assert.ok(!within('/data/dev/repo2', '/data/dev/repo', resolve));
  assert.ok(!within('/data/dev', '/data/dev/repo', resolve));
});

test('a folder that isn\'t there is compared without its `..`', async () => {
  const { within } = await import('../bin/clearsky.mjs');
  assert.ok(!within('/nowhere/dev/repo/../..', '/nowhere/dev/repo'));
  assert.ok(within('/nowhere/dev/repo/sub/../mod', '/nowhere/dev/repo'));
});

test('Your containers takes docker or podman', () => {
  assert.equal(validate({ AGENT_HOST_CONTAINERS: 'podman' }).AGENT_HOST_CONTAINERS, 'podman');
  assert.throws(() => validate({ AGENT_HOST_CONTAINERS: 'lxc' }), /docker or podman/);
});
