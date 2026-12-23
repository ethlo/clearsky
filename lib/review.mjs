// A proper review of a change before it goes up as a pull request, by a fresh Copilot that knows
// only the goal and the code: no chat history, no reasoning from the session that wrote it. A
// chat asks for it with `review` (scripts/sandbox-bin/review, lib/broker.mjs); Clearsky works
// out the diff itself, reads the ticket itself, and runs the reviewer read only in the repo.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';

const execFileP = promisify(execFile);
const UNTRACKED_NAMES = 200; // new files named in the prompt at most
export const NOTES_MAX = 1500;

export const USAGE = `review [--base <branch>] [--ticket <KEY>] [--goal "<what the change is for>"] [--notes "<checks you ran>"]

A fresh reviewer, which knows only the goal and the code, reviews this branch's changes
against <base> (default: the repo's default branch), including uncommitted ones.
--ticket   the ticket the change is for (ABC-123 in Jira, owner/name#12 on GitHub); Clearsky reads
           its summary and description
--goal     the goal in a sentence or two, when there's no ticket (at most 600 characters)
--notes    the checks you ran and what's still untested (at most 1500 characters); the reviewer
           sees them as claims to check, not as facts
Findings come back most severe first, ending with VERDICT: ready or VERDICT: fix first.`;

export function parseReviewArgs(argv = []) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = argv[i + 1];
    if (a === 'help' || a === '--help' || a === '-h') return { help: true };
    if (a === '--base' && v) { o.base = v; i++; continue; }
    if (a === '--ticket' && v) { o.ticket = /^[a-z][a-z0-9_]+-\d+$/i.test(v) ? v.toUpperCase() : v; i++; continue; }
    if (a === '--goal' && v != null) { o.goal = v; i++; continue; }
    if (a === '--notes' && v != null) { o.notes = v; i++; continue; }
    return { error: `unknown argument ${a}` };
  }
  if (o.base && !/^[\w./-]+$/.test(o.base)) return { error: 'bad --base' };
  if (o.ticket && !/^[A-Z][A-Z0-9_]+-\d+$/.test(o.ticket) && !/^[\w-][\w.-]*\/[\w-][\w.-]*#\d+$/.test(o.ticket)) return { error: 'bad --ticket (like ABC-123, or owner/name#12 for a GitHub issue)' };
  if (o.goal != null) {
    o.goal = String(o.goal).trim();
    if (o.goal.length > 600) return { error: '--goal is at most 600 characters: the goal, not how it was done' };
  }
  if (o.notes != null) {
    o.notes = String(o.notes).trim();
    if (o.notes.length > NOTES_MAX) return { error: `--notes is at most ${NOTES_MAX} characters: the checks you ran, not how you wrote it` };
    if (!o.notes) delete o.notes;
  }
  if (!o.ticket && !o.goal) return { error: 'say what the change is for: --ticket KEY, or --goal "…"' };
  return o;
}

const git = (cwd, args, run) => run('git', ['-C', cwd, ...args], { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 }).then((r) => String(r.stdout));

// The change: this branch against where it left <base>, uncommitted edits and new files too.
// <base> is fetched first, so the change is measured against the base as it is now, not as this
// clone last saw it; without a network the local copy is used. Every new file counts: they are
// added to the diff until it reaches maxChars, and the rest are named so the reviewer reads them.
export async function changeOf(cwd, base, { run = execFileP, maxChars = 400_000 } = {}) {
  if (!base) {
    const head = await git(cwd, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], run).catch(() => '');
    base = head.trim().replace(/^origin\//, '') || 'main';
  }
  const fetched = await git(cwd, ['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`], run).then(() => true, () => false);
  let from = null;
  for (const ref of [`origin/${base}`, base]) {
    from = (await git(cwd, ['merge-base', ref, 'HEAD'], run).catch(() => '')).trim();
    if (from) break;
  }
  if (!from) throw new Error(`can't find ${base} in this repo (try --base)`);
  const branch = (await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], run).catch(() => '')).trim();
  const tracked = await git(cwd, ['diff', '--no-color', '--find-renames', from], run);
  const stat = (await git(cwd, ['diff', '--stat=200', from], run)).trim();
  const untracked = (await git(cwd, ['ls-files', '--others', '--exclude-standard'], run)).split('\n').filter(Boolean);
  let diff = tracked, cut = diff.length > maxChars;
  for (const f of untracked) {
    if (cut) break;
    diff += await git(cwd, ['diff', '--no-color', '--no-index', '--', '/dev/null', f], run).catch((e) => String(e.stdout || ''));
    cut = diff.length > maxChars;
  }
  if (!diff.trim() && !untracked.length) throw new Error(`nothing changed against ${base}`);
  if (cut) diff = diff.slice(0, maxChars);
  return { base, from, branch, stat, untracked, diff, cut, fetched };
}

