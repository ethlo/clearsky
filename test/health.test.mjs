import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lagMonitor, errorBudget, healthReport, sdNotify, watchdogEvery, LAG_LIMIT_MS, TICK_LIMIT_MS } from '../lib/health.mjs';

test('event-loop lag: the worst of the last minute', () => {
  let tick, t = 0;
  const m = lagMonitor({ now: () => t, setTimer: (fn) => { tick = fn; return null; } });
  t = 1000; tick(); assert.equal(m.lagMs, 0);
  t = 8000; tick(); assert.equal(m.lagMs, 6000); // a timer due after 1 s ran after 7
  t = 9000; tick(); assert.equal(m.lagMs, 6000);
  t = 70_000; tick(); assert.equal(m.lagMs, 60_000); // and that long gap is the worst now
  t = 71_000; tick(); t = 140_000; tick(); t = 141_000; tick();
  assert.ok(m.samples.every(([at]) => 141_000 - at <= 60_000));
});

test('unexpected errors: too many in the window says so', () => {
  const b = errorBudget({ limit: 3, windowMs: 1000 });
  assert.equal(b.add(0), false);
  assert.equal(b.add(100), false);
  assert.equal(b.add(2000), false); // the first two are old now
  assert.equal(b.add(2100), false);
  assert.equal(b.add(2200), true);
  assert.equal(b.recent(2200), 3);
  assert.equal(b.total, 5);
});

test('the report', () => {
  const start = 0;
  assert.deepEqual(healthReport({ startedAt: start, now: 60_000 }).problems, []);
  assert.equal(healthReport({ startedAt: start, now: 60_000 }).ok, true);
  assert.match(healthReport({ startedAt: start, lagMs: LAG_LIMIT_MS + 1, now: 1 }).problems[0], /blocked/);
  assert.match(healthReport({ startedAt: start, tickAt: 1000, now: 1000 + TICK_LIMIT_MS + 1 }).problems[0], /scheduler/);
  assert.match(healthReport({ startedAt: start, now: TICK_LIMIT_MS + 1 }).problems[0], /scheduler/); // never ticked at all
  assert.match(healthReport({ startedAt: start, recentErrors: 4, now: 1 }).problems[0], /unexpected/);
  assert.deepEqual(healthReport({ startedAt: start, stopping: true, now: 1 }).problems, ['stopping']);
  assert.equal(healthReport({ startedAt: 0, now: 90_000 }).uptimeS, 90);
});

test('systemd: notify only when asked, and the watchdog at half its time', () => {
  const calls = [];
  const run = (cmd, args) => calls.push([cmd, ...args]);
  assert.equal(sdNotify('READY=1', { env: {}, run }), false);
  assert.equal(sdNotify('WATCHDOG=1', { env: { NOTIFY_SOCKET: '/run/x' }, pid: 42, run }), true);
  assert.deepEqual(calls, [['systemd-notify', '--pid=42', 'WATCHDOG=1']]);
  assert.equal(watchdogEvery({}), null);
  assert.equal(watchdogEvery({ WATCHDOG_USEC: '120000000' }), 60_000);
  assert.equal(watchdogEvery({ WATCHDOG_USEC: 'x' }), null);
});
