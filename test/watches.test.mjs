import { test } from 'node:test';
import assert from 'node:assert/strict';
import { availableChecks, cleanWatch, approvalKey, approved, cleanResult, decide, watchPrompt, COOLDOWN_DEFAULT } from '../lib/watches.mjs';
import { Ledger } from '../lib/ledger.mjs';
import { parseManifest } from '../lib/plugins.mjs';

const plugin = {
  name: 'grafana', label: 'Grafana',
  pluginManifest: { checks: [{ name: 'new-log-kinds', label: 'New kinds of log lines' }, { name: 'gone', label: 'Not in the code' }] },
  checks: { 'new-log-kinds': { onlyNew: true, run: async () => ({}), params: (e) => [{ key: 'env', label: 'Environment', required: true, choices: e.envs }, { key: 'query', label: 'Query', required: true }, { key: 'window', label: 'Window' }] } },
};
const offered = availableChecks([plugin], () => ({ envs: ['test', 'prod'] }));

test('checks offered: from the manifest and the code together', () => {
  assert.deepEqual(offered.map((c) => c.id), ['grafana:new-log-kinds']);
  assert.deepEqual(offered[0].params[0].choices, ['test', 'prod']);
  assert.equal(offered[0].onlyNew, true);
});

test('a watch from the page is checked', () => {
  assert.deepEqual(cleanWatch(null, offered), { watch: null });
  assert.match(cleanWatch({ check: 'x:y' }, offered).error, /no check/);
  assert.match(cleanWatch({ check: 'grafana:new-log-kinds', params: { env: 'test' } }, offered).error, /Query/);
  assert.match(cleanWatch({ check: 'grafana:new-log-kinds', params: { env: 'stage', query: 'q' } }, offered).error, /one of test, prod/);
  const { watch } = cleanWatch({ check: 'grafana:new-log-kinds', params: { env: 'test', query: ' {app="api"} ', extra: 'x' }, then: 'bogus', cooldownMinutes: '-5' }, offered);
  assert.deepEqual(watch, { check: 'grafana:new-log-kinds', params: { env: 'test', query: '{app="api"}' }, onlyNew: true, then: 'chat', cooldownMinutes: 0, chatsPerDay: 4 });
  assert.equal(cleanWatch({ check: 'grafana:new-log-kinds', params: { env: 'test', query: 'q' }, onlyNew: false, then: 'notify' }, offered).watch.then, 'notify');
});

test('an approval covers exactly that check', () => {
  const w = { check: 'grafana:metric', params: { env: 'prod', query: 'up' } };
  const s = { watch: w, approvedKey: approvalKey(w) };
  assert.equal(approved(s), true);
  assert.equal(approvalKey({ ...w, params: { query: 'up', env: 'prod' } }), s.approvedKey); // order doesn't matter
  assert.equal(approved({ ...s, watch: { ...w, params: { env: 'prod', query: 'up or 1' } } }), false);
  assert.equal(approved({ ...s, watch: { ...w, params: { env: 'test', query: 'up' } } }), false);
  assert.equal(approved({ watch: w }), false);
});

test('only new: fires on kinds this watch has not seen', () => {
  const l = new Ledger(':memory:', { now: () => 0 });
  const r1 = cleanResult({ tripped: true, items: [{ key: 'a', text: 'A' }, { key: 'b', text: 'B' }] });
  const d1 = decide(r1, { onlyNew: true, fresh: l.markSeen('w', ['a', 'b'], 0) });
  assert.equal(d1.fire, true);
  assert.equal(d1.items.length, 2);
  const d2 = decide(r1, { onlyNew: true, fresh: l.markSeen('w', ['a', 'b'], 60_000) });
  assert.deepEqual([d2.fire, d2.why], [false, 'nothing new']);
  const r3 = cleanResult({ tripped: true, items: [{ key: 'a', text: 'A' }, { key: 'c', text: 'C' }] });
  const d3 = decide(r3, { onlyNew: true, fresh: l.markSeen('w', ['a', 'c'], 120_000) });
  assert.deepEqual(d3.items.map((i) => i.key), ['c']);
  // Forgotten after 7 days: new again.
  assert.deepEqual(l.markSeen('w', ['a'], 8 * 86400e3), ['a']);
});

test('over a limit: fires, then the same finding waits out its cooldown', () => {
  const r = cleanResult({ tripped: true, summary: '12 lines', items: [{ key: 'x', text: 'X' }] });
  assert.equal(decide(cleanResult({ tripped: false }), {}).fire, false);
  const d = decide(r, { now: 0 });
  assert.equal(d.fire, true);
  const last = { at: new Date(0).toISOString(), detail: { fingerprint: d.fingerprint } };
  assert.deepEqual(decide(r, { last, now: 10 * 60_000 }).why, 'same as last time');
  assert.equal(decide(r, { last, now: (COOLDOWN_DEFAULT + 1) * 60_000 }).fire, true);
  assert.equal(decide(cleanResult({ tripped: true, items: [{ key: 'y' }] }), { last, now: 60_000 }).fire, true); // something else
});

test('results are cut to size, and the prompt carries the evidence', () => {
  const r = cleanResult({ tripped: 1, summary: 'x'.repeat(900), items: [...Array(600)].map((_, i) => ({ key: `k${i}`, text: 'y'.repeat(2000) })) });
  assert.equal(r.items.length, 500);
  assert.equal(r.items[0].text.length, 1000);
  assert.equal(r.summary.length, 400);
  const p = watchPrompt({ name: 'API errors', prompt: 'Find the cause.' }, { pluginLabel: 'Grafana', label: 'New kinds of log lines' }, r, r.items.slice(0, 2), new Date('2026-12-22T10:00:00Z'));
  assert.match(p, /watch \("API errors"\) at 2026-12-22 10:00 UTC/);
  assert.match(p, /Grafana: New kinds of log lines, found this/);
  assert.match(p, /Find the cause\.$/);
});

test('a manifest with checks runs inside', () => {
  const base = { name: 'gg', checks: [{ name: 'new-log-kinds', label: 'New kinds' }] };
  assert.throws(() => parseManifest(base), /checks read as you/);
  assert.deepEqual(parseManifest({ ...base, outside: 'holds your login' }).checks, [{ name: 'new-log-kinds', label: 'New kinds', about: '' }]);
  assert.throws(() => parseManifest({ ...base, outside: 'x', checks: [{ name: 'Bad Name', label: 'x' }] }), /checks must be/);
});