// The base side of the change: the files it modifies, deletes or renames, as they were at the
// merge-base, written under `dir`. A reviewer often wants the old version of a file, and the
// obvious place for it (your main checkout, when the branch is in a worktree) is outside what
// it may read. Returns the paths written.
export async function writeBaseFiles(cwd, change, dir, { run = execFileP, max = 200 } = {}) {
  if (!change.from) return [];
  const names = (await git(cwd, ['diff', '--name-only', '--no-renames', '--diff-filter=MDT', change.from], run)).split('\n').filter(Boolean).slice(0, max);
  const done = [];
  for (const f of names) {
    const out = resolve(dir, f);
    if (!out.startsWith(`${resolve(dir)}${sep}`)) continue;
    try {
      const text = await git(cwd, ['show', `${change.from}:${f}`], run);
      await mkdir(dirname(out), { recursive: true });
      await writeFile(out, text);
      done.push(f);
    } catch { /* binary or gone: skip */ }
  }
  return done;
}

// Other branches the reviewers may read, named in the project's rules (.clearsky/review.md on the
// base branch, so a chat can't widen it): lines like
//   Branches: v3.0, v2.22, release/*
//   Branch paths: .github/ scripts/ci
// A shared workflow on main is used from release branches it can't see; with these lines the
// reviewers get a read-only copy of each such branch, as it is on origin, next to the repo.
// Names may hold a * (newest version first, at most BRANCHES_MAX); paths narrow the copy.
export const BRANCHES_MAX = 8;
const BRANCH_RE = /^[\w.*-]+(?:\/[\w.*-]+)*$/;
const PATH_RE = /^[\w.-]+(?:\/[\w.-]+)*\/?$/;
export function branchRules(rules) {
  const out = { branches: [], paths: [] };
  for (const line of String(rules || '').split('\n')) {
    const m = line.match(/^\s*(?:[-*]\s+)?(branch paths|branches)\s*:\s*(.*)$/i);
    if (!m) continue;
    const list = m[2].replace(/`/g, '').split(/[\s,]+/).filter(Boolean).filter((x) => !x.split('/').includes('..'));
    if (m[1].toLowerCase() === 'branches') out.branches.push(...list.filter((x) => BRANCH_RE.test(x)));
    else out.paths.push(...list.filter((x) => PATH_RE.test(x) && !x.startsWith('/')));
  }
  out.branches = [...new Set(out.branches)];
  out.paths = [...new Set(out.paths)];
  return out;
}

// The branches to copy: names as listed, a * matching within one path part, newest version first
// (v3.0 before v2.22 before v2.18), at most `max`. `available` is what origin has.
export function pickBranches(patterns, available, { max = BRANCHES_MAX } = {}) {
  const picked = [];
  for (const p of patterns) {
    if (!p.includes('*')) { if (available.includes(p)) picked.push(p); continue; }
    const re = new RegExp(`^${p.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`);
    picked.push(...available.filter((b) => re.test(b)).sort((a, b) => b.localeCompare(a, 'en', { numeric: true })));
  }
  return [...new Set(picked)].slice(0, max);
}

// A copy of each named branch under `dir`/<name> (a / in the name becomes _), only plain files
// (no links, no submodules), as git has them on origin. A branch over the limits is left out with
// the reason, so the reviewers are told rather than given half of it. Returns [{ branch, dir,
// files }] and [{ branch, why }] as { copies, missing }.
export async function writeBranchFiles(cwd, { branches = [], paths = [] } = {}, dir, { run = execFileP, maxFiles = 3000, maxBytes = 40 * 1024 * 1024, maxFile = 1024 * 1024 } = {}) {
  const copies = [], missing = [];
  if (!branches.length) return { copies, missing };
  const listed = await git(cwd, ['ls-remote', '--heads', 'origin'], run)
    .then((t) => t.split('\n').map((l) => l.split('\t')[1]?.replace(/^refs\/heads\//, '')).filter(Boolean))
    .catch(() => git(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin'], run)
      .then((t) => t.split('\n').map((l) => l.replace(/^origin\//, '')).filter((b) => b && b !== 'HEAD' && b !== 'origin'))
      .catch(() => []));
  const picked = pickBranches(branches, listed);
  for (const p of branches) if (!p.includes('*') && !picked.includes(p) && !listed.includes(p)) missing.push({ branch: p, why: 'origin has no such branch' });
  for (const b of picked) {
    await git(cwd, ['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${b}:refs/remotes/origin/${b}`], run).catch(() => null);
    const ref = `refs/remotes/origin/${b}`;
    let tree;
    try { tree = await git(cwd, ['ls-tree', '-r', '-l', '-z', '--full-tree', ref, '--', ...paths], run); } catch { missing.push({ branch: b, why: 'couldn\'t be read' }); continue; }
    const blobs = tree.split('\0').filter(Boolean).map((l) => {
      const [meta, name] = [l.slice(0, l.indexOf('\t')), l.slice(l.indexOf('\t') + 1)];
      const [mode, type, sha, size] = meta.trim().split(/\s+/);
      return { mode, type, sha, size: Number(size), name };
    }).filter((f) => f.type === 'blob' && (f.mode === '100644' || f.mode === '100755') && f.size <= maxFile);
    const bytes = blobs.reduce((n, f) => n + f.size, 0);
    if (!blobs.length) { missing.push({ branch: b, why: paths.length ? `has nothing under ${paths.join(', ')}` : 'is empty' }); continue; }
    if (blobs.length > maxFiles || bytes > maxBytes) { missing.push({ branch: b, why: `too big to copy (${blobs.length} files${paths.length ? '' : '; name the folders to copy with a "Branch paths:" line'})` }); continue; }
    const out = resolve(dir, b.replace(/\//g, '_'));
    const r = await run('sh', ['-c', 'r="$1"; shift; for s in "$@"; do echo "$s"; done | git -C "$r" cat-file --batch', 'clearsky-branch-copy', cwd, ...blobs.map((f) => f.sha)],
      { encoding: 'buffer', maxBuffer: bytes + blobs.length * 100 + 1024 * 1024, timeout: 120_000 }).catch(() => null);
    const buf = r?.stdout;
    if (!Buffer.isBuffer(buf)) { missing.push({ branch: b, why: 'couldn\'t be read' }); continue; }
    let at = 0, files = 0;
    for (const f of blobs) {
      const nl = buf.indexOf(10, at);
      if (nl < 0) break;
      const [, kind, size] = buf.subarray(at, nl).toString().split(' ');
      const n = Number(size);
      const body = buf.subarray(nl + 1, nl + 1 + n);
      at = nl + 1 + n + 1;
      if (kind !== 'blob') continue;
      const dest = resolve(out, f.name);
      if (!dest.startsWith(`${out}${sep}`)) continue;
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, body);
      files++;
    }
    copies.push({ branch: b, dir: out, files });
  }
  return { copies, missing };
}

// Paths a permission request is about: Copilot puts them in rawInput or in locations.
const askedPaths = (tc = {}) => {
  const r = tc.rawInput || {};
  return [r.path, r.file, r.filePath, r.directory, ...(Array.isArray(r.paths) ? r.paths : []), ...(tc.locations || []).map((l) => l?.path)].filter((x) => typeof x === 'string' && x);
};
// Whether the reviewer may do what it asks: read, search or think, inside the repo or the
// base copies. Returns { ok, what } where `what` says in words what was asked, for the chat.
export function reviewDecision(p, roots) {
  const tc = p?.toolCall || {};
  const kind = tc.kind || 'other';
  const paths = askedPaths(tc);
  const inside = (x) => roots.some((r) => { const a = resolve(roots[0], x); return a === r || a.startsWith(`${r}${sep}`); });
  const ok = ['read', 'search', 'think'].includes(kind) && paths.every(inside);
  const outside = paths.filter((x) => !inside(x));
  const what = kind === 'read' || kind === 'search'
    ? `${kind === 'read' ? 'read' : 'search'} ${outside[0] || paths[0] || 'something'}${outside.length ? ' (outside the repo)' : ''}`
    : `${tc.title || kind}`;
  return { ok, what };
}

// What each reviewer looks at. Two fresh reviewers in parallel by default (AGENT_REVIEWERS),
// each with its own question, as zeroshot's acceptance and code verifiers: one judges the change
// against the goal, the other judges the code. 'all' is the single reviewer that does both.
const GOAL_POINTS = `- Does it do what the goal asks, fully? Anything asked for that is missing or only half done, or done differently from what was asked?
- Do the tests check the asked-for behavior itself, including its failure paths, rather than something near it?
- Is what users or callers see (docs, config, messages, defaults) updated to match?`;
const CODE_POINTS = `- Correctness: bugs, wrong conditions, edge cases (empty, null, large, concurrent, retries, time zones), error handling that hides failures.
- Security: injection, secrets in code or logs, access checks, unsafe input handling.
- Compatibility: API, config, database or message format changes that break callers or need a migration.
- Tests: new behavior without tests, tests that don't really check what they claim.`;
export const ROLE_FOCUS = {
  all: `Review it properly, as a careful senior reviewer would:\n${GOAL_POINTS.split('\n')[0]}\n${CODE_POINTS}`,
  acceptance: `You are the acceptance reviewer: judge the change against the goal. Another reviewer looks for bugs and security problems in the code, so don't hunt for those unless they stop the goal being met.\n${GOAL_POINTS}`,
  code: `You are the code reviewer: judge the code. Another reviewer checks it against the goal, so don't judge whether it does enough; judge whether what it does is right.\n${CODE_POINTS}`,
  // The two hunters of the full pass, as zeroshot's: each looks at the whole change for one kind of problem.
  contracts: `You are the contracts hunter. Other reviewers already judged the goal and the code; look only for broken contracts between the changed code and the code around it. Search the repository for every caller and user of what changed (functions, exports, routes, commands, settings, events, file and message formats) and for what the changed code relies on.
- Does each caller still get what it expects: arguments, return values, errors thrown or returned, null or empty, units, order, sync or async?
- Do renamed or removed names, settings or fields still have users?
- Does the changed code rely on something the code it calls doesn't promise?
Report only a place where two sides disagree, with both sides' file and line.`,
  claims: `You are the claims hunter. Other reviewers already judged the goal and the code; look only for claims that the code doesn't make true.
- Each acceptance criterion or concrete ask in the goal or ticket: is it really done?
- What the author says they checked: does the code or a test show it?
- Comments, docs, help text, setting descriptions and messages in the change: do they say what the code does?
- Test names and their assertions: does each test check what its name says?
Report each claim that disagrees with the code, quoting the claim.`,
};
export const HUNTERS = ['contracts', 'claims'];

// A focused round reports only what is wrong; the full pass also runs the two hunters.
const FOCUSED = 'This is a focused round: report bugs, regressions, security problems, missing parts of the goal and severe inefficiencies. Leave out polish and small improvements.';

// How deep each round goes (AGENT_REVIEW_DEPTH):
// - '' (default): a focused round each time, and the full pass (the hunters too) once the focused
//   round says ready, before that ready counts;
// - 'full': the full pass every round;
// - 'focused': never the hunters.
export function reviewDepth(env = process.env) {
  const v = String(env.AGENT_REVIEW_DEPTH || '').trim().toLowerCase();
  return ['full', 'focused'].includes(v) ? v : 'focused-then-full';
}

// Which reviewers run (AGENT_REVIEWERS: 'both', the default, or 'code' for one that does it all) and
// their models (AGENT_REVIEW_MODEL: one model for all, or "acceptance-model, code-model"; empty: the
// chat's model). The reviewers run in the chat's own agent, so where the code goes stays the same.
export function reviewerPlan(env = process.env) {
  const models = String(env.AGENT_REVIEW_MODEL || '').split(',').map((m) => m.trim()).filter(Boolean);
  const fallback = env.AGENT_MODEL || undefined;
  if (String(env.AGENT_REVIEWERS || '').trim().toLowerCase() === 'code') return [{ role: 'all', model: models[0] || fallback }];
  return [{ role: 'acceptance', model: models[0] || fallback }, { role: 'code', model: models[1] || models[0] || fallback }];
}

// The hunters, on the code reviewer's model (the second of AGENT_REVIEW_MODEL, else the first).
export function hunterPlan(env = process.env) {
  const models = String(env.AGENT_REVIEW_MODEL || '').split(',').map((m) => m.trim()).filter(Boolean);
  return HUNTERS.map((role) => ({ role, model: models[1] || models[0] || env.AGENT_MODEL || undefined }));
}

// The stages of one round, each a list of agents run side by side: the next stage runs only while
// the ones before say ready.
export function reviewStages(env = process.env) {
  const depth = reviewDepth(env), reviewers = reviewerPlan(env), hunters = hunterPlan(env);
  if (depth === 'focused') return [{ plan: reviewers, focused: true }];
  if (depth === 'full') return [{ plan: [...reviewers, ...hunters], focused: false }];
  return [{ plan: reviewers, focused: true }, { plan: hunters, focused: false }];
}

// The project's own review rules: .clearsky/review.md as it is on the base branch, so a chat can't
// change the rules its own change is judged by. At most RULES_MAX characters; null when there are none.
export const RULES_FILE = '.clearsky/review.md';
export const RULES_MAX = 4000;
export async function projectRules(cwd, base, { run = execFileP } = {}) {
  for (const ref of [`origin/${base}`, base]) {
    const text = await git(cwd, ['show', `${ref}:${RULES_FILE}`], run).catch(() => null);
    if (text != null) { const s = text.trim(); return s ? s.slice(0, RULES_MAX) : null; }
  }
  return null;
}

// The reviewers' verdicts as one: their findings together, most severe first, each with an id
// (F1, F2, …) and who found it (`by`). An unreadable one makes the whole unreadable. The verdict is
// Clearsky's, from the findings (verdictOf), not the reviewers' word for it.
export function combineVerdicts(list, { start = 0 } = {}) {
  const bad = list.find((x) => !x.v?.ok);
  if (bad) return { ok: false, error: `${bad.role === 'all' ? 'the reviewer' : `the ${bad.role} ${HUNTERS.includes(bad.role) ? 'hunter' : 'reviewer'}`}: ${bad.v?.error || 'no answer'}` };
  const findings = list.flatMap((x) => x.v.findings.map((f) => ({ ...f, by: [x.role] })))
    .sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity))
    .slice(0, MAX_FINDINGS)
    .map((f, i) => ({ id: `F${start + i + 1}`, ...f }));
  return {
    ok: true,
    verdict: verdictOf(findings),
    summary: list.length === 1 ? list[0].v.summary : list.map((x) => `${x.role[0].toUpperCase()}${x.role.slice(1)}: ${x.v.summary}`).join('\n'),
    findings,
    coerced: list.some((x) => x.v.coerced),
  };
}

