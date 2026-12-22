// Scheduled chats: a message Clearsky sends to a new sandboxed chat at set times ("every
// weekday at 08:30, check CI on my PRs"), like Claude Code's scheduled tasks. Each run is an
// ordinary chat (lib/app/schedules.mjs starts it the way hand-offs start theirs), so it gets the
// same folders, sandbox and doors: anything that leaves the sandbox still waits for your OK.
// The list lives in ~/.config/clearsky/schedules.json; what each run did is in the run ledger
// (lib/ledger.mjs), not here.

import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { parseCron, cronNext } from './cron.mjs';

export const MAX = 30;
export const CATCH_UP_HOURS = 6; // a run missed while Clearsky was off still happens if it's this recent
export const DAYS = { daily: [0, 1, 2, 3, 4, 5, 6], weekdays: [1, 2, 3, 4, 5], weekends: [0, 6] };
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export function readSchedules(file) {
  try { const d = JSON.parse(readFileSync(file, 'utf8')); return Array.isArray(d) ? d.filter((s) => s && typeof s === 'object' && s.id) : []; } catch { return []; }
}
// Written whole and renamed into place; the temporary file is this process's own, so two
// writers never rename each other's half-written file.
export function saveSchedules(file, list) {
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(list.map(({ runs, lastRun, ...s }) => s), null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

// When a schedule runs, as you type it:
//   "weekdays 08:30", "daily 7:00", "mon,thu 16:15"   at a time on those days
//   "every 2h"                                       on the hour, from midnight
//   "every 15m"                                      every 15 minutes from midnight (5 to 720)
//   "cron 0 9 * * 1-5"                               any five-field cron line (lib/cron.mjs)
export const MIN_MINUTES = 5;
export function parseWhen(text) {
  const t = String(text || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (/^(on )?webhooks?( only)?$/.test(t)) return { webhook: true }; // runs only when its webhook is called (lib/webhooks.mjs)
  const cron = t.match(/^cron (.+)$/) || (t.split(' ').length === 5 && /^[\d*a-z,\-/]+( [\d*a-z,\-/]+){4}$/.test(t) && /[*\d]/.test(t.split(' ')[0]) ? [t, t] : null);
  if (cron) { try { return { cron: parseCron(cron[1]).text }; } catch { return null; } }
  const hours = t.match(/^every (\d{1,2}) ?h(ours?)?$/);
  if (hours) { const n = Number(hours[1]); return n >= 1 && n <= 24 ? { everyHours: n } : null; }
  const mins = t.match(/^every (\d{1,3}) ?m(in(ute)?s?)?$/);
  if (mins) { const n = Number(mins[1]); return n >= MIN_MINUTES && n <= 720 ? { everyMinutes: n } : null; }
  const m = t.match(/^([a-z,\s]+?)\s+(?:at\s+)?(\d{1,2})[:.](\d{2})$/);
  if (!m) return null;
  const h = Number(m[2]), min = Number(m[3]);
  if (h > 23 || min > 59) return null;
  const word = m[1].trim();
  const days = DAYS[word] || word.split(/[\s,]+/).filter(Boolean).map((d) => DAY_NAMES.indexOf(d.slice(0, 3)));
  if (!days.length || days.some((d) => d < 0)) return null;
  return { days: [...new Set(days)].sort(), time: `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}` };
}
// What's wrong with a cron line, for the page.
export function cronError(text) {
  const m = String(text || '').trim().toLowerCase().match(/^cron (.+)$/);
  if (!m) return null;
  try { parseCron(m[1]); return null; } catch (e) { return e.message; }
}
export function whenText(w) {
  if (!w) return '';
  if (w.webhook) return 'on webhook';
  if (w.cron) return `cron ${w.cron}`;
  if (w.everyMinutes) return `every ${w.everyMinutes}m`;
  if (w.everyHours) return `every ${w.everyHours}h`;
  const name = Object.entries(DAYS).find(([, d]) => d.join() === w.days.join())?.[0] || w.days.map((d) => DAY_NAMES[d]).join(',');
  return `${name} ${w.time}`;
}

// The first time after `after` (ms) it should run, in local time.
const cronCache = new Map();
export function nextRun(w, after) {
  const d = new Date(after);
  if (w?.cron) {
    if (!cronCache.has(w.cron)) cronCache.set(w.cron, parseCron(w.cron));
    return cronNext(cronCache.get(w.cron), after);
  }
  if (w?.everyMinutes) {
    const midnight = new Date(after); midnight.setHours(0, 0, 0, 0);
    const since = Math.floor((after - midnight.getTime()) / 60_000);
    const n = midnight.getTime() + (Math.floor(since / w.everyMinutes) + 1) * w.everyMinutes * 60_000;
    const next = new Date(midnight); next.setDate(next.getDate() + 1);
    return Math.min(n, next.getTime()); // the count starts again at midnight
  }
  if (w?.everyHours) {
    d.setMinutes(0, 0, 0);
    do d.setHours(d.getHours() + 1); while (d.getHours() % w.everyHours !== 0);
    return d.getTime();
  }
  if (!w?.days?.length) return null;
  const [h, m] = w.time.split(':').map(Number);
  for (let i = 0; i < 8; i++) {
    const c = new Date(after);
    c.setDate(c.getDate() + i);
    c.setHours(h, m, 0, 0);
    if (c.getTime() > after && w.days.includes(c.getDay())) return c.getTime();
  }
  return null;
}
// Runs at least hourly: a late run still runs (once), instead of counting as missed.
export function frequent(w, at = Date.now()) {
  if (w?.everyMinutes) return true;
  if (w?.everyHours) return w.everyHours <= 1;
  if (!w?.cron) return false;
  const a = nextRun(w, at), b = a != null ? nextRun(w, a) : null;
  return b != null && b - a <= 3600e3;
}

// The time a schedule counts from: its last run (from the ledger), or when it was made or resumed.
export const countsFrom = (s, lastRunAt = null) => Math.max(Date.parse(lastRunAt) || 0, Date.parse(s.resumedAt) || 0, Date.parse(s.createdAt) || 0) || null;

// What to do with a schedule now: { action: 'run' } (due), { action: 'skip' } (missed too long
// ago, while Clearsky was off: move on to the next time), or null. `at` is the due time, which
// names the run in the ledger, so each due time runs once.
export function dueNow(s, now = Date.now(), lastRunAt = null) {
  if (s.paused || !s.when) return null;
  const from = countsFrom(s, lastRunAt) ?? now;
  const at = nextRun(s.when, from);
  if (at == null || at > now) return null;
  return { action: !frequent(s.when, at) && now - at > CATCH_UP_HOURS * 3600e3 ? 'skip' : 'run', at };
}
export const runKey = (s, at) => `schedule:${s.id}:${new Date(at).toISOString()}`;

// A schedule from the page: checked, with only the fields it may have.
export function cleanSchedule(x, { isDir = () => true, promptOptional = false } = {}) {
  const name = String(x?.name || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const prompt = String(x?.prompt || '').trim().slice(0, 8000);
  const when = parseWhen(x?.when);
  const cwd = String(x?.cwd || '').trim();
  if (!name) return { error: 'Give it a name.' };
  if (!prompt && !promptOptional) return { error: 'Say what the chat should do.' };
  if (!when) return { error: cronError(x?.when) ? `When: ${cronError(x?.when)}.` : `When: like "weekdays 08:30", "every 2h", "every 15m" (at least ${MIN_MINUTES}) "cron 0 9 * * 1-5", or "on webhook".` };
  if (cwd && (!cwd.startsWith('/') || !isDir(cwd))) return { error: `${cwd} isn't a folder here.` };
  return { name, prompt, when, cwd: cwd || null, paused: !!x?.paused };
}

export function addSchedule(list, fields, now = new Date()) {
  if (list.length >= MAX) return { error: `At most ${MAX} schedules.` };
  const s = { id: randomBytes(5).toString('hex'), ...fields, createdAt: now.toISOString() };
  return { list: [...list, s], schedule: s };
}
export const updateSchedule = (list, id, patch) => list.map((s) => (s.id === id ? { ...s, ...patch } : s));

// The message the chat gets: what you wrote, and that nobody is watching it live.
export function schedulePrompt(s, at = new Date()) {
  return `This chat was started by a schedule ("${s.name}", ${whenText(s.when)}) at ${at.toISOString().slice(0, 16).replace('T', ' ')} UTC; I'm not watching it live. `
    + `Do what it asks and end with a short summary of what you found or did. Anything that needs my OK waits for me as usual.\n\n${s.prompt}`;
}
