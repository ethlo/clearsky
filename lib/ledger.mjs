// The run ledger: one durable record of every run Clearsky starts by itself (a schedule's chat,
// later a watch's check), in SQLite (Node's own node:sqlite, so still no dependencies). Each run
// is a row that says what started it, for which due time, where it got to and who is running it.
//
// - A due time runs once: a run's `key` (trigger + due time) is unique, so a restart in the
//   middle of a check, or a second Clearsky, can't start the same run twice.
// - A run belongs to the process that started it (`owner_pid`), which beats on it every minute.
//   At start, runs whose owner is gone or silent are closed as stopped, with a note, instead of
//   staying "working" forever.
// - Every write is a single statement, so a crash leaves the file whole.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

// node:sqlite still prints an "experimental" warning on load in Node 22; it isn't news to you.
const emit = process.emitWarning;
process.emitWarning = (w, ...rest) => (/SQLite/.test(String(w?.message ?? w)) ? undefined : emit.call(process, w, ...rest));
const { DatabaseSync } = await import('node:sqlite');
process.emitWarning = emit;

export const OPEN = ['queued', 'working', 'needs-you'];
export const STATUSES = [...OPEN, 'done', 'failed', 'stopped', 'missed', 'skipped'];
export const STALE_MS = 3 * 60_000; // no beat for this long: its owner is gone
const KEEP_DAYS = 90;
const FIELDS = ['kind', 'status', 'started_at', 'ended_at', 'session', 'cwd', 'note', 'detail'];
const SCHEMA = 2;
export const FORGET_DAYS = 7; // a watch's item not seen for this long counts as new again

