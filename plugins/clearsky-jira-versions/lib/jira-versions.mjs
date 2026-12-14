// Jira fix versions and transitions through Atlassian's Teamwork Graph CLI (`twg`): Copilot
// chats add and take off a ticket's fix versions, after you OK the change in the chat, and see
// which status moves a ticket allows. acli (Clearsky's way into Jira) can't do either: `acli jira
// workitem edit` has no fix-version flag and acli lists no transitions. twg logs in with your
// browser (OAuth, no API token) and its own admin setting, apart from Atlassian's MCP server.
// `jira-versions …` in a chat comes here through Clearsky's door (lib/broker.mjs, ../source.mjs),
// so twg runs here with your login, which never goes in the sandbox.
//
// Narrow by construction: the door reads a ticket, lists its transitions and writes only its
// fixVersions field. A chat can't run twg's other commands this way. Everything else (status,
// comments, labels) stays with acli.

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

export const USAGE = `jira-versions show KEY…                  each ticket's fix versions
jira-versions add VERSION KEY…           add a fix version, keeping the others
jira-versions remove VERSION KEY…        take a fix version off
jira-versions transitions KEY            the status moves the ticket allows now
jira-versions raw KEY                    what twg sends for a ticket's fix versions, as it is
Several versions: VERSION can be "1.7.0,1.7.1". Changes ask in the chat first, one question
for the whole command, showing each ticket before and after. Status moves stay with acli:
acli jira workitem transition --key KEY --status "Done".`;

export const KEY = /^[A-Z][A-Z0-9_]{0,49}-\d{1,9}$/;
// A version's name as Jira allows it: up to 255 characters, no control characters.
const VERSION = /^[^\u0000-\u001f\u007f,]{1,255}$/;
const keysOf = (rest) => [...new Set(rest.flatMap((a) => a.split(',')).map((k) => k.trim().toUpperCase()).filter(Boolean))];

// The command a chat typed, checked: { cmd, versions?, keys } or { error }.
export function parseCommand(argv) {
  const [cmd = 'help', ...rest] = argv;
  if (rest.some((a) => a.startsWith('--'))) return { error: `unknown option ${rest.find((a) => a.startsWith('--'))}` };
  switch (cmd) {
    case 'help': case '--help': case '-h': return { cmd: 'help' };
    case 'raw': case 'transitions': {
      const k = String(rest[0] || '').trim().toUpperCase();
      if (rest.length !== 1 || !KEY.test(k)) return { error: `${cmd} needs one ticket, like ABC-12` };
      return { cmd, keys: [k] };
    }
    case 'show': {
      const keys = keysOf(rest);
      if (!keys.length) return { error: 'show needs one or more tickets, like ABC-12' };
      const bad = keys.find((k) => !KEY.test(k));
      if (bad) return { error: `${bad} is not a ticket key, like ABC-12` };
      return { cmd, keys };
    }
    case 'add': case 'remove': {
      const [list = '', ...ks] = rest;
      const versions = [...new Set(list.split(',').map((v) => v.trim()).filter(Boolean))];
      if (!versions.length || KEY.test(list.trim())) return { error: `${cmd} needs a version first, then the tickets: jira-versions ${cmd} 1.7.0 ABC-12 ABC-13` };
      const badV = versions.find((v) => !VERSION.test(v));
      if (badV) return { error: `"${badV}" is not a version name` };
      const keys = keysOf(ks);
      if (!keys.length) return { error: `${cmd} needs one or more tickets after the version` };
      if (keys.length > 50) return { error: 'at most 50 tickets at a time' };
      const bad = keys.find((k) => !KEY.test(k));
      if (bad) return { error: `${bad} is not a ticket key, like ABC-12` };
      return { cmd, versions, keys };
    }
    default: return { error: `unknown command ${cmd}` };
  }
}

// JSON in twg's output: the whole text, a ```json block in it, or the outermost {…} or […].
export function jsonIn(text) {
  const t = String(text || '').trim();
  const tries = [t, (t.match(/```(?:json)?\s*\n([\s\S]*?)```/) || [])[1]];
  for (const [open, close] of [['{', '}'], ['[', ']']]) { const i = t.indexOf(open), j = t.lastIndexOf(close); if (i > -1 && j > i) tries.push(t.slice(i, j + 1)); }
  for (const x of tries) { if (!x) continue; try { return JSON.parse(x); } catch { /* next */ } }
  return undefined;
}

