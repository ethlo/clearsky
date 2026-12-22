// This server's health (lib/health.mjs): the event-loop lag monitor, the unexpected-error budget
// and the report that /api/health, `clearsky health` and the systemd watchdog read.
import { lagMonitor, errorBudget, healthReport, sdNotify, watchdogEvery } from '../health.mjs';
import { logEvent } from '../event-log.mjs';
import { schedules } from './schedules.mjs';
import { lifecycle, restartNow, chatsBusy } from './restart.mjs';

export const app = { startedAt: Date.now(), lag: null, errors: errorBudget() };

export function healthNow(now = Date.now()) {
  return { ...healthReport({ lagMs: app.lag?.lagMs ?? 0, tickAt: schedules.tickAt, startedAt: app.startedAt, recentErrors: app.errors.recent(now), stopping: !!lifecycle.stopping, now }),
    pid: process.pid, startedAt: new Date(app.startedAt).toISOString(), busy: chatsBusy(), errorsTotal: app.errors.total };
}

// An error nothing caught. One is logged and Clearsky goes on (a library's bad moment shouldn't
// end every chat); several in a short time mean something is broken, so it restarts clean.
export function unexpected(e) {
  logEvent(`unexpected error: ${e?.stack || e}`);
  if (app.errors.add() && !lifecycle.stopping) restartNow(`${app.errors.recent()} unexpected errors in a few minutes`);
}

// Watch the event loop from the start; tell systemd we're up once the port is ours, then ping its
// watchdog while well (only when the unit asks for one: WatchdogSec).
export function startHealth() {
  app.lag = lagMonitor();
  process.on('uncaughtException', unexpected);
}
export function healthReady() {
  sdNotify('READY=1');
  const every = watchdogEvery();
  if (!every) return;
  setInterval(() => { if (healthNow().ok) sdNotify('WATCHDOG=1'); }, every).unref();
}