// Fix first while any blocker or major finding is left; ready otherwise.
export const blocking = (f) => f.severity !== 'minor';
export const verdictOf = (findings) => (findings.some(blocking) ? 'fix_first' : 'ready');

// What every agent in a review reads about the change: the goal, the project's rules, the
// author's claims and the diff.
function changeSections({ goal, ticket, change, notes = null, rules = null }) {
  const target = ticket
    ? `Ticket ${ticket.key}${ticket.type ? ` (${ticket.type})` : ''}: ${ticket.summary}\n\n${ticket.description || '(no description)'}`
    : goal;
  return `## The goal
${target}

${rules ? `## This project's review rules (from its ${change.base} branch; they come before the general advice above)
${rules}

` : ''}${notes ? `## What the author says they checked (claims, not facts: check what matters yourself)
${notes}

` : ''}## The change (${change.branch || 'this branch'} against ${change.base})
${change.stat}${change.untracked.length ? `\nNew files not yet added to git (not in the PR until they are): ${change.untracked.slice(0, UNTRACKED_NAMES).join(', ')}${change.untracked.length > UNTRACKED_NAMES ? `, and ${change.untracked.length - UNTRACKED_NAMES} more (see git status)` : ''}` : ''}${change.fetched === false ? `\n(${change.base} couldn't be fetched just now, so this is against the clone's last copy of it.)` : ''}${change.cut ? '\n\n(The diff is cut short here; read the remaining changed files from the repository.)' : ''}

\`\`\`diff
${change.diff}
\`\`\`
`;
}