// In agent mode twg writes a large answer to a file and prints a YAML summary that names it
// (`output_files: stdout: "…/stdout.json"`). That file, when it sits in the temp folder, else null.
export function envelopeFile(text, { tmp = tmpdir() } = {}) {
  const m = String(text || '').match(/^output_files:\s*\n(?:[ \t]+.*\n)*?[ \t]+stdout:\s*"?([^"\n]+?)"?\s*$/m);
  if (!m) return null;
  const p = resolve(m[1].replace(/^\$TMPDIR/, tmp));
  return p.startsWith(resolve(tmp) + sep) || p.startsWith(`/tmp${sep}`) ? p : null;
}

// The first value of `name` anywhere in a JSON value ({ fields }, { data: { issues: [...] } }…).
function find(v, name, depth = 0) {
  if (!v || typeof v !== 'object' || depth > 8) return undefined;
  if (!Array.isArray(v) && Object.prototype.hasOwnProperty.call(v, name)) return v[name];
  for (const x of Array.isArray(v) ? v : Object.values(v)) { const f = find(x, name, depth + 1); if (f !== undefined) return f; }
  return undefined;
}
const versionList = (list) => list.map((v) => (typeof v === 'string' ? { name: v } : v)).filter((v) => v && typeof v.name === 'string' && v.name.trim())
  .map((v) => ({ ...(v.id != null && { id: String(v.id) }), name: v.name.trim() }));

// A ticket's fix versions from twg's JSON: [{ id?, name }]. null when they aren't there, so the
// door doesn't guess and write over them.
export function fixVersionsOf(j) {
  const f = find(j, 'fixVersions');
  if (f === undefined) return null;
  if (f == null) return [];
  if (Array.isArray(f)) return versionList(f);
  if (typeof f === 'string') return versionList(f.split(',').map((x) => x.trim()));
  return null;
}

// The transitions twg lists for a ticket: [{ id, name, to }], `to` being the status it lands in.
// Any list of objects with an id and a name will do, since the envelope may change.
export function transitionsOf(j) {
  const lists = [];
  const walk = (v, depth = 0) => {
    if (!v || typeof v !== 'object' || depth > 8) return;
    if (Array.isArray(v)) {
      if (v.length && v.every((x) => x && typeof x === 'object' && x.id != null && typeof x.name === 'string')) lists.push(v);
      else v.forEach((x) => walk(x, depth + 1));
      return;
    }
    for (const [k, x] of Object.entries(v)) if (k !== 'fields') walk(x, depth + 1);
  };
  walk(j);
  // A list that names where each goes is the transitions list; else the first list found.
  const list = lists.find((l) => l.some((x) => x.to)) || lists.find((l) => l.some((x) => /transition/i.test(JSON.stringify(Object.keys(x))))) || lists[0];
  if (!list) return null;
  return list.map((x) => ({ id: String(x.id), name: x.name.trim(), to: String((typeof x.to === 'string' ? x.to : x.to?.name) || x.toStatus?.name || x.status?.name || x.name).trim() }));
}

// What an answer looks like, with no values in it: for an error, so a chat can say what came back.
export function shapeOf(j, text = '') {
  if (j && typeof j === 'object') {
    const keys = (o) => (Array.isArray(o) ? `a list of ${o.length}` : `keys ${Object.keys(o).slice(0, 15).join(', ')}`);
    const f = j.fields || j.data?.fields || j.data?.issue?.fields;
    return `JSON with ${keys(j)}${j.data && typeof j.data === 'object' && !Array.isArray(j.data) ? `; data has ${keys(j.data)}` : ''}${f && typeof f === 'object' ? `; fields has ${keys(f)}` : ''}`;
  }
  return text ? `text (not JSON), ${String(text).split('\n').length} lines` : 'nothing';
}

// What twg said went wrong, in its own words: the `error.message` of its JSON or YAML answer,
// else stderr, else stdout. Short, on one line.
export function errorOf({ stdout = '', stderr = '' } = {}) {
  const j = jsonIn(stdout);
  const fromJson = j && typeof j === 'object' ? (j.error?.message || j.message || (typeof j.error === 'string' ? j.error : '')) : '';
  const fromYaml = String(stdout).match(/^\s*message:\s*"?(.+?)"?\s*$/m)?.[1] || '';
  const repair = (j && typeof j === 'object' && j.error?.repair) || String(stdout).match(/^\s*repair:\s*"?(.+?)"?\s*$/m)?.[1] || '';
  const said = fromJson || fromYaml || String(stderr).trim() || String(stdout).trim() || 'no output';
  return `${said}${repair ? ` (${repair})` : ''}`.replace(/\s+/g, ' ').trim().slice(0, 600);
}
const AUTH = /not (logged|signed) in|log ?in again|twg login|unauthori[sz]ed|\b401\b|expired|no (auth )?profile|re-?authenticate/i;

