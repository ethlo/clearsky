// Maven builds in the sandbox, with your repository logins kept out of it. Copilot's Maven gets
// a copy of ~/.m2/settings.xml whose servers send `Authorization: Basic ${env.CLEARSKY_M2_n}`
// instead of a username and password. srt masks those variables (the sandbox sees only a
// placeholder) and its proxy, outside the sandbox, swaps in the real value on requests to that
// server's hosts and nowhere else. That proxy has to read HTTPS to do so, so it presents
// certificates from Clearsky's own CA, which the sandbox's Java is told to trust.

import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync, rmSync, renameSync, realpathSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname, delimiter, resolve, isAbsolute } from 'node:path';

const tag = (block, name) => block.match(new RegExp(`<${name}>\\s*([\\s\\S]*?)\\s*</${name}>`))?.[1];
const blocks = (xml, name) => [...xml.matchAll(new RegExp(`<${name}>[\\s\\S]*?</${name}>`, 'g'))].map((m) => m[0]);
const host = (url) => { try { return new URL(url).hostname.toLowerCase(); } catch { return null; } };

// Servers with a plain username and password (an encrypted `{…}` password stays as it is).
export function mavenServers(xml) {
  return blocks(xml, 'server').map((b) => ({ id: tag(b, 'id'), username: tag(b, 'username'), password: tag(b, 'password') }))
    .filter((s) => s.id && s.username != null && s.password != null && !/^\{.*\}$/.test(s.password));
}

// Hosts a server id is used for: mirrors and repositories with that id in settings.xml (or a pom).
const REPO_TAGS = ['mirror', 'repository', 'pluginRepository', 'snapshotRepository'];
export function serverHosts(xml, id) {
  const urls = REPO_TAGS.flatMap((n) => blocks(xml, n)).filter((b) => tag(b, 'id') === id).map((b) => host(tag(b, 'url')));
  return [...new Set(urls.filter(Boolean))];
}

