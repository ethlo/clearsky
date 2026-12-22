// Scheduled chats (lib/schedules.mjs): every minute, start the ones that are due. Each run is
// a new chat in the sandbox, started the way the page starts one (a POST to /api/copilot on this
// server), like hand-offs, so it gets the same folders, worktree, sandbox and doors.
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { logEvent } from '../event-log.mjs';
import { isDemo } from '../demo.mjs';
import { readSchedules, dueNow, runKey, schedulePrompt } from '../schedules.mjs';
import { runs } from './ledger.mjs';
import { watchRun } from './watches.mjs';
import { pausedAt, dayFull } from './unattended.mjs';
import { hookKey, hookNote } from '../webhooks.mjs';
import { srtInstalled } from '../doctor.mjs';
import { userEnvFile, config } from './config.mjs';
import { copilotInfo } from './chat-env.mjs';

export const scheduleFile = () => join(dirname(userEnvFile), 'schedules.json');
const HOOK_QUIET_MINUTES = 30; // the same alert again within this runs nothing (a watch uses its own quiet time)
export const schedules = { running: new Set(), timer: null, run: null, tickAt: null }; // tickAt: the last check, for /api/health

// One run: a row in the ledger first (`dueAt` names it, so a due time runs once; Run now has
// none), then the chat, or for a watch its check first (lib/app/watches.mjs). A webhook's run
// (`hook`, lib/webhooks.mjs) is named by its alert and time slot instead, so a repeat runs nothing.
// Returns at once what became of it ('started', 'paused', 'running', 'duplicate'); `done` is the
// run itself.
export function runSchedule(csrf, s, { now = new Date(), dueAt = null, hook = null } = {}) {
  const kind = s.watch ? 'watch' : 'schedule';
  const key = dueAt ? runKey(s, dueAt) : hook ? hookKey(s, hook, now.getTime(), s.watch?.cooldownMinutes || HOOK_QUIET_MINUTES) : null;
  const from = hook ? { hook: hook.title } : null;
  if (hook && pausedAt()) {
    runs().begin({ kind, triggerId: s.id, key, status: 'skipped', note: 'Paused: all schedules and watches are paused.', detail: from, at: now.getTime() });
    return { state: 'paused' };
  }
  if (schedules.running.has(s.id)) return { state: 'running' };
  const run = runs().begin({ kind, triggerId: s.id, key, detail: from, at: now.getTime() });
  if (!run) return { state: 'duplicate' }; // this due time (or this alert, lately) ran already
  schedules.running.add(s.id);
  return { state: 'started', done: carryOn(csrf, s, run, { now, auto: !!(dueAt || hook), hook }) };
}

async function carryOn(csrf, s, run, { now, auto, hook }) {
  const changeRun = (patch) => runs().update(run.id, patch);
  try {
    // Run now is yours: the day's limit applies to what runs on its own.
    const full = auto ? dayFull(now.getTime()) : 0;
    const told = hook ? hookNote(hook) : '';
    if (s.watch) {
      const w = await watchRun(s, run, { now, dayFull: full });
      if (w.chat) await startChat(csrf, s, w.message + told, changeRun, run);
      return;
    }
    if (full) return changeRun({ status: 'skipped', note: `No chat: ${full} chats from schedules and watches today already (Settings → Agent → Unattended chats).` });
    await startChat(csrf, s, schedulePrompt(s, now) + told, changeRun, run);
  } catch (e) {
    changeRun({ status: 'failed', note: e.message });
    logEvent(`${s.watch ? 'watch' : 'schedule'} failed: ${s.name}: ${e.message}`);
  } finally {
    schedules.running.delete(s.id);
  }
}

// A new sandboxed chat with this message, started the way the page starts one; the run follows it.
async function startChat(csrf, s, message, changeRun, run) {
  const info = await copilotInfo();
  if (!info.available) throw new Error('the agent CLI isn’t found');
  if (!isDemo() && !(await srtInstalled())) throw new Error('scheduled chats run only in the sandbox: install srt (see the welcome page)');
  logEvent(`${s.watch ? 'watch' : 'schedule'} started a chat: ${s.name}`);
  const res = await fetch(`http://127.0.0.1:${config.port}/api/copilot`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Clearsky-Token': csrf },
    body: JSON.stringify({ session: `sched-${s.id}-${randomBytes(4).toString('hex')}`, permission: isDemo() ? 'ask' : 'sandboxed', ...(s.cwd ? { cwd: s.cwd } : {}),
      model: process.env.AGENT_MODEL || undefined, effort: process.env.AGENT_EFFORT || undefined, message, unattended: true }),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
  let text = '', buf = '', failed = null;
  const dec = new TextDecoder();
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e.type === 'session') changeRun({ session: e.id });
      else if (e.type === 'cwd') changeRun({ cwd: e.cwd });
      else if (e.type === 'text') text += e.text || '';
      else if (e.type === 'tool') text = '';
      else if (e.type === 'permission') changeRun({ status: 'needs-you' });
      else if (e.type === 'permission-done') changeRun({ status: 'working' });
      else if (e.type === 'error') failed = e.message;
    }
  }
  const said = text.trim().replace(/\s+/g, ' ').slice(0, 400);
  if (runs().get(run.id)?.status === 'stopped') return; // its limits stopped it (lib/app/unattended.mjs), and said why
  changeRun(failed && !said ? { status: 'failed', note: failed } : { status: 'done', note: said });
  logEvent(`${s.watch ? 'watch' : 'schedule'} ${failed && !said ? 'failed' : 'done'}: ${s.name}`);
}

function check(csrf, now = Date.now()) {
  schedules.tickAt = now;
  runs().beat(now);
  const paused = pausedAt();
  for (const s of readSchedules(scheduleFile())) {
    const due = dueNow(s, now, runs().last(s.id)?.at);
    if (due?.action === 'run' && paused) runs().begin({ kind: s.watch ? 'watch' : 'schedule', triggerId: s.id, key: runKey(s, due.at), status: 'skipped', note: 'Paused: all schedules and watches are paused.', at: now });
    else if (due?.action === 'skip') runs().begin({ kind: s.watch ? 'watch' : 'schedule', triggerId: s.id, key: runKey(s, due.at), status: 'missed', note: 'Clearsky wasn’t running at the time.', at: now });
    else if (due?.action === 'run') runSchedule(csrf, s, { dueAt: due.at }).done?.catch((e) => logEvent(`schedule error: ${e.message}`));
  }
}

export function startSchedules(csrf) {
  // Runs an earlier Clearsky left open (a restart, a crash) are over.
  const gone = runs().recover();
  if (gone.length) logEvent(`closed ${gone.length} run(s) a stop cut short`);
  runs().prune({ keepTriggers: readSchedules(scheduleFile()).map((s) => s.id) });
  schedules.run = (s) => runSchedule(csrf, s);
  schedules.hook = (s, alert) => runSchedule(csrf, s, { hook: alert });
  schedules.timer = setInterval(() => check(csrf), 60_000);
  schedules.timer.unref();
}
