// The limits on chats nobody watches (lib/unattended.mjs), at run time: a sweep every minute that
// denies asks left unanswered and stops chats that ran too long, the day's chat count, and the
// switch that pauses every schedule and watch.
import { join, dirname } from 'node:path';
import { readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { unattendedLimits, sweep, readPaused } from '../unattended.mjs';
import { logEvent } from '../event-log.mjs';
import { userEnvFile } from './config.mjs';
import { acpChats } from './chat-env.mjs';
import { runs } from './ledger.mjs';

export const pauseFile = () => join(dirname(userEnvFile), 'automation.json');

// When everything was paused (ms), or null.
export function pausedAt() {
  try { return readPaused(readFileSync(pauseFile(), 'utf8')); } catch { return null; }
}
export function setPaused(on, now = Date.now()) {
  if (!on) { rmSync(pauseFile(), { force: true }); logEvent('schedules and watches resumed'); return null; }
  const tmp = `${pauseFile()}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify({ pausedAt: now }), { mode: 0o600 });
  renameSync(tmp, pauseFile());
  logEvent('schedules and watches paused');
  return now;
}

const startOfDay = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
// Whether today's chats started by schedules and watches reached the limit.
export function dayFull(now = Date.now(), limits = unattendedLimits()) {
  return runs().chatsSince(startOfDay(now)) >= limits.chatsPerDay ? limits.chatsPerDay : 0;
}

// A chat nobody watches from now on (a schedule or watch started it), or one a person took over.
export function markUnattended(c, on, now = Date.now()) {
  if (!on) { c.unattended = 0; return; }
  if (!c.unattended) c.unattended = now;
}

const seen = new Map();
// One sweep: deny the asks that waited too long, stop the chats that ran too long.
export function sweepNow({ now = Date.now(), stop } = {}) {
  const limits = unattendedLimits();
  for (const a of sweep(acpChats, { now, limits, seen })) {
    const c = acpChats.get(a.id);
    if (!c) continue;
    if (a.deny) {
      const answer = c.waiting.get(a.deny);
      if (!answer) continue;
      c.waiting.delete(a.deny); c.pending.delete(a.deny);
      const note = `No answer in ${limits.askMinutes} minutes: denied, as nobody watches this chat.`;
      c.emit?.({ type: 'permission-done', id: a.deny, note });
      answer(a.option ? { outcome: 'selected', optionId: a.option } : { outcome: 'cancelled' });
      noteRun(c.id, { note });
      logEvent(`unattended chat: an ask waited ${limits.askMinutes} min and was denied`);
    } else if (a.stop) {
      const note = `Stopped: still working ${limits.minutes} minutes after it started, with nobody watching.`;
      c.emit?.({ type: 'note', text: note });
      stop(a.id);
      noteRun(c.id, { status: 'stopped', note });
      logEvent(`unattended chat stopped after ${limits.minutes} min`);
    }
  }
}

function noteRun(session, patch) {
  const r = session && runs().bySession(session);
  if (r) runs().update(r.id, patch);
}

export function startUnattended({ stop }) {
  const t = setInterval(() => { try { sweepNow({ stop }); } catch (e) { logEvent(`unattended sweep: ${e.message}`); } }, 60_000);
  t.unref();
  return t;
}

// Pausing stops the chats schedules and watches have working now.
export function stopUnattended(stop) {
  let n = 0;
  for (const [id, c] of acpChats) if (c.unattended && c.busy) { c.emit?.({ type: 'note', text: 'Stopped: you paused schedules and watches.' }); stop(id); noteRun(c.id, { status: 'stopped', note: 'Stopped: schedules and watches were paused.' }); n++; }
  return n;
}