// Most projects name their private repository in pom.xml, not in settings.xml: settings.xml then
// has only the server's login, under the repository's id. So the hosts come from the poms in the
// chat's folders too (id → hosts). Bounded: `budget` folders looked at, build output skipped.
const SKIP_DIRS = new Set(['node_modules', 'target', 'build', 'out', 'dist', '.git', '.idea', '.gradle', '.mvn']);
// A parent pom from outside the folders (a company parent, say) often is where the repository
// is named: it's read from the Maven repositories in `repos` (your local one, the VMs' cache),
// up its own parents, when Maven has downloaded it before. `${…}` in a URL is filled in from the
// poms' <properties>.
export function pomHosts(dirs, { depth = 6, budget = 5000, repos = [] } = {}) {
  const found = new Map();
  // A pom and its parents: the properties of the whole line (a child's own win), as Maven fills
  // in a repository's URL with them, wherever along the line it's named.
  const add = (file) => {
    const line = [];
    for (let f = file; f && line.length < 10 && !line.some((x) => x.file === f);) {
      let xml;
      try { xml = String(readFileSync(f, 'utf8')).replace(/<!--[\s\S]*?-->/g, ''); } catch { break; }
      line.push({ file: f, xml });
      f = parentPom(xml, repos, dirname(f));
    }
    const props = Object.assign({}, ...line.map((x) => pomProperties(x.xml)).reverse());
    for (const { xml } of line) {
      for (const b of REPO_TAGS.flatMap((n) => blocks(xml, n))) {
        const id = tag(b, 'id'), url = tag(b, 'url');
        const h = url && host(url.replace(/\$\{([\w.-]+)\}/g, (all, k) => props[k] ?? all));
        if (id && h) found.set(id, [...new Set([...(found.get(id) || []), h])]);
      }
    }
  };
  const walk = (dir, left) => {
    if (budget-- <= 0) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (entries.some((e) => e.isFile() && e.name === 'pom.xml')) add(join(dir, 'pom.xml'));
    if (left > 0) for (const e of entries) if (e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(join(dir, e.name), left - 1);
  };
  for (const d of dirs.filter(Boolean)) walk(d, depth);
  return found;
}

// A pom's own <properties> (name → value), and its groupId/version as Maven names them.
function pomProperties(xml) {
  const out = {};
  const props = tag(xml, 'properties');
  if (props) for (const m of props.matchAll(/<([\w.-]+)>\s*([^<]*?)\s*<\/\1>/g)) out[m[1]] = m[2];
  return out;
}

// The parent's pom file: in the project (<relativePath>, ../pom.xml when not given) when it is
// that parent, else in one of `repos`; null when there's none or Maven hasn't downloaded it.
function parentPom(xml, repos, dir) {
  const p = tag(xml, 'parent');
  if (!p) return null;
  const g = tag(p, 'groupId'), a = tag(p, 'artifactId'), v = tag(p, 'version');
  if (!g || !a) return null;
  const rel = /<relativePath\s*\/>/.test(p) ? '' : tag(p, 'relativePath') ?? '../pom.xml';
  if (rel && dir) {
    let f = resolve(dir, rel);
    try { if (statSync(f).isDirectory()) f = join(f, 'pom.xml'); } catch { /* not there */ }
    try {
      const x = readFileSync(f, 'utf8');
      if (tag(x.replace(/<parent>[\s\S]*?<\/parent>/, ''), 'artifactId') === a) return f;
    } catch { /* not there */ }
  }
  if (!v || /[${}]/.test(g + a + v)) return null;
  return repos.filter(Boolean).map((r) => join(r, ...g.split('.'), a, v, `${a}-${v}.pom`)).find((f) => existsSync(f)) || null;
}

// Hosts found for a server stay known while Clearsky runs: srt has one config for every chat, so
// a chat started in another repository mustn't take the first one's repository host away.
const knownHosts = new Map();
export const forgetHosts = () => knownHosts.clear();

// `${env.NAME}` in a username or password, as Maven reads it.
const fromEnv = (v, env) => String(v).replace(/\$\{env\.([\w.]+)\}/g, (all, k) => env[k] ?? all);

// The copy for the sandbox: each server's login replaced by the header with a variable.
export function sandboxSettingsXml(xml, servers) {
  let i = 0;
  return xml.replace(/<server>[\s\S]*?<\/server>/g, (b) => {
    const n = servers.findIndex((s) => s.id === tag(b, 'id'));
    if (n < 0) return b;
    i++;
    const header = `<configuration><httpHeaders><property><name>Authorization</name><value>Basic \${env.${servers[n].env}}</value></property></httpHeaders></configuration>`;
    return b.replace(/\s*<username>[\s\S]*?<\/username>/, '').replace(/\s*<password>[\s\S]*?<\/password>/, '')
      .replace(/\s*<configuration>[\s\S]*?<\/configuration>/, '').replace(/<\/server>$/, `${header}</server>`);
  });
}

// Everything srt and the sandboxed Maven need, or null when there's no login to hide.
// `out`: a folder the sandbox can read (the settings copy and the trust store go there);
// `keep`: a folder it can't (the CA's key).
// `dirs`: the chat's folders, whose poms say which hosts a server's login is for.
// `repos`: Maven repositories besides your local one to look for parent poms in (the VMs' cache).
export function mavenSandbox({ home, out, keep, run = execFileSync, dirs = [], env = process.env, global, repos = [mavenCache(home)] }) {
  const xml = hostSettingsXml({ home, dirs, env, global });
  if (xml == null) return null;
  const poms = dirs.length ? pomHosts(dirs, { repos: [localRepository({ home, env, xml }), ...repos] }) : new Map();
  const all = mavenServers(xml).map((s, i) => {
    const hosts = [...new Set([...(knownHosts.get(s.id) || []), ...serverHosts(xml, s.id), ...(poms.get(s.id) || [])])];
    if (hosts.length) knownHosts.set(s.id, hosts);
    return { ...s, env: `CLEARSKY_M2_${i}`, hosts };
  });
  const servers = all.filter((s) => s.hosts.length);
  // Logins with no host found for them (their repository is in a parent pom, say): said in the
  // log, so a 401 from that repository has an explanation.
  const unmatched = all.filter((s) => !s.hosts.length).map((s) => s.id);
  mkdirSync(out, { recursive: true, mode: 0o700 });
  // No login to add on the way out: still a copy (Maven won't run when it can't read your
  // settings, and the sandbox can't), with any secret in it taken out.
  if (!servers.length) return { ...plainMaven(xml, out), unmatched };
  mkdirSync(keep, { recursive: true, mode: 0o700 });
  const settings = join(out, 'maven-settings.xml');
  // A login with no host stays out too: its password would be readable in there.
  writeFileSync(settings, stripSecrets(sandboxSettingsXml(xml, servers)), { mode: 0o600 });
  const ca = sandboxCa(keep, run);
  const trust = join(out, 'maven-truststore.p12');
  if (!existsSync(trust) || statSync(trust).mtimeMs < statSync(ca.cert).mtimeMs) buildTrustStore(trust, ca.cert, run);
  return {
    settings, trust, ca, hosts: [...new Set(servers.flatMap((s) => s.hosts))], unmatched,
    env: Object.fromEntries(servers.map((s) => [s.env, Buffer.from(`${fromEnv(s.username, env)}:${fromEnv(s.password, env)}`).toString('base64')])),
    credentials: servers.map((s) => ({ name: s.env, mode: 'mask', injectHosts: s.hosts })),
    // In MAVEN_OPTS, not JAVA_TOOL_OPTIONS: srt sets that one itself in the sandbox (its proxy agent).
    javaOptions: `-Djavax.net.ssl.trustStore=${trust} -Djavax.net.ssl.trustStorePassword=changeit -Djavax.net.ssl.trustStoreType=PKCS12`,
  };
}

// Your settings without secrets: passwords, passphrases and private keys removed; mirrors,
// profiles, the local repository and the rest kept.
export const stripSecrets = (xml) => xml.replace(/\s*<(password|passphrase|privateKey)>[\s\S]*?<\/\1>/g, '');
export function plainMaven(xml, out) {
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const settings = join(out, 'maven-settings.xml');
  writeFileSync(settings, stripSecrets(xml), { mode: 0o600 });
  return { settings, trust: null, ca: null, hosts: [], env: {}, credentials: [], javaOptions: '', unmatched: [] };
}

// srt's proxy wants its own login (a token in HTTPS_PROXY), and Maven doesn't take a proxy from
// there: the native transport ignores Java's proxy settings and goes direct (no way out of the
// sandbox), and Wagon (Maven 3.8 and older) uses them without the login, so the proxy answers 407
// before it ever looks at the host. Either way the host door never gets to ask. So the copy for
// the sandbox names the proxy itself, with the token from a variable (it stays off the disk). Any
// proxy of your own is left out: inside, the only way out is srt's proxy, which goes on to yours.
export const PROXY_TOKEN_ENV = 'CLEARSKY_PROXY_TOKEN';
export function withSandboxProxy(xml, { host = 'localhost', port, token = true, login: own = null }) {
  const login = own ? `<username>${own.username}</username><password>${own.password}</password>` : token ? `<username>srt</username><password>\${env.${PROXY_TOKEN_ENV}}</password>` : '';
  const proxies = `<proxies><proxy><id>clearsky-sandbox</id><active>true</active><protocol>http</protocol><host>${host}</host><port>${port}</port>${login}<nonProxyHosts>localhost|127.0.0.1</nonProxyHosts></proxy></proxies>`;
  const rest = String(xml || '').replace(/\s*<proxies\s*\/>/g, '').replace(/\s*<proxies>[\s\S]*?<\/proxies>/g, '');
  // Into your root element, keeping whatever follows it (a comment, say).
  const end = rest.lastIndexOf('</settings>');
  if (end >= 0) return `${rest.slice(0, end).replace(/\s*$/, '')}\n  ${proxies}\n${rest.slice(end)}`;
  if (/<settings\b[^>]*\/>/.test(rest)) return rest.replace(/<settings\b([^>]*?)\s*\/>/, `<settings$1>\n  ${proxies}\n</settings>`);
  return `<settings>\n  ${proxies}\n</settings>\n`;
}

// The CA srt's proxy signs with when it reads HTTPS to add a login (Maven's, GitHub's). Its key
// stays in `keep`, a folder the sandbox can't read.
export function sandboxCa(keep, run = execFileSync) {
  mkdirSync(keep, { recursive: true, mode: 0o700 });
  const ca = { cert: join(keep, 'ca.pem'), key: join(keep, 'ca.key') };
  if (!existsSync(ca.cert) || !existsSync(ca.key)) {
    run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', ca.key, '-out', ca.cert, '-days', '3650', '-subj', '/CN=Clearsky sandbox',
      '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign'], { stdio: 'ignore' });
  }
  return ca;
}

