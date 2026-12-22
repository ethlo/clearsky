// A new Jira ticket gets its project and fix version from you. When a chat runs
// `twg jira workitem create` (itself, or through `ticket new`), Clearsky doesn't just let it
// through: the card asks which project it goes in and which fix version it gets. Many Jira setups
// let you set a fix version when a ticket is created but not change it afterwards, so this is the
// one chance to set it. The project goes in as --space, the fix version in --fields-json (merged
// with fields the chat gave there itself).

export const PROJECT = /^[A-Z][A-Z0-9_]+$/;
const NONE = '';

// `twg jira workitem create …`: one ticket (not its help).
export const isCreate = (argv) => Array.isArray(argv) && argv[0] === 'jira' && argv[1] === 'workitem' && argv[2] === 'create'
  && !argv.some((a) => /^(--help|-h)$/.test(a));

// A shell step that is only a new ticket: `twg jira workitem create …`, or `ticket new …` when the
// tracker is Jira (both reach Clearsky's ticket card), maybe after `cd <folder> &&`. In Ask mode the
// agent asks about the step itself first, and then the card asks again: a step like this needs
// only the card. Anything else in the line (another command, a pipe, a redirect, `$(…)`) and it
// isn't one, so the agent's own question stays.
export function ticketCreateStep(command, tracker = 'jira') {
  let words = shellWords(command);
  if (!words) return false;
  if (words[0] === 'cd' && words.length > 3 && words[2] === '&&') words = words.slice(3);
  if (words.includes('&&')) return false;
  const bin = String(words[0] || '').split('/').pop();
  if (bin === 'twg') return isCreate(words.slice(1));
  return bin === 'ticket' && words[1] === 'new' && tracker === 'jira' && !words.some((w) => /^(--help|-h)$/.test(w));
}
// A plain command's words, with its quotes taken off; null when the shell would do more with it
// (operators other than one `&&`, redirects, expansions, globs left aside as plain words).
export function shellWords(command) {
  const s = String(command || '').trim();
  const words = [];
  let w = null, i = 0;
  const push = () => { if (w !== null) words.push(w); w = null; };
  while (i < s.length) {
    const ch = s[i];
    if (ch === "'") { const end = s.indexOf("'", i + 1); if (end < 0) return null; w = (w ?? '') + s.slice(i + 1, end); i = end + 1; continue; }
    if (ch === '"') {
      let j = i + 1, out = '';
      for (; j < s.length && s[j] !== '"'; j++) {
        if (s[j] === '$' || s[j] === '`') return null;
        if (s[j] === '\\' && j + 1 < s.length && '"\\$`'.includes(s[j + 1])) { out += s[++j]; continue; }
        out += s[j];
      }
      if (j >= s.length) return null;
      w = (w ?? '') + out; i = j + 1; continue;
    }
    if (ch === '\\') { if (i + 1 >= s.length || s[i + 1] === '\n') return null; w = (w ?? '') + s[i + 1]; i += 2; continue; }
    if (ch === ' ' || ch === '\t') { push(); i++; continue; }
    if (ch === '&' && s[i + 1] === '&') { push(); words.push('&&'); i += 2; continue; }
    if (';&|<>$`()\n\r{}'.includes(ch)) return null;
    w = (w ?? '') + ch; i++;
  }
  push();
  return words;
}

const FLAGS = {
  '--summary': 'summary', '--space': 'project', '--project': 'project', '--type': 'type',
  '--assignee': 'assignee', '--fields-json': 'fieldsJson', '--fields-json-input': 'fieldsJsonInput',
};

// The create command's flags, by what they are: { summary, project, type, fieldsJson, … }.
export function createFlags(argv) {
  const o = { rest: [] };
  for (let i = 3; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const flag = eq > 0 ? a.slice(0, eq) : a;
    const k = FLAGS[flag];
    if (!k) { o.rest.push(a); continue; }
    const v = eq > 0 ? a.slice(eq + 1) : argv[++i];
    if (v === undefined) { o.rest.push(a); continue; }
    o[k] = v;
  }
  return o;
}

// What the card shows about the ticket: its project as the chat gave it, summary and type.
export function createSummary(argv) {
  const o = createFlags(argv);
  return { project: PROJECT.test(o.project || '') ? o.project : null, summary: o.summary || null, type: o.type || null };
}

