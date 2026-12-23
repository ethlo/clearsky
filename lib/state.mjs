// Small local state that should survive restarts, such as dismissed items.
// Kept next to the config in ~/.config/clearsky/state.json, readable only by you.

import { readFileSync, writeFileSync, mkdirSync, renameSync, copyFileSync } from 'node:fs';
import { dirname } from 'node:path';

// Every change reads the whole file, changes its part and writes it all back. So a file that
// can't be read must never count as empty: the next change would write only its own part, and
// everything else (dismissed items, review records, chat names) would be gone.
// - No file yet: empty, as it should be.
// - A file that can't be read or isn't JSON: the copy from before the last write (`.bak`), if
//   that one reads; else empty for showing, and changes are refused until the file is fixed or
//   removed (the error names it).
const unreadable = new Map(); // path → why, while neither the file nor its copy reads
const parse = (file) => { const v = JSON.parse(readFileSync(file, 'utf8')); if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not a JSON object'); return v; };

export function readState(path) {
  try {
    const v = parse(path);
    unreadable.delete(path);
    return v;
  } catch (e) {
    if (e.code === 'ENOENT') { unreadable.delete(path); return {}; }
    try {
      const v = parse(`${path}.bak`);
      unreadable.delete(path);
      return v;
    } catch {
      if (!unreadable.has(path)) console.error(`clearsky: can't read ${path} (${e.message}); nothing is saved to it until it's fixed or removed`);
      unreadable.set(path, e.message);
      return {};
    }
  }
}

export function writeState(path, state) {
  if (unreadable.has(path)) throw new Error(`can't save: ${path} can't be read (${unreadable.get(path)}). Fix or remove it, then try again.`);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 1)}\n`, { mode: 0o600 });
  // The file as it was, for when this one can't be read (see readState).
  try { copyFileSync(path, `${path}.bak`); } catch { /* no file yet */ }
  renameSync(tmp, path);
}

// Dismissed items are { key: stamp }. An item stays hidden while its stamp is unchanged,
// so anything new on it (a commit, review, comment or status change) brings it back.
export function dismissed(path) {
  return readState(path).dismissed || {};
}

export const isDismissed = (d, key, stamp) => key != null && Object.hasOwn(d, key) && d[key] === String(stamp ?? '');

// When each "Do next" task was marked done, for showing it back to you.
export function doneAt(path) {
  return readState(path).doneAt || {};
}

// `done: true` also records the time, for tasks marked done in the "Do next" list.
export function setDismissed(path, { key, stamp, clear, done }) {
  const state = readState(path);
  const d = clear ? {} : { ...(state.dismissed || {}) };
  const at = clear ? {} : { ...(state.doneAt || {}) };
  if (!clear) {
    if (typeof key !== 'string' || !key || key.length > 500) throw new Error('bad key');
    if (stamp == null) { delete d[key]; delete at[key]; }
    else d[key] = String(stamp).slice(0, 200);
    if (stamp != null && done) at[key] = new Date().toISOString();
  }
  for (const k of Object.keys(at)) if (!Object.hasOwn(d, k)) delete at[k];
  // Keep the file small: drop the oldest entries beyond 2000.
  const keys = Object.keys(d);
  for (const k of keys.slice(0, Math.max(0, keys.length - 2000))) delete d[k];
  writeState(path, { ...state, dismissed: d, doneAt: at });
  return d;
}

// Read marks for sources that can't be told something was read, like school messages:
// { key: at }. An item stays read while its `at` is unchanged, so a new reply makes it unread.
export function readMarks(path) {
  return readState(path).read || {};
}

export function setRead(path, marks) {
  const state = readState(path);
  const r = { ...(state.read || {}) };
  for (const { key, at } of marks) {
    if (typeof key !== 'string' || !key || key.length > 500) throw new Error('bad key');
    if (at) r[key] = String(at); else delete r[key];
  }
  const keys = Object.keys(r);
  for (const k of keys.slice(0, Math.max(0, keys.length - 5000))) delete r[k];
  writeState(path, { ...state, read: r });
  return r;
}

// Muted items are { key: untilIso }. Unlike a dismissal, new activity doesn't bring a muted
// item back; it stays out of the plan until the time passes.
export function muted(path, now = Date.now()) {
  const m = readState(path).muted || {};
  return Object.fromEntries(Object.entries(m).filter(([, until]) => Date.parse(until) > now));
}

export function setMuted(path, { key, until }) {
  if (typeof key !== 'string' || !key || key.length > 500) throw new Error('bad key');
  const state = readState(path);
  const m = muted(path); // drops expired entries
  if (until == null) delete m[key];
  else if (Number.isNaN(Date.parse(until))) throw new Error('bad time');
  else m[key] = new Date(until).toISOString();
  writeState(path, { ...state, muted: m });
  return m;
}

// What Clearsky has already told you about: { key: { stamp, at } }, where `at` is when it
// first showed up. Kept so a restart doesn't notify you again.
export function seen(path) {
  return readState(path).seen || {};
}

export function setSeen(path, map) {
  const keys = Object.keys(map);
  for (const k of keys.slice(0, Math.max(0, keys.length - 2000))) delete map[k];
  writeState(path, { ...readState(path), seen: map });
}

// Copilot sessions you started about a PR or ticket: { sessionId: ['pr:org/repo#1', 'issue:KEY-1'] }.
export function sessionRefs(path) {
  return readState(path).sessionRefs || {};
}

export function addSessionRefs(path, id, keys) {
  if (!id || !keys.length) return;
  const state = readState(path);
  const all = { ...(state.sessionRefs || {}) };
  all[id] = [...new Set([...(all[id] || []), ...keys])].slice(0, 20);
  const ids = Object.keys(all);
  for (const k of ids.slice(0, Math.max(0, ids.length - 500))) delete all[k];
  writeState(path, { ...state, sessionRefs: all });
}

// What you typed to start a Copilot session here, as its title: Copilot names a session
// after its first prompt, which for these starts with the dashboard Clearsky added.
export function sessionTitles(path) {
  return readState(path).sessionTitles || {};
}

export function setSessionTitle(path, id, title) {
  if (!id || !title) return;
  const state = readState(path);
  const all = { ...(state.sessionTitles || {}), [id]: String(title).slice(0, 120) };
  const ids = Object.keys(all);
  for (const k of ids.slice(0, Math.max(0, ids.length - 500))) delete all[k];
  writeState(path, { ...state, sessionTitles: all });
}

// Folders you added to one chat: { sessionId: ['/home/you/dev/other'] } (lib/chat-folders.mjs).
export function sessionFolders(path) {
  return readState(path).sessionFolders || {};
}

export function setSessionFolders(path, id, folders) {
  if (!id) return;
  const state = readState(path);
  const all = { ...(state.sessionFolders || {}) };
  if (folders.length) all[id] = [...new Set(folders)].slice(0, 20); else delete all[id];
  const ids = Object.keys(all);
  for (const k of ids.slice(0, Math.max(0, ids.length - 500))) delete all[k];
  writeState(path, { ...state, sessionFolders: all });
}

// The agent each chat runs in ("copilot", "claude"; lib/agents.mjs), so it reopens in the same one.
export function sessionAgents(path) {
  return readState(path).sessionAgents || {};
}

export function setSessionAgent(path, id, agent) {
  if (!id || !agent) return;
  const state = readState(path);
  if (state.sessionAgents?.[id] === agent) return;
  const all = { ...(state.sessionAgents || {}), [id]: agent };
  const ids = Object.keys(all);
  for (const k of ids.slice(0, Math.max(0, ids.length - 2000))) delete all[k];
  writeState(path, { ...state, sessionAgents: all });
}

// Each chat's review loop (lib/review-loop.mjs): round, change id, verdict and when.
export function chatReviews(path) {
  return readState(path).chatReviews || {};
}

export function setChatReview(path, id, rec) {
  if (!id) return;
  const state = readState(path);
  const all = { ...(state.chatReviews || {}) };
  if (rec) all[id] = rec; else delete all[id];
  const ids = Object.keys(all);
  for (const k of ids.slice(0, Math.max(0, ids.length - 500))) delete all[k];
  writeState(path, { ...state, chatReviews: all });
}

// The PRs each task was found to have ({ chatId: ['org/repo#12'] }), kept so a task keeps its PR
// after its agent log lines are long gone (lib/app/tasks.mjs).
export function taskPrs(path) {
  return readState(path).taskPrs || {};
}
export function addTaskPrs(path, id, keys) {
  if (!id || !keys.length) return;
  const state = readState(path);
  const all = { ...(state.taskPrs || {}) };
  const next = [...new Set([...(all[id] || []), ...keys])].slice(-10);
  if (next.length === (all[id] || []).length) return;
  all[id] = next;
  const ids = Object.keys(all);
  for (const k of ids.slice(0, Math.max(0, ids.length - 2000))) delete all[k];
  writeState(path, { ...state, taskPrs: all });
}

// The order you put the Tasks board's status columns in (names; lib/tasks.mjs columnsFor).
export function boardColumns(path) {
  return readState(path).boardColumns || [];
}
export function setBoardColumns(path, names) {
  const list = [...new Set((Array.isArray(names) ? names : []).map((n) => String(n).slice(0, 80)).filter(Boolean))].slice(0, 100);
  writeState(path, { ...readState(path), boardColumns: list });
}

// The moves seen between Jira statuses and each ticket's last status (lib/tasks.mjs learnFlow).
export function statusFlow(path) {
  const f = readState(path).statusFlow || {};
  return { last: f.last || {}, flow: f.flow || {} };
}
export function setStatusFlow(path, f) {
  writeState(path, { ...readState(path), statusFlow: { last: f.last || {}, flow: f.flow || {} } });
}

// Tickets you named in your messages to a chat, first named first: { sessionId: ['ABC-12'] }.
// An automatic review of a chat not started on a ticket judges it against the first one.
export function chatTickets(path) {
  return readState(path).chatTickets || {};
}
export function addChatTickets(path, id, keys) {
  if (!id || !keys?.length) return;
  const state = readState(path);
  const all = { ...(state.chatTickets || {}) };
  const now = [...new Set([...(all[id] || []), ...keys])].slice(0, 20);
  if (all[id] && now.length === all[id].length) return;
  all[id] = now;
  const ids = Object.keys(all);
  for (const k of ids.slice(0, Math.max(0, ids.length - 500))) delete all[k];
  writeState(path, { ...state, chatTickets: all });
}

// Whether you made a chat a task or a talk (lib/tasks.mjs kindOf); without a word from you, its
// refs decide.
export function chatKinds(path) {
  return readState(path).chatKinds || {};
}
export function setChatKind(path, id, kind) {
  if (!id) return;
  const state = readState(path);
  const all = { ...(state.chatKinds || {}) };
  if (kind === 'task' || kind === 'talk') all[id] = kind; else delete all[id];
  const ids = Object.keys(all);
  for (const k of ids.slice(0, Math.max(0, ids.length - 2000))) delete all[k];
  writeState(path, { ...state, chatKinds: all });
}

// Names you gave Copilot sessions in Clearsky; they win over any title.
export function sessionNames(path) {
  return readState(path).sessionNames || {};
}

export function setSessionName(path, id, name) {
  if (!id || !name) return;
  const state = readState(path);
  const all = { ...(state.sessionNames || {}), [id]: String(name).slice(0, 120) };
  const ids = Object.keys(all);
  for (const k of ids.slice(0, Math.max(0, ids.length - 500))) delete all[k];
  writeState(path, { ...state, sessionNames: all });
}

// Who you last asked to review, per repo (and '*' for your last pick anywhere), so the
// reviewer picker can tick them again.
export function lastReviewers(path, repo) {
  const all = readState(path).lastReviewers || {};
  return all[repo] || all['*'] || [];
}

export function setLastReviewers(path, repo, logins) {
  const state = readState(path);
  writeState(path, { ...state, lastReviewers: { ...(state.lastReviewers || {}), [repo]: logins, '*': logins } });
}

// What you last did to an item from Clearsky (requested a review, …), shown on its row.
export function actions(path) {
  return readState(path).actions || {};
}

export function logAction(path, key, text) {
  if (!key || !text) return;
  const state = readState(path);
  const all = { ...(state.actions || {}), [key]: { text: String(text).slice(0, 200), at: new Date().toISOString() } };
  const keys = Object.keys(all);
  for (const k of keys.slice(0, Math.max(0, keys.length - 300))) delete all[k];
  writeState(path, { ...state, actions: all });
}

// The last notifications sent: { key, kind, stamp, title, body, url, at, via, quiet }, newest last.
export function notifiedLog(path) {
  return readState(path).notified || [];
}

export function logNotified(path, entries) {
  const state = readState(path);
  writeState(path, { ...state, notified: [...(state.notified || []), ...entries].slice(-100) });
}