// Java's own trusted roots plus Clearsky's CA (Java ignores the system's trust bundle).
function buildTrustStore(file, caCert, run) {
  const javaHome = findJavaHome();
  const keytool = javaHome && existsSync(join(javaHome, 'bin', 'keytool')) ? join(javaHome, 'bin', 'keytool') : 'keytool';
  const tmp = `${file}.new`;
  rmSync(tmp, { force: true });
  if (javaHome && existsSync(join(javaHome, 'lib', 'security', 'cacerts'))) {
    run(keytool, ['-importkeystore', '-noprompt', '-srckeystore', join(javaHome, 'lib', 'security', 'cacerts'), '-srcstorepass', 'changeit',
      '-destkeystore', tmp, '-deststoretype', 'PKCS12', '-deststorepass', 'changeit'], { stdio: 'ignore' });
  }
  run(keytool, ['-importcert', '-noprompt', '-alias', 'clearsky-sandbox', '-file', caCert, '-keystore', tmp, '-storetype', 'PKCS12', '-storepass', 'changeit'], { stdio: 'ignore' });
  renameSync(tmp, file);
}

function findJavaHome(env = process.env) {
  if (env.JAVA_HOME && existsSync(join(env.JAVA_HOME, 'bin', 'java'))) return env.JAVA_HOME;
  for (const d of (env.PATH || '').split(delimiter)) {
    if (d && existsSync(join(d, 'java'))) return dirname(dirname(realpathSync(join(d, 'java'))));
  }
  return null;
}