// The versions a new ticket can get: unreleased ones, soonest first (all of them when none is).
export function openVersions(list = []) {
  const live = list.filter((v) => v && v.name && !v.released && !v.archived);
  return (live.length ? live : list.filter((v) => v && v.name && !v.archived)).map((v) => ({ name: v.name, releaseDate: v.releaseDate || null, released: !!v.released }));
}

// The card's fields: project (the one the chat named first, then this chat's, then starred) and
// fix version (optional: not every project uses them), with each project's own versions. `versions` maps a project to its list, or to
// null when Clearsky couldn't read them.
export function ticketFields({ project, chatProjects = [], starred = [], versions = {} }) {
  const keys = [...new Set([project, ...chatProjects, ...starred].filter((k) => PROJECT.test(k || '')))];
  return [
    { name: 'project', label: 'Project', value: keys[0] || '', options: keys.map((k) => ({ value: k, label: k })) },
    { name: 'version', label: 'Fix version', value: NONE, by: 'project',
      choices: Object.fromEntries(keys.map((k) => [k, [
        ...(versions[k] || []).map((v) => ({ value: v.name, label: v.releaseDate ? `${v.name} (${v.releaseDate.slice(0, 10)})` : v.name })),
        { value: NONE, label: 'No fix version' },
      ]])),
      notes: Object.fromEntries(keys.filter((k) => versions[k] == null).map((k) => [k, 'Clearsky couldn\'t read this project\'s versions.'])) },
  ];
}

// Your answer, checked against what the card offered: { project, version } or null.
export function pickedTicket(fields, values) {
  if (!values || typeof values !== 'object') return null;
  const [p, v] = fields;
  const project = String(values.project ?? '');
  if (!p.options.some((o) => o.value === project)) return null;
  const version = typeof values.version === 'string' ? values.version : NONE; // not every project has versions
  if (!(v.choices[project] || []).some((o) => o.value === version)) return null;
  return { project, version: version || null };
}

// The command to run for your answer: the chat's own command in the project you picked (as
// --space), with the fix version added to its --fields-json (a --fields-json-input file is read
// with `readFile`, relative to `cwd`, and merged in). Throws when it can't be built.
export function ticketArgv(argv, { project, version, me = null }, { readFile, cwd = null } = {}) {
  // `--assignee @me` as your own account (`me`, when Clearsky found it).
  if (me) argv = argv.map((a, i) => (a === '@me' && argv[i - 1] === '--assignee' ? me : a === '--assignee=@me' ? `--assignee=${me}` : a));
  const o = createFlags(argv);
  const abs = (f) => (f.startsWith('/') || !cwd ? f : `${cwd.replace(/\/$/, '')}/${f}`);
  let fields = null;
  if (version) {
    try {
      fields = o.fieldsJson != null ? JSON.parse(o.fieldsJson) : o.fieldsJsonInput != null ? JSON.parse(readFile(abs(o.fieldsJsonInput))) : {};
    } catch (e) { throw new Error(`can't read ${o.fieldsJsonInput ?? '--fields-json'} as JSON (${e.message})`); }
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('--fields-json isn\'t a set of fields');
    fields.fixVersions = [{ name: version }];
  }
  const out = argv.slice(0, 3);
  for (let i = 3; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const flag = eq > 0 ? a.slice(0, eq) : a;
    const takes = flag in FLAGS;
    if (takes && eq < 0) i++;
    if (flag === '--space' || flag === '--project') continue;
    if (fields && (flag === '--fields-json' || flag === '--fields-json-input')) continue;
    // A fix version given as a single field is replaced by the one you picked.
    if (fields && flag === '--field') { const v = eq > 0 ? a.slice(eq + 1) : argv[i + 1]; if (/^fixVersions=/.test(v || '')) { if (eq < 0) i++; continue; } }
    out.push(a);
    if (takes && eq < 0 && argv[i] !== undefined) out.push(argv[i]);
  }
  if (!o.summary) throw new Error('the ticket has no summary (--summary)');
  return [...out, '--space', project, ...(fields ? ['--fields-json', JSON.stringify(fields)] : [])];
}