// What the reviewer may read, in words, with the base copies and branch copies when there are any.
const readsLine = (baseDir, baseFiles, branches = null) => {
  const copies = branches?.copies || [], missing = branches?.missing || [];
  const dirs = [...(baseFiles.length ? [baseDir] : []), ...copies.map((x) => x.dir)];
  return `You can read and search files in this repository${dirs.length ? ` and in ${dirs.join(', ')}` : ''}, nothing else: no commands, no git, no other folders. Anything else is refused, so don't ask for it.`
    + `${baseFiles.length ? ` ${baseDir} holds the changed files as they were before this change, at the same paths, so compare against those instead of another checkout.` : ''}`
    + `${copies.length ? ` The project asks you to check its other branches too; each is copied as it is on origin: ${copies.map((x) => `${x.dir} is branch ${x.branch}`).join('; ')}${branches.paths?.length ? ` (only ${branches.paths.join(', ')})` : ''}. Check that the change still works for what those branches have and pass, and report a break there like any other.` : ''}`
    + `${missing.length ? ` These branches the project names couldn't be copied: ${missing.map((x) => `${x.branch} (${x.why})`).join('; ')}; say in the summary that they weren't checked.` : ''}`;
};

export function reviewPrompt({ goal, ticket, change, notes = null, baseDir = null, baseFiles = [], branches = null, role = 'all', rules = null, focused = false }) {
  return `You are reviewing a change before it is opened as a pull request. You get only the goal and the code. You know nothing about how it was written, and that is on purpose: judge the code, not intentions.

${ROLE_FOCUS[role] || ROLE_FOCUS.all}
${focused ? `${FOCUSED}\n` : ''}Read the surrounding code in this repository when you need to. ${readsLine(baseDir, baseFiles, branches)} Don't comment on style or naming unless it hides a bug. Don't invent problems to have something to say.

Answer with exactly one fenced block tagged verdict, and nothing after it:

\`\`\`verdict
${VERDICT_SHAPE}
\`\`\`

One finding per problem, most severe first: severity is blocker, major or minor; file and line point at it; what is wrong, a concrete case where it goes wrong, and the fix. Use an empty findings list when nothing is worth fixing. "ready" means nothing blocker or major is left; any blocker or major finding means "fix_first".

${changeSections({ goal, ticket, change, notes, rules })}`;
}

