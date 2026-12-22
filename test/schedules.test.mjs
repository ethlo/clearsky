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
