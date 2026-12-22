import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseWhen, whenText, nextRun, dueNow, cleanSchedule, addSchedule, runKey, countsFrom, saveSchedules, readSchedules, schedulePrompt, MAX } from '../lib/schedules.mjs';

process.env.TZ = 'Europe/Oslo';
const at = (s) => new Date(s).getTime(); // local time

test('when, as typed', () => {
  assert.deepEqual(parseWhen('weekdays 08:30'), { days: [1, 2, 3, 4, 5], time: '08:30' });
  assert.deepEqual(parseWhen('Daily at 7.05'), { days: [0, 1, 2, 3, 4, 5, 6], time: '07:05' });
  assert.deepEqual(parseWhen('mon, thu 16:15'), { days: [1, 4], time: '16:15' });
  assert.deepEqual(parseWhen('every 2h'), { everyHours: 2 });
  for (const bad of ['', 'weekdays', 'someday 08:00', 'daily 25:00', 'every 0h', 'every 30h', 'mon 8']) assert.equal(parseWhen(bad), null, bad);
  assert.equal(whenText(parseWhen('mon,tue,wed,thu,fri 9:00')), 'weekdays 09:00');
  assert.equal(whenText(parseWhen('thu,mon 9:00')), 'mon,thu 09:00');
});

test('the next run, in local time', () => {
  const w = parseWhen('weekdays 08:30');
  assert.equal(nextRun(w, at('2026-11-27T09:00')), at('2026-11-30T08:30')); // Friday after: Monday
  assert.equal(nextRun(w, at('2026-11-24T08:00')), at('2026-11-24T08:30'));
  assert.equal(nextRun(w, at('2026-11-24T08:30')), at('2026-11-25T08:30')); // not the same minute again
  assert.equal(nextRun(parseWhen('every 3h'), at('2026-11-24T10:20')), at('2026-11-24T12:00'));
});

test('due, missed and paused', () => {
  const s = { id: 'abc', when: parseWhen('daily 08:30'), createdAt: new Date(at('2026-11-01T08:00')).toISOString() };
  const last = new Date(at('2026-11-23T08:30')).toISOString();
  assert.equal(dueNow(s, at('2026-11-24T08:29'), last), null);
  assert.deepEqual(dueNow(s, at('2026-11-24T08:31'), last), { action: 'run', at: at('2026-11-24T08:30') });
  assert.equal(dueNow(s, at('2026-11-24T16:00'), last).action, 'skip'); // Clearsky was off: too long ago
  assert.equal(dueNow({ ...s, paused: true }, at('2026-11-24T08:31'), last), null);
  assert.equal(dueNow({ when: s.when, createdAt: new Date(at('2026-11-24T09:00')).toISOString() }, at('2026-11-24T10:00')), null); // made after today's time
  // Resumed after a pause: counts from then, so the missed days aren't caught up.
  assert.equal(dueNow({ ...s, resumedAt: new Date(at('2026-11-24T09:00')).toISOString() }, at('2026-11-24T10:00'), last), null);
  assert.equal(countsFrom(s, null), at('2026-11-01T08:00'));
  assert.equal(runKey(s, at('2026-11-24T08:30')), `schedule:abc:${new Date(at('2026-11-24T08:30')).toISOString()}`);
});

test('a schedule from the page is checked', () => {
  assert.match(cleanSchedule({ prompt: 'x', when: 'daily 8:00' }).error, /name/);
  assert.match(cleanSchedule({ name: 'x', when: 'daily 8:00' }).error, /do/);
  assert.match(cleanSchedule({ name: 'x', prompt: 'y', when: 'soon' }).error, /weekdays/);
  assert.match(cleanSchedule({ name: 'x', prompt: 'y', when: 'daily 8:00', cwd: 'rel' }, { isDir: () => true }).error, /folder/);
  const ok = cleanSchedule({ name: ' CI ', prompt: 'Check CI', when: 'weekdays 08:30', cwd: '/d', extra: 1 }, { isDir: () => true });
  assert.deepEqual(ok, { name: 'CI', prompt: 'Check CI', when: { days: [1, 2, 3, 4, 5], time: '08:30' }, cwd: '/d', paused: false });
  const { list, schedule } = addSchedule([], ok);
  assert.equal(list.length, 1);
  assert.match(schedule.id, /^[0-9a-f]{10}$/);
  assert.match(addSchedule(Array(MAX).fill(schedule), ok).error, /most/);
  assert.match(schedulePrompt(schedule, new Date('2026-11-24T07:30:00Z')), /schedule \("CI", weekdays 08:30\) at 2026-11-24 07:30 UTC[\s\S]*Check CI$/);
});