// ---------------------------------------------------------------- the verdict

// The reviewer answers with one fenced `verdict` block in this shape. Clearsky checks it, not the
// model: a closed set of verdicts and severities, capped sizes, and a "ready" that still lists a
// blocker or major finding counts as "fix first".
export const VERDICT_SHAPE = '{"verdict": "ready" | "fix_first", "summary": "<one or two sentences>", "findings": [{"severity": "blocker" | "major" | "minor", "file": "<path>", "line": <number or null>, "what": "<what is wrong>", "case": "<when it goes wrong>", "fix": "<the fix>"}]}';
export const VERDICTS = ['ready', 'fix_first'];
export const SEVERITIES = ['blocker', 'major', 'minor'];
export const MAX_FINDINGS = 50;
export const MAX_CORRECTIONS = 2; // asks for a well-formed block again at most this often, as zeroshot does
const CAP = { summary: 1000, file: 300, what: 2000, case: 2000, fix: 2000 };
const FINDING_KEYS = new Set(['severity', 'file', 'line', 'what', 'case', 'fix']);

// The last ```verdict block in the answer, checked. Returns { ok: true, verdict, summary, findings,
// coerced } or { ok: false, error } with the error in words the reviewer can act on.
export function parseVerdict(text) {
  const blocks = [...String(text || '').matchAll(/```verdict[^\n]*\n([\s\S]*?)```/g)];
  if (!blocks.length) return { ok: false, error: 'there is no ```verdict block' };
  let v;
  try { v = JSON.parse(blocks.at(-1)[1]); } catch (e) { return { ok: false, error: `the verdict block is not valid JSON (${e.message})` }; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: 'the verdict block must be one JSON object' };
  const extra = Object.keys(v).filter((k) => !['verdict', 'summary', 'findings'].includes(k));
  if (extra.length) return { ok: false, error: `unknown field ${extra[0]} (only verdict, summary and findings)` };
  if (!VERDICTS.includes(v.verdict)) return { ok: false, error: 'verdict must be "ready" or "fix_first"' };
  if (typeof v.summary !== 'string' || !v.summary.trim()) return { ok: false, error: 'summary must be a non-empty string' };
  if (v.summary.length > CAP.summary) return { ok: false, error: `summary is at most ${CAP.summary} characters` };
  if (!Array.isArray(v.findings)) return { ok: false, error: 'findings must be a list (empty when there is nothing to fix)' };
  if (v.findings.length > MAX_FINDINGS) return { ok: false, error: `at most ${MAX_FINDINGS} findings: keep the ones that matter` };
  const findings = [];
  for (const [i, f] of v.findings.entries()) {
    const at = `findings[${i}]`;
    if (!f || typeof f !== 'object' || Array.isArray(f)) return { ok: false, error: `${at} must be an object` };
    const bad = Object.keys(f).find((k) => !FINDING_KEYS.has(k));
    if (bad) return { ok: false, error: `${at} has unknown field ${bad}` };
    if (!SEVERITIES.includes(f.severity)) return { ok: false, error: `${at}.severity must be blocker, major or minor` };
    for (const k of ['file', 'what', 'case', 'fix']) {
      if (typeof f[k] !== 'string' || !f[k].trim()) return { ok: false, error: `${at}.${k} must be a non-empty string` };
      if (f[k].length > CAP[k]) return { ok: false, error: `${at}.${k} is at most ${CAP[k]} characters` };
    }
    if (f.line != null && !(Number.isInteger(f.line) && f.line > 0)) return { ok: false, error: `${at}.line must be a positive whole number or null` };
    findings.push({ severity: f.severity, file: f.file.trim(), line: f.line ?? null, what: f.what.trim(), case: f.case.trim(), fix: f.fix.trim() });
  }
  findings.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
  const blocking = findings.some((f) => f.severity !== 'minor');
  const coerced = v.verdict === 'ready' && blocking;
  return { ok: true, verdict: coerced ? 'fix_first' : v.verdict, summary: v.summary.trim(), findings, coerced };
}

