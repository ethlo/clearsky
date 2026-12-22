import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger, STALE_MS } from '../lib/ledger.mjs';

const clock = (t = 1_000_000) => { const c = () => c.t; c.t = t; return c; };

test('a due time runs once, also from a second Clearsky', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'ledger-')), 'runs.db');
  const a = new Ledger(file, { pid: 1 }), b = new Ledger(file, { pid: 2 });
  const r = a.begin({ kind: 'schedule', triggerId: 's1', key: 'schedule:s1:T' });
  assert.equal(r.status, 'working');
  assert.equal(r.ownerPid, 1);
  assert.equal(b.begin({ kind: 'schedule', triggerId: 's1', key: 'schedule:s1:T' }), null);
  // Run now has no key: as many as you like.
  assert.ok(a.begin({ kind: 'schedule', triggerId: 's1' }));
  assert.ok(b.begin({ kind: 'schedule', triggerId: 's1' }));
  assert.equal(a.countSince({ triggerId: 's1', since: 0 }), 3);
  a.close(); b.close();
});

test('changes, closing and reading back', () => {
  const now = clock();
  const l = new Ledger(':memory:', { now });
  const r = l.begin({ kind: 'schedule', triggerId: 's1', key: 'k', detail: { a: 1 } });
  assert.deepEqual(r.detail, { a: 1 });
  l.update(r.id, { session: 'sess', status: 'needs-you', bogus: 'x' });
  assert.equal(l.get(r.id).session, 'sess');
  assert.equal(l.get(r.id).endedAt, null);
  now.t += 5000;
  const done = l.update(r.id, { status: 'done', note: 'all green' });
  assert.equal(done.endedAt, new Date(now.t).toISOString());
  assert.throws(() => l.update(r.id, { status: 'weird' }), /unknown/);
  const missed = l.begin({ kind: 'schedule', triggerId: 's1', key: 'k2', status: 'missed', note: 'off' });
  assert.equal(missed.endedAt, missed.at);
  assert.equal(missed.ownerPid, null);
  assert.deepEqual(l.recent('s1').map((x) => x.key), ['k2', 'k']);
  assert.equal(l.last('s1').key, 'k2');
  assert.deepEqual(l.sessions(['schedule']), { sess: 'schedule' });
});

test('runs a stopped Clearsky left open are closed at the next start', () => {
  const now = clock();
  const file = join(mkdtempSync(join(tmpdir(), 'ledger-')), 'runs.db');
  const old = new Ledger(file, { pid: 111, now });
  const dead = old.begin({ kind: 'schedule', triggerId: 's1' });
  const silent = new Ledger(file, { pid: 222, now }).begin({ kind: 'schedule', triggerId: 's2' });
  const fine = new Ledger(file, { pid: 333, now }).begin({ kind: 'schedule', triggerId: 's3' });
  const mine = new Ledger(file, { pid: 444, now });
  const own = mine.begin({ kind: 'schedule', triggerId: 's4' });
  now.t += STALE_MS + 1;
  new Ledger(file, { pid: 333, now }).beat(); // 333 still beats
  const gone = mine.recover({ alive: (pid) => pid !== 111 });
  assert.deepEqual(gone.map((r) => r.id).sort(), [dead.id, silent.id].sort());
  assert.equal(mine.get(dead.id).status, 'stopped');
  assert.match(mine.get(dead.id).note, /Cut short/);
  assert.equal(mine.get(fine.id).status, 'working');
  assert.equal(mine.get(own.id).status, 'working'); // this process's own
});

test('pruning: old runs and removed triggers, never open runs', () => {
  const now = clock(100 * 86400e3);
  const l = new Ledger(':memory:', { now });
  const old = l.begin({ kind: 'schedule', triggerId: 'keep', status: 'done', at: 0 });
  const open = l.begin({ kind: 'schedule', triggerId: 'gone', at: 0 });
  const closed = l.begin({ kind: 'schedule', triggerId: 'gone', status: 'done' });
  const fresh = l.begin({ kind: 'schedule', triggerId: 'keep', status: 'done' });
  assert.equal(l.prune({ keepTriggers: ['keep'] }), 2);
  assert.equal(l.get(old.id), null);
  assert.equal(l.get(closed.id), null);
  assert.ok(l.get(open.id));
  assert.ok(l.get(fresh.id));
});