test('the file keeps the schedules only, written through a temporary file of its own', async () => {
  const { mkdtempSync, readdirSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'sched-'));
  const file = join(dir, 'schedules.json');
  saveSchedules(file, [{ id: 'a', name: 'x', runs: [{ at: '1' }], lastRun: '1' }]);
  assert.deepEqual(readSchedules(file), [{ id: 'a', name: 'x' }]);
  assert.deepEqual(readdirSync(dir), ['schedules.json']);
});

test('minutes and cron lines', async () => {
  const { parseCron, cronNext } = await import('../lib/cron.mjs');
  assert.deepEqual(parseWhen('every 15m'), { everyMinutes: 15 });
  assert.deepEqual(parseWhen('every 30 min'), { everyMinutes: 30 });
  assert.equal(parseWhen('every 4m'), null); // at least 5
  assert.deepEqual(parseWhen('cron */10 8-17 * * mon-fri'), { cron: '*/10 8-17 * * mon-fri' });
  assert.deepEqual(parseWhen('0 9 * * 1-5'), { cron: '0 9 * * 1-5' }); // a bare cron line
  assert.equal(parseWhen('cron 61 * * * *'), null);
  assert.equal(whenText(parseWhen('cron 0 9 * * 1-5')), 'cron 0 9 * * 1-5');
  assert.equal(whenText(parseWhen('every 20 minutes')), 'every 20m');
  assert.match(cleanSchedule({ name: 'x', prompt: 'y', when: 'cron 61 * * * *' }).error, /minute: 61/);
  // every 15m: on the quarter hours, starting again at midnight
  assert.equal(nextRun(parseWhen('every 15m'), at('2026-11-24T10:20')), at('2026-11-24T10:30'));
  assert.equal(nextRun(parseWhen('every 25m'), at('2026-11-24T23:50')), at('2026-11-25T00:00'));
  // cron: weekdays in office hours; Friday evening goes to Monday morning
  const w = parseWhen('cron */10 8-17 * * mon-fri');
  assert.equal(nextRun(w, at('2026-11-24T10:20')), at('2026-11-24T10:30'));
  assert.equal(nextRun(w, at('2026-11-27T17:55')), at('2026-11-30T08:00'));
  // both day fields set: either matches, as in cron
  const c = parseCron('0 12 1 * sun');
  assert.equal(cronNext(c, at('2026-11-24T00:00')), at('2026-11-29T12:00')); // Sunday the 29th
  assert.equal(cronNext(c, at('2026-11-29T13:00')), at('2026-12-01T12:00')); // the 1st
  assert.equal(cronNext(parseCron('0 0 29 2 *'), at('2026-03-01T00:00')), at('2028-02-29T00:00'));
  assert.throws(() => parseCron('* * *'), /five fields/);
  assert.throws(() => parseCron('5-1 * * * *'), /backwards/);
});

test('a late frequent run still runs; a late daily one is missed', () => {
  const s = { id: 'w', when: parseWhen('every 15m'), createdAt: new Date(at('2026-11-24T08:00')).toISOString() };
  assert.equal(dueNow(s, at('2026-11-24T18:00')).action, 'run');
  const d = { id: 'd', when: parseWhen('daily 08:30'), createdAt: new Date(at('2026-11-24T08:00')).toISOString() };
  assert.equal(dueNow(d, at('2026-11-24T18:00')).action, 'skip');
});