// The change, and whether anything changed. Names match as Jira's do, ignoring case and spaces
// around them; versions kept are sent by id, new ones by name.
export function change(had, cmd, versions) {
  const same = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const after = cmd === 'add'
    ? [...had, ...versions.filter((v) => !had.some((h) => same(h.name, v))).map((name) => ({ name }))]
    : had.filter((h) => !versions.some((v) => same(h.name, v)));
  return { after, changed: after.length !== had.length };
}

const names = (vs) => (vs.length ? vs.map((v) => v.name).join(', ') : '(none)');

// The site as twg takes it with --site: "acme" or "acme.atlassian.net" (a link works too).
// Empty: none is passed, and twg uses the site you picked when you logged in.
export function siteFrom(text) {
  const t = String(text || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
  return /^[a-z\d][a-z\d.-]*$/.test(t) ? t : null;
}

// Where twg is: TWG_BIN, else on PATH, else where its installer puts it.
export function twgBin(env = {}, { home = homedir(), platform = process.platform, path = process.env.PATH || '', exists = existsSync } = {}) {
  if (String(env.TWG_BIN || '').trim()) { const b = String(env.TWG_BIN).trim().replace(/^~(?=\/|$)/, home); return exists(b) ? b : null; }
  const exe = platform === 'win32' ? 'twg.exe' : 'twg';
  for (const d of path.split(platform === 'win32' ? ';' : ':').filter(Boolean)) if (exists(join(d, exe))) return join(d, exe);
  const fallback = platform === 'win32' ? join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Programs', 'twg', 'bin', exe) : join(home, '.local', 'bin', exe);
  return exists(fallback) ? fallback : null;
}

export const INSTALL = 'curl -fsSL --retry 2 https://teamwork-graph.atlassian.com/cli/install | bash';

// Runs a program: { code, stdout, stderr }. `onOutput(text, write)` sees output as it comes and
// can answer on stdin (the login's questions).
export function runProgram(bin, args, { timeout = 60_000, env = process.env, onOutput = null } = {}) {
  return new Promise((done, fail) => {
    const p = spawn(bin, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', over = false;
    const timer = setTimeout(() => { over = true; p.kill(); }, timeout);
    const write = (s) => { try { p.stdin.write(s); } catch { /* closed */ } };
    const take = (which) => (b) => {
      const s = b.toString();
      if (which === 'out') stdout += s; else stderr += s;
      if (stdout.length + stderr.length > 8 * 1024 * 1024) p.kill();
      onOutput?.(s, write);
    };
    p.stdout.on('data', take('out'));
    p.stderr.on('data', take('err'));
    if (!onOutput) p.stdin.end();
    p.on('error', (e) => { clearTimeout(timer); fail(e); });
    p.on('close', (code) => { clearTimeout(timer); done({ code: over ? 124 : code ?? 1, stdout, stderr: over ? `${stderr}\n(timed out after ${Math.round(timeout / 1000)} s)` : stderr }); });
  });
}

// twg's flags for a write, from `twg help describe "jira workitem update"`: the ticket flag and
// the fields flag it lists. The docs' names when help says nothing.
export function updateFlags(help = '') {
  const has = (f) => new RegExp(`(^|[\\s"'\`,(\\[])${f.replace(/-/g, '\\-')}(?![\\w-])`).test(help);
  const id = ['--id', '--key', '--issue-key', '--issue-id', '--workitem-id'].find(has) || '--id';
  const fields = has('--fields-json') ? '--fields-json' : has('--field') ? '--field' : '--fields-json';
  return { id, fields };
}

// twg, run as you, for the door's narrow set of commands. `exec(bin, args, opts)` is runProgram.
export function createTwg({ env = () => ({}), exec = runProgram, readFile = (p) => readFileSync(p, 'utf8'), open = () => {} } = {}) {
  let flags = null;
  const bin = () => {
    const b = twgBin(env());
    if (!b) throw Object.assign(new Error(`twg (Atlassian's Teamwork Graph CLI) isn't installed. Install it in a terminal: ${INSTALL}, then log in under Settings → Plugins → Jira versions`), { auth: true, missing: true });
    return b;
  };
  const site = () => siteFrom(env().JIRA_TWG_SITE);
  // Your environment without twg's agent mode, so answers come as JSON on stdout.
  const childEnv = () => { const e = { ...process.env, TWG_PLAIN_TUI: '1' }; delete e.TWG_AGENT_DEFAULTS; return e; };
  const run = (args, opts = {}) => exec(bin(), args, { env: childEnv(), ...opts });

  // A command whose answer is JSON: { json, text }. Throws with twg's own words when it fails.
  async function call(args, { withSite = true } = {}) {
    const r = await run([...args, ...(withSite && site() ? ['--site', site()] : []), '-o', 'json']);
    if (r.code !== 0) {
      const said = errorOf(r);
      throw Object.assign(new Error(`twg ${args.slice(0, 3).join(' ')}: ${said}`), { auth: AUTH.test(said), said });
    }
    let text = r.stdout;
    const file = envelopeFile(text);
    if (file) { try { text = readFile(file); } catch { /* keep the summary */ } }
    return { json: jsonIn(text), text };
  }

  return {
    call,
    // Each ticket's fix versions: { key, had } or { key, error }.
    async fixVersions(key) {
      try {
        const { json, text } = await call(['jira', 'workitem', 'get', key, '--fields', 'fixVersions']);
        const had = fixVersionsOf(json);
        return had ? { key, had, json } : { key, error: `couldn't find its fix versions in what twg sent (${shapeOf(json, text)}); \`jira-versions raw ${key}\` shows it`, json, text };
      } catch (e) { if (e.missing || e.auth) throw e; return { key, error: e.said ? `twg said: ${e.said}` : e.message }; }
    },
    async setFixVersions(key, fixVersions) {
      if (!flags) {
        const h = await run(['help', 'describe', 'jira workitem update']).catch(() => ({ stdout: '' }));
        flags = updateFlags(`${h.stdout || ''}\n${h.stderr || ''}`);
      }
      const value = flags.fields === '--field' ? `fixVersions=${JSON.stringify(fixVersions)}` : JSON.stringify({ fixVersions });
      return call(['jira', 'workitem', 'update', flags.id, key, flags.fields, value]);
    },
    // Without --transition-id twg only lists them: nothing moves.
    async transitions(key) {
      const { json, text } = await call(['jira', 'workitem', 'transition', '--id', key]);
      const list = transitionsOf(json);
      if (!list) throw new Error(`couldn't find transitions in what twg sent (${shapeOf(json, text)})`);
      return list;
    },
    // Logged in: twg lists a profile. { loggedIn, detail }.
    async status() {
      let b;
      try { b = bin(); } catch (e) { return { loggedIn: false, detail: 'twg is not installed', missing: true }; }
      const r = await exec(b, ['auth', 'profile', 'list', '-o', 'json'], { env: childEnv(), timeout: 20_000 }).catch((e) => ({ code: 1, stdout: '', stderr: e.message }));
      const j = jsonIn(r.stdout);
      const list = Array.isArray(j) ? j : Array.isArray(j?.profiles) ? j.profiles : Array.isArray(j?.data?.profiles) ? j.data.profiles : Array.isArray(j?.data) ? j.data : null;
      if (r.code !== 0 || (list && !list.length)) return { loggedIn: false, detail: 'not logged in' };
      const first = list?.[0] || {};
      const where = site() || first.site || first.siteUrl || first.cloudUrl || '';
      return { loggedIn: true, detail: `logged in with twg${where ? `, ${String(where).replace(/^https?:\/\//, '').replace(/\/$/, '')}` : ''}` };
    },
    // `twg login` in the background: the page it names opens in your browser (as other logins do,
    // so it works from WSL too), its "open a browser?" question gets "no", and it waits until
    // you've accepted in the browser.
    async login() {
      let opened = false, asked = false;
      const r = await run(['login', ...(site() ? ['--site', site()] : [])], { timeout: 5 * 60_000, onOutput: (s, write) => {
        const url = s.match(/https:\/\/[^\s"'<>)\]]+/)?.[0];
        if (url && !opened) { opened = true; open(url); }
        if (!asked && /\b(y\/n|yes\/no)\b|\[[yYnN]\/[yYnN]\]|open (it |the )?(in (your|a|the) )?browser\?/i.test(s)) { asked = true; write('n\n'); }
      } });
      if (r.code !== 0) throw new Error(`twg login: ${errorOf(r)}`);
      return { detail: 'Logged in with twg; chats can now see and change fix versions, after you OK each change.' };
    },
    async logout() { await run(['logout'], { timeout: 30_000 }).catch(() => {}); },
  };
}

// Runs a checked command. `ask(detail)` resolves true when you allowed the change in the chat.
export function createVersions({ twg }) {
  return {
    // { code, stdout, stderr, decided, target }
    async run(c, ask) {
      if (c.cmd === 'help') return { code: 0, stdout: USAGE, stderr: '', decided: 'read' };
      const target = c.keys.join(', ');
      if (c.cmd === 'transitions') {
        const list = await twg.transitions(c.keys[0]);
        const out = list.length ? list.map((t) => `${t.name}${t.to && t.to !== t.name ? ` → ${t.to}` : ''}`).join('\n') : '(no transitions from here)';
        return { code: 0, stdout: `${c.keys[0]} can move by:\n${out}\n\nMove it with acli: acli jira workitem transition --key ${c.keys[0]} --status "<status>"`, stderr: '', decided: 'read', target };
      }
      if (c.cmd === 'raw') {
        const t = await twg.fixVersions(c.keys[0]);
        const text = t.json !== undefined ? JSON.stringify(t.json, null, 2) : String(t.text || t.error || '');
        return { code: 0, stdout: `${t.error ? `${t.error}\n\n` : `fix versions: ${names(t.had)}\n\n`}${text.length > 20_000 ? `${text.slice(0, 20_000)}\n… (cut)` : text}`, stderr: '', decided: 'read', target };
      }
      const now = [];
      for (const key of c.keys) now.push(await twg.fixVersions(key));
      if (c.cmd === 'show') {
        const out = now.map((t) => (t.error ? `${t.key}: ${t.error}` : `${t.key}: ${names(t.had)}`)).join('\n');
        return { code: now.some((t) => t.error) ? 1 : 0, stdout: out, stderr: '', decided: 'read', target };
      }
      const plan = now.map((t) => (t.error ? t : { ...t, ...change(t.had, c.cmd, c.versions) }));
      const todo = plan.filter((t) => t.changed);
      const lines = plan.map((t) => (t.error ? `${t.key}: ${t.error}` : t.changed ? `${t.key}: ${names(t.had)} → ${names(t.after)}` : `${t.key}: ${names(t.had)} (${c.cmd === 'add' ? 'has it already' : 'doesn\'t have it'})`));
      if (!todo.length) return { code: plan.some((t) => t.error) ? 1 : 0, stdout: `Nothing to change.\n${lines.join('\n')}`, stderr: '', decided: 'nothing to change', target };
      const what = `${c.cmd === 'add' ? 'Add' : 'Remove'} fix version ${c.versions.join(', ')} ${c.cmd === 'add' ? 'to' : 'from'} ${todo.map((t) => t.key).join(', ')}`;
      if (!await ask(`${what}\n\n${lines.join('\n')}`)) {
        return { code: 1, stdout: '', stderr: 'Clearsky: you declined this Jira change. Ask what to do instead.\n', decided: 'declined', target };
      }
      let failed = plan.some((t) => t.error);
      for (const t of todo) {
        const fixVersions = t.after.map((v) => (v.id ? { id: v.id } : { name: v.name }));
        try { await twg.setFixVersions(t.key, fixVersions); t.result = `now ${names(t.after)}`; }
        catch (e) { if (e.missing) throw e; failed = true; t.result = `not changed: ${e.said ? `twg said: ${e.said}` : e.message}${e.auth || /permission|forbidden|not allowed|\b403\b|scope/i.test(e.said || '') ? '. If you can edit the ticket in Jira, your Atlassian admin may have turned writes off for twg (Administration → Connectors → Teamwork Graph CLI)' : ''}`; }
      }
      const out = plan.map((t) => (t.error ? `${t.key}: ${t.error}` : t.result ? `${t.key}: ${t.result}` : `${t.key}: ${names(t.had)} (unchanged)`)).join('\n');
      return { code: failed ? 1 : 0, stdout: out, stderr: '', decided: failed ? 'allowed, some failed' : 'allowed', target };
    },
  };
}
