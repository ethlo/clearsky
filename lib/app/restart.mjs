// Restarting: which chats are busy, whether newer code is on disk, and the restart itself.
import { statSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import * as localState from '../state.mjs';
import { stopSandbox } from '../sandbox.mjs';
import { vmsLeaving } from '../vm.mjs';
import { logEvent } from '../event-log.mjs';
import { restartEnv } from '../start-env.mjs';
import * as settings from '../settings.mjs';
import { readRegistry } from '../plugins.mjs';
import { pluginChanges, settingChanges, fileChanges } from '../restart-reasons.mjs';
import { appDir, stateFile, pluginDirs, plugins, userEnvFile } from './config.mjs';
import { acpChats, sessionsCache } from './chat-env.mjs';
import { jobs } from './chat.mjs';
import { needsYou } from './chat-sessions.mjs';

// Restart means now: start a fresh server (or, under systemd, exit for it to restart us) at once.
// Chats are kept on disk, so every chat carries on after it: a turn that was running stops, and
// its chat says so and goes on with your next message. Chats' VMs keep running, with their
// containers and background jobs, and the next Clearsky picks them up (lib/vm.mjs). A background
// job in the sandbox or outside it is cut short, and its chat hears so after the restart.
export const restart = { pending: null, server: null };
// Chats started here that are mid-answer or waiting on your Allow/Deny, plus running jobs: what
// a restart cuts short (the page names them, nothing waits for them).
export const chatsBusy = () => [...acpChats.values()].filter((c) => c.busy || c.waiting.size).length + jobs.running().length;
export function busyChats() {
  const names = localState.sessionNames(stateFile), titles = new Map((sessionsCache?.data || []).map((x) => [x.id, x.title]));
  return [...acpChats.entries()].filter(([, c]) => c.busy || c.waiting.size)
    .map(([id, c]) => ({ id, title: names[id] || titles.get(id) || 'Copilot chat', status: needsYou(c) ? 'needs-you' : 'working' }));
}

// Whether Clearsky's files changed since this process started (a pull), so a restart would update it.
const startedAt = Date.now();
export function updateReady() {
  // Every folder of code under these, so a part added later (lib/app/routes) is never missed.
  const newer = (dir, depth = 0) => {
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    for (const e of entries) {
      if (e.isDirectory()) { if (depth < 4 && e.name !== 'node_modules' && !e.name.startsWith('.') && newer(join(dir, e.name), depth + 1)) return true; continue; }
      try { if (/\.(mjs|html|js|css|json)$/.test(e.name) && statSync(join(dir, e.name)).mtimeMs > startedAt) return true; } catch { /* gone */ }
    }
    return false;
  };
  return ['bin', 'lib', 'web', 'plugins'].some((d) => newer(join(appDir, d)));
}

// What was loaded at start, to tell what a restart would change (lib/restart-reasons.mjs).
const loaded = {
  plugins: readRegistry(pluginDirs.registry).plugins,
  settings: Object.fromEntries(Object.keys(settings.FIELDS).map((k) => [k, process.env[k] || ''])),
  file: settings.readEnvFile(userEnvFile),
};
const pluginLabel = (n) => plugins.sources.get(n)?.label || n;
// Why a restart is needed now, newest code first; empty when nothing waits for one.
export function restartReasons() {
  return [
    ...(updateReady() ? [{ kind: 'code', name: 'clearsky', text: 'Newer Clearsky code on disk' }] : []),
    ...pluginChanges(loaded.plugins, readRegistry(pluginDirs.registry).plugins, pluginLabel),
    ...settingChanges(loaded.settings, process.env, settings.FIELDS),
    ...fileChanges(loaded.file, settings.readEnvFile(userEnvFile), process.env),
  ];
}
// What /api/restart answers: a restart waiting, the chats it waits for, and why one is needed.
export const restartStatus = () => {
  const reasons = restartReasons();
  return { pending: restart.pending, busy: busyChats(), updateReady: reasons.some((r) => r.kind === 'code'), reasons, startedAt: new Date(startedAt).toISOString() };
};

// Stop what this Clearsky runs: agents, the sandbox proxy, and new requests. Chats' VMs stay up
// (their jobs too), for the next Clearsky to pick up; other jobs still running are marked
// interrupted, so the next Clearsky tells their chats.
export const lifecycle = { stopping: null };
export function stopEverything(why) {
  if (lifecycle.stopping) return lifecycle.stopping;
  lifecycle.stopping = { why, since: new Date().toISOString(), busy: chatsBusy() };
  jobs.closing = true;
  vmsLeaving();
  for (const c of acpChats.values()) { try { c.agent.close(); } catch { /* going anyway */ } }
  stopSandbox().catch(() => {});
  restart.server?.close();
  restart.server?.closeIdleConnections?.();
  return lifecycle.stopping;
}

// Restart: a fresh server now (or, under systemd, exit for it to start us again).
export function restartNow(why = 'Restart') {
  if (restart.pending) return restart.pending;
  const busyNow = chatsBusy();
  restart.pending = { since: new Date().toISOString(), busy: busyNow };
  logEvent(`restarting (${why}), ${busyNow} busy chat(s) stopped`);
  stopEverything(why);
  // A supervisor (systemd, the demo) starts us again; a moment first, so the answer to Restart gets out.
  if (process.env.CLEARSKY_SUPERVISED === '1') { setTimeout(() => process.exit(75), 200); return restart.pending; }
  // With the environment this one started with, not what it has now: that holds the GitHub token
  // it gave its chats (a refreshed gh login was never picked up) and the settings as first read
  // (a hand edit of the .env never applied).
  spawn(process.execPath, process.argv.slice(1), { detached: true, stdio: 'inherit', cwd: process.cwd(),
    env: restartEnv({ CLEARSKY_STARTED_BY: `restart (${why}, ${busyNow} busy)` }) }).unref();
  setTimeout(() => process.exit(0), 200);
  return restart.pending;
}

// A stop asked for from outside (SIGTERM from systemd or docker stop, Ctrl-C): the same clean
// stop, then exit. Open requests get up to two seconds to finish.
export function shutdown(signal) {
  if (lifecycle.stopping) return;
  logEvent(`stopping on ${signal}, ${chatsBusy()} busy chat(s) stopped`, { echo: false });
  stopEverything(signal);
  const done = () => process.exit(0);
  restart.server?.once?.('close', done);
  setTimeout(done, 2_000).unref();
}