// The settings for Maven in a chat's VM (lib/vm.mjs): the sandbox's copy (your mirrors, profiles
// and repositories, the logins as headers with a variable srt fills in on the way out) with the
// VM's proxy instead of the sandbox's. Not your local repository's path, which is this machine's
// (the VM has it at /host/m2, as Maven's fallback). No copy (no settings of yours): just the proxy.
export function vmSettingsXml(xml, { host, port, login = null }) {
  const mine = String(xml || '').replace(/\s*<localRepository>[\s\S]*?<\/localRepository>/g, '').replace(/\s*<localRepository\s*\/>/g, '');
  return withSandboxProxy(mine, { host, port, token: false, login });
}

// ---------------------------------------------------------------- the settings Maven uses here

// What Maven on this machine actually reads is more than ~/.m2/settings.xml, and a build in the
// sandbox or a VM must see the same: a project's own settings (`-s` in .mvn/maven.config) instead
// of yours, Maven's global settings under them, and profiles that switch themselves on here (an
// environment variable, a file) but wouldn't in there. hostSettingsXml puts that into one file.
const uncomment = (xml) => String(xml || '').replace(/<!--[\s\S]*?-->/g, '');

// `${user.home}` and `${env.NAME}` as Maven fills them in settings; null if something is left.
function expand(v, { home, env }) {
  const out = String(v).trim().replace(/\$\{user\.home\}/g, home).replace(/\$\{env\.([\w.]+)\}/g, (all, k) => env[k] ?? all);
  return out.includes('${') ? null : out;
}

