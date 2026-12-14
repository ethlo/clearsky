// Atlassian's Teamwork Graph CLI (`twg`): how Clearsky reaches Jira. It logs in with your browser
// (OAuth, `twg login`), so there's no API token, and keeps the login in its own config folder,
// which chats can't read (lib/sandbox.mjs SECRETS). This file finds it, runs it for JSON and says
// what it said when it fails; lib/modules/jira.mjs builds on it.

import { existsSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

export const TWG_INSTALL = {
  unix: 'curl -fsSL --retry 2 https://teamwork-graph.atlassian.com/cli/install | bash',
  url: 'https://developer.atlassian.com/cloud/twg-cli/getting-started/installation/',
};

// Where twg is: TWG_BIN, else on PATH, else where its installer puts it. The name 'twg' when
// none is found, so running it fails with ENOENT and says it's missing.
export function twgBin(env = process.env, { home = homedir(), platform = process.platform, exists = existsSync } = {}) {
  const set = String(env.TWG_BIN || '').trim();
  if (set) return set.replace(/^~(?=\/|$)/, home);
  const exe = platform === 'win32' ? 'twg.exe' : 'twg';
  for (const d of String(env.PATH || '').split(platform === 'win32' ? ';' : ':').filter(Boolean)) if (exists(join(d, exe))) return join(d, exe);
  const fallback = platform === 'win32' ? join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Programs', 'twg', 'bin', exe) : join(home, '.local', 'bin', exe);
  return exists(fallback) ? fallback : 'twg';
}

// Your environment for twg: no agent mode (so answers are JSON on stdout) and plain prompts.
export function twgEnv(env = process.env) {
  const e = { ...env, TWG_PLAIN_TUI: '1' };
  delete e.TWG_AGENT_DEFAULTS;
  return e;
}

// JSON in twg's output: the whole text, or the outermost {…} or […].
export function jsonIn(text) {
  const t = String(text || '').trim();
  const tries = [t];
  for (const [open, close] of [['{', '}'], ['[', ']']]) { const i = t.indexOf(open), j = t.lastIndexOf(close); if (i > -1 && j > i) tries.push(t.slice(i, j + 1)); }
  for (const x of tries) { if (!x) continue; try { return JSON.parse(x); } catch { /* next */ } }
  return undefined;
}

// In agent mode twg writes a large answer to a file and prints a YAML summary naming it. That
// file, when it's in the temp folder, else null.
export function envelopeFile(text, { tmp = tmpdir() } = {}) {
  const m = String(text || '').match(/^output_files:\s*\n(?:[ \t]+.*\n)*?[ \t]+stdout:\s*"?([^"\n]+?)"?\s*$/m);
  if (!m) return null;
  const p = resolve(m[1].replace(/^\$TMPDIR/, tmp));
  return p.startsWith(resolve(tmp) + sep) || p.startsWith(`/tmp${sep}`) ? p : null;
}

// twg's answer as data: the JSON (from the file a summary names, if any), unwrapped from its
// { apiVersion, command, data, meta } envelope.
export function twgData(stdout, { readFile = (p) => readFileSync(p, 'utf8') } = {}) {
  let text = stdout;
  const file = envelopeFile(text);
  if (file) { try { text = readFile(file); } catch { /* keep the summary */ } }
  const j = jsonIn(text);
  if (j === undefined && String(text).trim()) throw Object.assign(new Error('twg answered with something that isn\'t JSON'), { notJson: true });
  return j && typeof j === 'object' && !Array.isArray(j) && 'data' in j && ('command' in j || 'apiVersion' in j || 'meta' in j) ? j.data : j ?? null;
}

// What twg said went wrong: its `error.message` (JSON or YAML), plus its repair hint, else
// stderr, else stdout. One line.
export function twgSaid({ stdout = '', stderr = '' } = {}) {
  const clean = (t) => String(t || '').replace(/\x1b\[[0-9;]*m/g, '').trim();
  const j = jsonIn(stdout);
  const fromJson = j && typeof j === 'object' ? (j.error?.message || (typeof j.error === 'string' ? j.error : '') || (j.ok === false ? j.message : '')) : '';
  const fromYaml = String(stdout).match(/^\s*message:\s*"?(.+?)"?\s*$/m)?.[1] || '';
  const repair = (j && typeof j === 'object' && j.error?.repair) || String(stdout).match(/^\s*repair:\s*"?(.+?)"?\s*$/m)?.[1] || '';
  const lines = (clean(stderr) || clean(stdout)).split('\n').map((l) => l.trim()).filter(Boolean);
  const said = fromJson || fromYaml || lines.slice(-4).join(' ');
  return `${said}${repair && !said.includes(repair) ? ` (${repair})` : ''}`.replace(/\s+/g, ' ').trim().slice(0, 600);
}

export const TWG_AUTH = /not (?:logged|signed|authenticated) in|log ?in again|twg login|unauthori[sz]ed|\b401\b|(?:token|session|login|refresh token) (?:has )?(?:expired|been revoked)|re-?authenticate|no (?:auth )?profiles?\b/i;

// A site as https://xyz.atlassian.net from twg's profile list (or any text naming one).
export function siteIn(text) {
  const m = String(text || '').match(/\b([a-z\d][a-z\d-]*\.atlassian\.net)\b/i);
  return m ? `https://${m[1].toLowerCase()}` : null;
}

// Whether twg is logged in, from `twg auth profile list` run as { ok, missing, out }:
// missing, logged-in or logged-out.
export const twgLogin = (r) => (r.missing ? 'missing' : r.ok && !TWG_AUTH.test(r.out) && !/"profiles"\s*:\s*\[\s*\]|^\s*\[\s*\]\s*$/m.test(r.out) ? 'logged-in' : 'logged-out');