export class Ledger {
  constructor(file, { pid = process.pid, now = () => Date.now() } = {}) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.pid = pid;
    this.now = now;
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
    const v = this.db.prepare('PRAGMA user_version').get().user_version;
    if (v > SCHEMA) throw new Error(`the run ledger ${file} is from a newer Clearsky (schema ${v})`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, trigger_id TEXT, key TEXT UNIQUE,
      status TEXT NOT NULL, created_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER,
      heartbeat_at INTEGER, owner_pid INTEGER, session TEXT, cwd TEXT, note TEXT, detail TEXT);
      CREATE INDEX IF NOT EXISTS runs_trigger ON runs (trigger_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS runs_open ON runs (status) WHERE status IN ('queued', 'working', 'needs-you');
      CREATE TABLE IF NOT EXISTS seen (trigger_id TEXT NOT NULL, key TEXT NOT NULL, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, PRIMARY KEY (trigger_id, key));
      PRAGMA user_version = ${SCHEMA};`);
  }

  // A new run, or null when this key has run already. `status` 'missed' or 'skipped' records a
  // due time that didn't run, closed at once.
  begin({ kind, triggerId = null, key = null, status = 'working', note = null, detail = null, at = this.now() }) {
    if (!STATUSES.includes(status)) throw new Error(`unknown run status ${status}`);
    const id = randomBytes(6).toString('hex'), open = OPEN.includes(status);
    const r = this.db.prepare(`INSERT OR IGNORE INTO runs (id, kind, trigger_id, key, status, created_at, started_at, ended_at, heartbeat_at, owner_pid, note, detail)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, kind, triggerId, key, status, at, open ? at : null, open ? null : at, open ? at : null, open ? this.pid : null,
      note, detail == null ? null : JSON.stringify(detail));
    return r.changes ? this.get(id) : null;
  }

  // Change a run: only the fields above; a closing status stamps ended_at.
  update(id, patch = {}) {
    const p = { ...patch };
    if ('detail' in p && p.detail != null) p.detail = JSON.stringify(p.detail);
    if (p.status && !STATUSES.includes(p.status)) throw new Error(`unknown run status ${p.status}`);
    if (p.status && !OPEN.includes(p.status) && p.ended_at == null) p.ended_at = this.now();
    const keys = Object.keys(p).filter((k) => FIELDS.includes(k));
    if (!keys.length) return this.get(id);
    this.db.prepare(`UPDATE runs SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => p[k] ?? null), id);
    return this.get(id);
  }

  // This process's open runs are alive.
  beat(at = this.now()) {
    return this.db.prepare(`UPDATE runs SET heartbeat_at = ? WHERE owner_pid = ? AND status IN ('queued', 'working', 'needs-you')`).run(at, this.pid).changes;
  }

  // At start: close open runs whose owner is gone (not alive, or no beat for STALE_MS). Returns them.
  recover({ alive = pidAlive, note = 'Cut short: Clearsky stopped while it ran. Its chat, if any, is in History.' } = {}) {
    const at = this.now();
    const open = this.db.prepare(`SELECT * FROM runs WHERE status IN ('queued', 'working', 'needs-you')`).all();
    const gone = open.filter((r) => r.owner_pid !== this.pid && (!alive(r.owner_pid) || at - (r.heartbeat_at ?? r.created_at) > STALE_MS));
    for (const r of gone) this.db.prepare(`UPDATE runs SET status = 'stopped', ended_at = ?, note = COALESCE(note || ' ', '') || ? WHERE id = ?`).run(at, note, r.id);
    return gone.map((r) => this.get(r.id));
  }

  // A watch's items (lib/watches.mjs): marks them seen now and returns the keys that are new,
  // never seen or not for FORGET_DAYS.
  markSeen(triggerId, keys, at = this.now()) {
    const fresh = [];
    const getOne = this.db.prepare('SELECT last_at FROM seen WHERE trigger_id = ? AND key = ?');
    const put = this.db.prepare('INSERT INTO seen (trigger_id, key, first_at, last_at) VALUES (?, ?, ?, ?) ON CONFLICT (trigger_id, key) DO UPDATE SET last_at = excluded.last_at');
    this.db.exec('BEGIN');
    try {
      for (const k of new Set(keys)) {
        const r = getOne.get(triggerId, k);
        if (!r || at - r.last_at > FORGET_DAYS * 86400e3) fresh.push(k);
        put.run(triggerId, k, at, at);
      }
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return fresh;
  }
  forgetSeen(triggerId) { return this.db.prepare('DELETE FROM seen WHERE trigger_id = ?').run(triggerId).changes; }

  get(id) { return row(this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id)); }
  // A trigger's runs, newest first.
  recent(triggerId, limit = 10) {
    return this.db.prepare('SELECT * FROM runs WHERE trigger_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(triggerId, limit).map(row);
  }
  last(triggerId) { return this.recent(triggerId, 1)[0] || null; }
  // The newest run with one of these statuses.
  lastWith(triggerId, statuses) {
    return row(this.db.prepare(`SELECT * FROM runs WHERE trigger_id = ? AND status IN (${statuses.map(() => '?').join(', ')}) ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(triggerId, ...statuses));
  }
  // The newest run that started this chat session.
  bySession(session) {
    return row(this.db.prepare('SELECT * FROM runs WHERE session = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(session));
  }
  // How many runs since a time started a chat (any trigger): the day's unattended chats.
  chatsSince(since) {
    return this.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE created_at >= ? AND kind IN ('schedule', 'watch-chat') AND session IS NOT NULL").get(since).n;
  }
  // How many runs since a time, for one trigger or one kind (budgets, "at most N a day").
  countSince({ triggerId = null, kind = null, since, statuses = null }) {
    const where = ['created_at >= ?'], args = [since];
    if (triggerId) { where.push('trigger_id = ?'); args.push(triggerId); }
    if (kind) { where.push('kind = ?'); args.push(kind); }
    if (statuses) { where.push(`status IN (${statuses.map(() => '?').join(', ')})`); args.push(...statuses); }
    return this.db.prepare(`SELECT COUNT(*) AS n FROM runs WHERE ${where.join(' AND ')}`).get(...args).n;
  }
  // Chat sessions the runs of a kind started: session id → kind.
  sessions(kinds) {
    const out = {};
    for (const r of this.db.prepare(`SELECT session, kind FROM runs WHERE session IS NOT NULL AND kind IN (${kinds.map(() => '?').join(', ')})`).all(...kinds)) out[r.session] = r.kind;
    return out;
  }
  // Runs of triggers that are gone, and anything older than KEEP_DAYS.
  prune({ keepTriggers = null, keepDays = KEEP_DAYS } = {}) {
    let n = this.db.prepare(`DELETE FROM runs WHERE created_at < ? AND status NOT IN ('queued', 'working', 'needs-you')`).run(this.now() - keepDays * 86400e3).changes;
    // A watch's quiet checks ("nothing new") matter for a few days only.
    n += this.db.prepare(`DELETE FROM runs WHERE created_at < ? AND status = 'skipped'`).run(this.now() - 3 * 86400e3).changes;
    this.db.prepare('DELETE FROM seen WHERE last_at < ?').run(this.now() - 4 * FORGET_DAYS * 86400e3);
    if (keepTriggers) {
      const ids = this.db.prepare('SELECT DISTINCT trigger_id AS t FROM runs WHERE trigger_id IS NOT NULL').all().map((r) => r.t).filter((t) => !keepTriggers.includes(t));
      for (const t of ids) { n += this.db.prepare(`DELETE FROM runs WHERE trigger_id = ? AND status NOT IN ('queued', 'working', 'needs-you')`).run(t).changes; this.forgetSeen(t); }
    }
    return n;
  }
  close() { try { this.db.close(); } catch { /* closed */ } }
}

// A row as the rest of Clearsky reads it: times as ISO strings, detail parsed.
function row(r) {
  if (!r) return null;
  const iso = (t) => (t == null ? null : new Date(Number(t)).toISOString());
  let detail = null;
  try { detail = r.detail ? JSON.parse(r.detail) : null; } catch { /* keep null */ }
  return { id: r.id, kind: r.kind, triggerId: r.trigger_id, key: r.key, status: r.status, at: iso(r.created_at), startedAt: iso(r.started_at), endedAt: iso(r.ended_at),
    heartbeatAt: iso(r.heartbeat_at), ownerPid: r.owner_pid, session: r.session, cwd: r.cwd, note: r.note, detail };
}

export function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