// The settings file a project names in .mvn/maven.config (`-s file`, `--settings file`), which
// Maven reads instead of ~/.m2/settings.xml. Clearsky's own `--settings` would win over it, so
// the copy is made from that file.
export function projectSettingsPath(dir) {
  let config;
  try { config = readFileSync(join(dir, '.mvn', 'maven.config'), 'utf8'); } catch { return null; }
  const words = config.split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const file = w === '-s' || w === '--settings' ? words[i + 1] : w.startsWith('--settings=') ? w.slice(11) : /^-s\S/.test(w) ? w.slice(2) : null;
    if (!file) continue;
    const path = file.replace(/^["']|["']$/g, '').replace(/\$\{(maven\.multiModuleProjectDirectory|session\.rootDirectory|maven\.projectBasedir)\}/g, dir);
    return isAbsolute(path) ? path : resolve(dir, path);
  }
  return null;
}

// Maven's global settings here: from the mvn on PATH (conf/settings.xml next to its bin/),
// MAVEN_HOME, or /etc/maven (Debian/Ubuntu's package).
export function globalSettingsPath(env = process.env) {
  const homes = [env.MAVEN_HOME, env.M2_HOME];
  for (const d of (env.PATH || '').split(delimiter)) {
    try { if (d && existsSync(join(d, 'mvn'))) homes.push(dirname(dirname(realpathSync(join(d, 'mvn'))))); } catch { /* broken link */ }
  }
  const files = [...homes.filter(Boolean).map((h) => join(h, 'conf', 'settings.xml')), '/etc/maven/settings.xml'];
  return files.find((f) => existsSync(f)) || null;
}

// The global settings' servers, mirrors, profiles and active profiles added under yours, as
// Maven does (yours win on the same id; your mirrors come first, and the first match is used).
const SECTIONS = [['servers', 'server'], ['mirrors', 'mirror'], ['profiles', 'profile'], ['activeProfiles', 'activeProfile'], ['pluginGroups', 'pluginGroup']];
const keyOf = (item, b) => (item === 'activeProfile' || item === 'pluginGroup' ? b.replace(/<\/?\w+>/g, '').trim() : tag(b, 'id'));
export function mergeGlobalSettings(user, global) {
  const g = uncomment(global);
  let xml = String(user || '<settings>\n</settings>\n');
  for (const [section, item] of SECTIONS) {
    const mine = new Set(blocks(uncomment(xml), item).map((b) => keyOf(item, b)));
    const add = blocks(g, item).filter((b) => !mine.has(keyOf(item, b)) && !(item === 'mirror' && isBlocker(b)));
    if (add.length) xml = intoSection(xml, section, add.join('\n    '));
  }
  return xml;
}

// Maven's own conf/settings.xml (3.8.1 and later) has a blocked mirror for every plain-http
// repository, http://0.0.0.0/. Every Maven, the VM's too, has that in its own global settings, so
// it isn't copied: moved into your settings, some plugins (protoc downloads, say) took it as the
// mirror for everything and fetched from 0.0.0.0.
const isBlocker = (b) => /<blocked>\s*true\s*<\/blocked>/.test(b);

// `text` added at the end of the settings' <section>, which is made if there's none.
function intoSection(xml, section, text) {
  const empty = new RegExp(`<${section}\\s*/>`);
  if (empty.test(xml)) return xml.replace(empty, `<${section}>\n    ${text}\n  </${section}>`);
  const close = xml.lastIndexOf(`</${section}>`);
  if (close >= 0 && new RegExp(`<${section}>`).test(uncomment(xml))) return `${xml.slice(0, close).replace(/\s*$/, '')}\n    ${text}\n  ${xml.slice(close)}`;
  const block = `<${section}>\n    ${text}\n  </${section}>`;
  const end = xml.lastIndexOf('</settings>');
  if (end >= 0) return `${xml.slice(0, end).replace(/\s*$/, '')}\n  ${block}\n${xml.slice(end)}`;
  if (/<settings\b[^>]*\/>/.test(xml)) return xml.replace(/<settings\b([^>]*?)\s*\/>/, `<settings$1>\n  ${block}\n</settings>`);
  return `<settings>\n  ${block}\n</settings>\n`;
}

// Profiles your settings switch on through an <activation> that holds here: an environment
// variable (`env.NAME`, with or without a value, `!` for not), a file that exists or is missing.
// In the sandbox or a VM that variable or file isn't there, so their repositories would be left
// out. A rule Clearsky can't judge here (os, jdk, a system property) leaves the profile alone, and
// so does activeByDefault, which holds in there too.
export function profilesActiveHere(xml, { home, env = process.env, exists = existsSync } = {}) {
  return blocks(uncomment(xml), 'profile').filter((p) => {
    const act = tag(p, 'activation');
    if (!act || !tag(p, 'id') || /<activeByDefault>\s*true\s*</.test(act)) return false;
    const rules = [...act.matchAll(/<(\w+)>/g)].map((m) => m[1]).filter((n) => ['property', 'file', 'os', 'jdk', 'packaging', 'condition'].includes(n));
    if (!rules.length || rules.some((n) => n !== 'property' && n !== 'file')) return false;
    const checks = [];
    const prop = tag(act, 'property');
    if (prop != null) {
      const raw = tag(prop, 'name') || '', value = tag(prop, 'value');
      const not = raw.startsWith('!'), name = not ? raw.slice(1) : raw;
      if (!name.startsWith('env.')) return false;
      const v = env[name.slice(4)];
      const set = v != null && v !== '';
      checks.push(value == null ? set !== not : value.startsWith('!') ? v !== value.slice(1) : v === value);
    }
    const file = tag(act, 'file');
    if (file != null) {
      const there = tag(file, 'exists'), gone = tag(file, 'missing');
      const path = there != null ? expand(there, { home, env }) : gone != null ? expand(gone, { home, env }) : null;
      if (!path) return false;
      checks.push(there != null ? exists(path) : !exists(path));
    }
    return checks.length && checks.every(Boolean);
  }).map((p) => tag(p, 'id'));
}

// Those ids added to <activeProfiles> (once).
export function withActiveProfiles(xml, ids) {
  const on = new Set(blocks(uncomment(xml), 'activeProfile').map((b) => keyOf('activeProfile', b)));
  const add = ids.filter((id) => !on.has(id));
  return add.length ? intoSection(xml, 'activeProfiles', add.map((id) => `<activeProfile>${id}</activeProfile>`).join('\n    ')) : xml;
}

// The settings as Maven here sees them, in one file: a project's own settings (named in the
// .mvn/maven.config of one of `dirs`) or yours, the global settings under them, and the profiles
// active here switched on. null when there are none at all.
// `global`: the global settings' path (default: found as Maven would), or null for none.
export function hostSettingsXml({ home, dirs = [], env = process.env, global = globalSettingsPath(env), exists = existsSync } = {}) {
  const read = (f) => { try { return f ? readFileSync(f, 'utf8') : null; } catch { return null; } };
  const project = dirs.filter(Boolean).map(projectSettingsPath).find(Boolean);
  let xml = (project && read(project)) ?? read(join(home, '.m2', 'settings.xml'));
  const g = read(global);
  if (g && /<(server|mirror|profile|activeProfile)>/.test(uncomment(g).replace(/<mirror>[\s\S]*?<\/mirror>/g, (b) => (isBlocker(b) ? '' : b)))) xml = mergeGlobalSettings(xml, g);
  if (xml == null) return null;
  return withActiveProfiles(xml, profilesActiveHere(xml, { home, env, exists }));
}

// Where chats' Maven puts what it downloads, in the sandbox and in the VMs (lib/vm.mjs copies it
// into each VM and back): Clearsky's own folder, not your repository, which a chat only reads.
export const mavenCache = (home) => join(home, '.cache', 'clearsky', 'vm', 'm2');
// Maven in the sandbox reads your repository but can't write it, so anything not downloaded yet
// failed ("AccessDeniedException"), and a chat then tried offline and failed on the dependencies,
// concluding the sandbox has no Maven cache. Maven 3.9's chained local repository fixes that:
// downloads go to `cache` (writable), and your repository is read after it (the tail), as in the VM.
// Older Maven ignores the tail and downloads everything into `cache`. Returns MAVEN_ARGS to add,
// or '' when a path has a space (MAVEN_ARGS is split on spaces).
export function sandboxRepoArgs({ home, env = process.env, xml, cache = mavenCache(home) }) {
  const tail = localRepository({ home, env, xml });
  if (/\s/.test(cache + tail) || resolve(cache) === resolve(tail)) return '';
  return `-Dmaven.repo.local=${cache} -Dmaven.repo.local.tail=${tail} -Dmaven.repo.local.tail.ignoreAvailability=true`;
}

// Where Maven keeps downloads here: <localRepository> in your settings, else ~/.m2/repository.
// The VM gets that folder as its read-only fallback.
export function localRepository({ home, env = process.env, xml } = {}) {
  if (xml === undefined) { try { xml = readFileSync(join(home, '.m2', 'settings.xml'), 'utf8'); } catch { xml = ''; } }
  const set = tag(uncomment(xml), 'localRepository');
  const path = set && expand(set, { home, env });
  return path ? resolve(home, path) : join(home, '.m2', 'repository');
}