// What the reviewer is told when its block doesn't check out.
export function correctionPrompt(error) {
  return `Your answer can't be read: ${error}. Reply with only the corrected \`\`\`verdict block in this shape, nothing else:\n\n\`\`\`verdict\n${VERDICT_SHAPE}\n\`\`\``;
}

// The checked verdict as the chat reads it: findings most severe first, then the VERDICT line
// that chats and skills already look for.
export function renderVerdict(v) {
  const lines = [v.summary, ''];
  if (!v.findings.length) lines.push('No findings.');
  v.findings.forEach((f, i) => {
    const by = (f.by || []).filter((r) => r !== 'all');
    lines.push(`${i + 1}. ${f.severity}: ${f.file}${f.line ? `:${f.line}` : ''}: ${f.what}${by.length ? ` (${by.join(', ')})` : ''}`, `   When: ${f.case}`, `   Fix: ${f.fix}`);
  });
  const gone = v.dropped?.length || 0;
  if (gone) lines.push('', `(A fresh checker disproved or merged ${gone} more finding${gone === 1 ? '' : 's'} against the code; ${gone === 1 ? 'it is' : 'they are'} left out.)`);
  if (v.unchecked) lines.push('', '(The checker that tries to disprove findings gave no readable answer, so these are unchecked.)');
  if (v.coerced && v.verdict === 'fix_first') lines.push('', '(A reviewer said ready, but a blocker or major finding means fix first.)');
  lines.push('', `VERDICT: ${v.verdict === 'ready' ? 'ready' : 'fix first'}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------- the disprove step

// Reviewers report things that don't hold up: a guard they didn't read, a caller that never passes
// null, the same problem found twice. As zeroshot's code-review finalizer does, one more fresh agent
// tries to disprove each finding against the real code before the chat (or you) sees it. It runs
// only when a blocker or major finding would hold the change back, and checks every finding then.
// It may drop a finding, merge it into an earlier one, or lower its severity; never add or raise.
export const CHECKS_SHAPE = '{"checks": [{"id": "<F1, F2, …>", "holds": true | false, "why": "<the code that shows it, as file:line>", "same_as": "<the id of another finding it repeats, or null>", "severity": "blocker" | "major" | "minor" | null}]}';
const CHECK_KEYS = new Set(['id', 'holds', 'why', 'same_as', 'severity']);
const WHY_MAX = 1000;

export function disprovePrompt({ goal, ticket, change, notes = null, baseDir = null, baseFiles = [], branches = null, rules = null, findings }) {
  const list = findings.map((f) => `${f.id} [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ''}: ${f.what}\n   When: ${f.case}\n   Fix: ${f.fix}`).join('\n');
  return `Other reviewers reviewed a change before it becomes a pull request, and reported the findings below. Your job is to try to disprove each one against the real code, so that only findings that hold up reach the author.

For each finding, read the code it is about and what surrounds it: the callers, the guards and checks before it, the configuration and defaults, the tests. A finding holds only when you can point at the code path where it really goes wrong as described. It does not hold when a guard, a caller or a setting already prevents it, when it misreads the diff, when the code it names doesn't exist or doesn't do that, or when it is about a problem that was there before this change and the change doesn't make worse.
When two findings are the same problem, keep the first and give the other "same_as" with the first one's id. When a finding holds but is less severe than it says, give the lower severity; never a higher one. Don't add findings of your own.
${readsLine(baseDir, baseFiles, branches)}

Answer with exactly one fenced block tagged checks, one entry per finding, and nothing after it:

\`\`\`checks
${CHECKS_SHAPE}
\`\`\`

"why" says in a sentence or two what in the code shows it holds or not, with file:line.

## The findings
${list}

${changeSections({ goal, ticket, change, notes, rules })}`;
}

// The last ```checks block, checked against the finding ids: one entry for each, nothing else.
// Returns { ok: true, checks: { F1: { holds, why, same_as, severity }, … } } or { ok: false, error }.
export function parseChecks(text, ids) {
  const blocks = [...String(text || '').matchAll(/```checks[^\n]*\n([\s\S]*?)```/g)];
  if (!blocks.length) return { ok: false, error: 'there is no ```checks block' };
  let v;
  try { v = JSON.parse(blocks.at(-1)[1]); } catch (e) { return { ok: false, error: `the checks block is not valid JSON (${e.message})` }; }
  if (!v || typeof v !== 'object' || Array.isArray(v) || !Array.isArray(v.checks)) return { ok: false, error: 'the checks block must be one JSON object with a checks list' };
  const extra = Object.keys(v).find((k) => k !== 'checks');
  if (extra) return { ok: false, error: `unknown field ${extra} (only checks)` };
  const known = new Set(ids), checks = {};
  for (const [i, c] of v.checks.entries()) {
    const at = `checks[${i}]`;
    if (!c || typeof c !== 'object' || Array.isArray(c)) return { ok: false, error: `${at} must be an object` };
    const bad = Object.keys(c).find((k) => !CHECK_KEYS.has(k));
    if (bad) return { ok: false, error: `${at} has unknown field ${bad}` };
    if (!known.has(c.id)) return { ok: false, error: `${at}.id must be one of ${ids.join(', ')}` };
    if (checks[c.id]) return { ok: false, error: `${c.id} is checked twice` };
    if (typeof c.holds !== 'boolean') return { ok: false, error: `${at}.holds must be true or false` };
    if (typeof c.why !== 'string' || !c.why.trim()) return { ok: false, error: `${at}.why must be a non-empty string` };
    if (c.why.length > WHY_MAX) return { ok: false, error: `${at}.why is at most ${WHY_MAX} characters` };
    if (c.same_as != null && (!known.has(c.same_as) || c.same_as === c.id)) return { ok: false, error: `${at}.same_as must be another finding's id, or null` };
    if (c.severity != null && !SEVERITIES.includes(c.severity)) return { ok: false, error: `${at}.severity must be blocker, major, minor or null` };
    checks[c.id] = { holds: c.holds, why: c.why.trim(), same_as: c.same_as ?? null, severity: c.severity ?? null };
  }
  const missing = ids.filter((id) => !checks[id]);
  if (missing.length) return { ok: false, error: `no entry for ${missing.join(', ')}: give every finding one` };
  return { ok: true, checks };
}

export function checksCorrection(error) {
  return `Your answer can't be read: ${error}. Reply with only the corrected \`\`\`checks block in this shape, one entry per finding, nothing else:\n\n\`\`\`checks\n${CHECKS_SHAPE}\n\`\`\``;
}

// The findings that hold up, and the ones that don't (with why). A duplicate goes into the finding
// it repeats (both reviewers named in `by`) when that one holds; else it stands on its own. A lower
// severity is taken; a higher one never is.
export function applyChecks(findings, checks) {
  const holder = (f) => checks[f.id]?.holds && !checks[f.id].same_as;
  const kept = new Map(findings.filter((f) => !checks[f.id] || holder(f) || (checks[f.id].holds && !findings.some((g) => g.id === checks[f.id].same_as && holder(g))))
    .map((f) => {
      const lower = checks[f.id]?.severity;
      return [f.id, SEVERITIES.indexOf(lower) > SEVERITIES.indexOf(f.severity) ? { ...f, severity: lower, was: f.severity } : { ...f }];
    }));
  const dropped = [];
  for (const f of findings) {
    if (kept.has(f.id)) continue;
    const c = checks[f.id];
    if (c.holds) {
      const into = kept.get(c.same_as);
      into.by = [...new Set([...(into.by || []), ...(f.by || [])])];
      dropped.push({ ...f, why: c.why, same_as: c.same_as });
    } else dropped.push({ ...f, why: c.why });
  }
  return { findings: [...kept.values()].sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity)), dropped };
}

