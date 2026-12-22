// Whether this Clearsky is well, for a supervisor and for you: the event loop answers in time,
// the scheduler still ticks, and unexpected errors aren't piling up. `GET /api/health` and
// `clearsky health` show it; under systemd with WatchdogSec, Clearsky pings the watchdog only
// while it is well, so a hung server is restarted instead of sitting there.
import { execFile } from 'node:child_process';

export const LAG_LIMIT_MS = 5_000; // the event loop blocked this long: not well
export const TICK_LIMIT_MS = 3 * 60_000; // the scheduler ticks every minute; three missed: not well
export const ERRORS = { limit: 5, windowMs: 10 * 60_000 }; // this many unexpected errors this quickly: restart

// How late the event loop runs a 1-second timer, kept as the worst of the last minute.
export function lagMonitor({ every = 1000, now = () => Date.now(), setTimer = setInterval } = {}) {
  const m = { lagMs: 0, samples: [] };
  let last = now();
  const t = setTimer(() => {
    const at = now();
    m.samples.push([at, Math.max(0, at - last - every)]);
    last = at;
    m.samples = m.samples.filter(([when]) => at - when <= 60_000);
    m.lagMs = Math.max(0, ...m.samples.map(([, lag]) => lag));
  }, every);
  t?.unref?.();
  m.timer = t;
  return m;
}

// Unexpected errors within a sliding window: `add` says true once there are too many.
export function errorBudget({ limit = ERRORS.limit, windowMs = ERRORS.windowMs } = {}) {
  const b = { times: [], total: 0 };
  b.add = (at = Date.now()) => {
    b.total++;
    b.times = [...b.times.filter((t) => at - t < windowMs), at];
    return b.times.length >= limit;
  };
  b.recent = (at = Date.now()) => b.times.filter((t) => at - t < windowMs).length;
  return b;
}

// The report: ok, and what's wrong when it isn't. `tickAt` is the scheduler's last tick (null
// before its first one, which comes a minute after start).
export function healthReport({ lagMs = 0, tickAt = null, startedAt, recentErrors = 0, stopping = false, now = Date.now() } = {}) {
  const problems = [];
  if (stopping) problems.push('stopping');
  if (lagMs > LAG_LIMIT_MS) problems.push(`the server was blocked for ${Math.round(lagMs / 1000)} s in the last minute`);
  const since = tickAt ?? startedAt;
  if (since != null && now - since > TICK_LIMIT_MS) problems.push(`the scheduler hasn't run for ${Math.round((now - since) / 60_000)} min`);
  if (recentErrors >= ERRORS.limit - 1) problems.push(`${recentErrors} unexpected errors in the last ${ERRORS.windowMs / 60_000} min`);
  return { ok: problems.length === 0, problems, lagMs, uptimeS: startedAt != null ? Math.round((now - startedAt) / 1000) : null, recentErrors };
}

// systemd's notify protocol, through its own systemd-notify (Node has no unix datagram socket).
// Only when systemd asked for it: NOTIFY_SOCKET is set. --pid names Clearsky, so the message
// counts as the service's own even though a helper sends it (NotifyAccess=all in the unit).
export function sdNotify(state, { env = process.env, pid = process.pid, run = execFile } = {}) {
  if (!env.NOTIFY_SOCKET) return false;
  try { run('systemd-notify', [`--pid=${pid}`, state], { timeout: 5_000 }, () => {}); return true; } catch { return false; }
}
// How often to ping the watchdog: half of what systemd allows (WATCHDOG_USEC, in µs), or never.
export function watchdogEvery(env = process.env) {
  const us = Number(env.WATCHDOG_USEC);
  return Number.isFinite(us) && us > 0 ? Math.max(1000, Math.floor(us / 2000)) : null;
}
