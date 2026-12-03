// npm (and pnpm, Yarn 1) in the sandbox, with your registry logins kept out of it, as for Maven
// (lib/maven.mjs). The sandbox can't read your ~/.npmrc (lib/sandbox.mjs SECRETS), so it gets a
// copy: your registries, scopes and other settings, with each login replaced by a variable
// (`//host/path/:_authToken=${CLEARSKY_NPM_n}`, which npm reads from the environment). srt masks
// those variables (the sandbox sees only a stand-in) and its proxy, outside the sandbox, swaps the
// real value in on requests to that registry's host and nowhere else. Its HTTPS is read to do so,
// signed by Clearsky's CA, which srt has Node trust (NODE_EXTRA_CA_CERTS).

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

// `${NAME}` in a value, as npm reads it; null when a variable isn't set (npm would refuse the file).
const fromEnv = (v, env) => {
  let missing = false;
  const out = String(v).replace(/\$\{([^}]+)\}/g, (all, k) => { const name = k.replace(/\?$/, ''); if (env[name] != null) return env[name]; if (!k.endsWith('?')) missing = true; return ''; });
  return missing ? null : out;
};
const unquote = (v) => { const t = v.trim(); return /^"[\s\S]*"$/.test(t) ? t.slice(1, -1) : /^'[\s\S]*'$/.test(t) ? t.slice(1, -1) : t; };

// npm's "nerf dart" for a registry: `//host[:port]/path/`, what its logins are keyed by.
export function nerfDart(url) {
  try { const u = new URL(url); return `//${u.host}${u.pathname.replace(/\/?$/, '/')}`; } catch { return null; }
}
const hostOf = (dart) => { try { return new URL(`https:${dart}`).hostname.toLowerCase(); } catch { return null; } };

const SECRET_KEYS = new Set(['_authToken', '_auth', '_password', 'username']);
const parse = (text) => String(text || '').split(/\r?\n/).map((raw) => {
  const line = raw.trim();
  if (!line || /^[#;]/.test(line)) return { raw };
  const i = line.indexOf('=');
  if (i < 0) return { raw };
  return { raw, key: line.slice(0, i).trim(), value: unquote(line.slice(i + 1)) };
});
// A key's registry part and its setting: `//host/path/:_authToken` → ['//host/path/', '_authToken'];
// a plain `_authToken` (old style, meant for the default registry) → ['', '_authToken'].
const split = (key) => { const m = /^(\/\/.+):([^:]+)$/.exec(key); return m ? [m[1], m[2]] : [key.startsWith('//') ? null : '', key]; };

// The logins in an .npmrc: { dart, host, kind: 'token' | 'basic', value } per registry, value as it
// goes in the Authorization header after "Bearer " or "Basic ". A username with a password
// (base64, as npm keeps it) becomes Basic too. `skipped`: registries whose login names a variable
// that isn't set here.
export function npmLogins(text, env = process.env) {
  const lines = parse(text);
  const registry = lines.find((l) => l.key === 'registry')?.value || 'https://registry.npmjs.org/';
  const by = new Map();
  for (const { key, value } of lines) {
    if (!key) continue;
    const [dart, name] = split(key);
    if (dart == null || !SECRET_KEYS.has(name)) continue;
    const d = dart || nerfDart(fromEnv(registry, env) || '');
    if (!d) continue;
    by.set(d, { ...(by.get(d) || {}), [name]: value });
  }
  const logins = [], skipped = [];
  for (const [dart, s] of by) {
    const host = hostOf(dart);
    if (!host) continue;
    let kind = null, value = null;
    if (s._authToken != null) { kind = 'token'; value = fromEnv(s._authToken, env); }
    else if (s._auth != null) { kind = 'basic'; value = fromEnv(s._auth, env); }
    else if (s.username != null && s._password != null) {
      const user = fromEnv(s.username, env), pass = fromEnv(s._password, env);
      kind = 'basic';
      value = user != null && pass != null ? Buffer.from(`${user}:${Buffer.from(pass, 'base64').toString()}`).toString('base64') : null;
    } else continue;
    if (value) logins.push({ dart, host, kind, value });
    else skipped.push(host);
  }
  return { logins, skipped };
}

// A line npm wouldn't read as a login but that carries one anyway: several settings run together
// on one line (`always-auth=true //host/:_auth=…`), say. Never copied.
const HIDDEN_LOGIN = /(?:^|[\s:])(?:_authToken|_auth|_password)\s*=/;
export const hiddenLogins = (text) => parse(text).filter(({ key, raw }) => !(key && SECRET_KEYS.has(split(key)[1])) && HIDDEN_LOGIN.test(raw)).length;

// The copy for the sandbox: every login line taken out, and each login back as a variable.
export function sandboxNpmrc(text, logins) {
  const kept = parse(text).filter(({ key, raw }) => !(key && SECRET_KEYS.has(split(key)[1])) && !HIDDEN_LOGIN.test(raw)).map((l) => l.raw);
  while (kept.length && !kept[kept.length - 1].trim()) kept.pop();
  const added = logins.map((l) => `${l.dart}:${l.kind === 'token' ? '_authToken' : '_auth'}=\${${l.env}}`);
  return `${[...kept, ...(added.length ? ['', '# Logins: added by Clearsky on the way out (the sandbox has stand-ins)', ...added] : [])].join('\n')}\n`;
}

// Everything srt and the sandboxed npm need, or null when you have no ~/.npmrc. `out`: a folder
// the sandbox can read (the copy goes there). The copy is named in NPM_CONFIG_USERCONFIG.
export function npmSandbox({ home, out, env = process.env, file = join(home, '.npmrc') }) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return null; }
  const { logins, skipped } = npmLogins(text, env);
  const named = logins.map((l, i) => ({ ...l, env: `CLEARSKY_NPM_${i}` }));
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const npmrc = join(out, 'npmrc');
  writeFileSync(npmrc, sandboxNpmrc(text, named), { mode: 0o600 });
  return {
    npmrc, skipped, hidden: hiddenLogins(text), hosts: [...new Set(named.map((l) => l.host))],
    env: Object.fromEntries(named.map((l) => [l.env, l.value])),
    credentials: named.map((l) => ({ name: l.env, mode: 'mask', injectHosts: [l.host] })),
  };
}