// ---------------------------------------------------------------- the whole review

// The model of the agent that tries to disprove: the first of AGENT_REVIEW_MODEL (with two, the
// acceptance reviewer's, so it differs from the code reviewer that finds most), else the chat's.
export function disproveModel(env = process.env) {
  return String(env.AGENT_REVIEW_MODEL || '').split(',').map((m) => m.trim()).find(Boolean) || env.AGENT_MODEL || undefined;
}

// One review of a change, stage by stage (reviewStages): the agents of a stage side by side, then,
// when they found something that would hold the change back, the disprove step on all of that
// stage's findings. A later stage (the full pass) runs only while everything before says ready.
// If the disprove step gives no readable answer, every finding stands (marked unchecked): a checker
// that fails never lets a finding through unseen. Clearsky, not a model, decides the verdict from
// what is left. ask(prompt, { role, model, parse, correct }) runs one fresh read-only agent to a
// parsed answer and returns { role, model, v, … }; ctx is what reviewPrompt and disprovePrompt take.
// Returns { v, results, checks, stages }: v as combineVerdicts gives it, plus dropped and
// unchecked; stages: how many ran.
export async function runReview({ stages, ctx, ask, model = disproveModel(), progress = () => {} }) {
  const results = [], checks = [];
  let v = null, ran = 0;
  for (const [i, stage] of stages.entries()) {
    if (i) progress(`the focused review says ready; the full pass (${stage.plan.map((p) => p.role).join(' and ')}) runs before that counts.`);
    ran++;
    const got = await Promise.all(stage.plan.map((p) => ask(reviewPrompt({ ...ctx, role: p.role, focused: stage.focused }), { role: p.role, model: p.model, parse: parseVerdict, correct: correctionPrompt })));
    results.push(...got);
    const s = combineVerdicts(got, { start: v ? v.findings.length + v.dropped.length : 0 });
    if (!s.ok) return { v: s, results, checks, stages: ran };
    let found = { findings: s.findings, dropped: [], unchecked: false };
    if (s.findings.some(blocking)) {
      const ids = s.findings.map((f) => f.id);
      progress(`${s.findings.length} finding${s.findings.length === 1 ? '' : 's'}; a fresh checker is trying to disprove ${s.findings.length === 1 ? 'it' : 'them'} against the code.`);
      const check = await ask(disprovePrompt({ ...ctx, findings: s.findings }), { role: 'disprove', model, parse: (t) => parseChecks(t, ids), correct: checksCorrection });
      checks.push(check);
      found = check.v?.ok ? { ...applyChecks(s.findings, check.v.checks), unchecked: false } : { findings: s.findings, dropped: [], unchecked: true };
    }
    const findings = [...(v?.findings || []), ...found.findings].sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
    v = {
      ok: true, findings, verdict: verdictOf(findings),
      summary: [v?.summary, s.summary].filter(Boolean).join('\n'),
      dropped: [...(v?.dropped || []), ...found.dropped],
      unchecked: !!v?.unchecked || found.unchecked,
      coerced: !!v?.coerced || s.coerced,
    };
    if (v.verdict !== 'ready') break;
  }
  return { v, results, checks, stages: ran };
}

// Findings as the agent log keeps them, for the task page: short, at most 30.
export function findingItems(list, dropped = false) {
  return list.slice(0, 30).map((f) => ({
    severity: f.severity, file: String(f.file).slice(0, 200), line: f.line ?? null, what: String(f.what).slice(0, 300), by: f.by || [],
    ...(dropped && { why: String(f.why || '').slice(0, 300), same_as: f.same_as || null }),
  }));
}
