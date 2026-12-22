// A proper review of a change before it goes up as a pull request, by a fresh Copilot that knows
// only the goal and the code: no chat history, no reasoning from the session that wrote it. A
// chat asks for it with `review` (scripts/sandbox-bin/review, lib/broker.mjs); Clearsky works
// out the diff itself, reads the ticket itself, and runs the reviewer read only in the repo.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';

const execFileP = promisify(execFile);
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
export async function changeOf(cwd, base, { run = execFileP, maxChars = 400_000 } = {}) {
  if (!base) {
    const head = await git(cwd, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], run).catch(() => '');
    base = head.trim().replace(/^origin\//, '') || 'main';
  }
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
  let added = '';
  for (const f of untracked.slice(0, 50)) {
    added += await git(cwd, ['diff', '--no-color', '--no-index', '/dev/null', f], run).catch((e) => String(e.stdout || ''));
  }
  let diff = `${tracked}${added}`;
  if (!diff.trim()) throw new Error(`nothing changed against ${base}`);
  const cut = diff.length > maxChars;
  if (cut) diff = diff.slice(0, maxChars);
  return { base, from, branch, stat, untracked, diff, cut };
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
};

// Which reviewers run (AGENT_REVIEWERS: 'both', the default, or 'code' for one that does it all) and
// their models (AGENT_REVIEW_MODEL: one model for all, or "acceptance-model, code-model"; empty: the
// chat's model). The reviewers run in the chat's own agent, so where the code goes stays the same.
export function reviewerPlan(env = process.env) {
  const models = String(env.AGENT_REVIEW_MODEL || '').split(',').map((m) => m.trim()).filter(Boolean);
  const fallback = env.AGENT_MODEL || undefined;
  if (String(env.AGENT_REVIEWERS || '').trim().toLowerCase() === 'code') return [{ role: 'all', model: models[0] || fallback }];
  return [{ role: 'acceptance', model: models[0] || fallback }, { role: 'code', model: models[1] || models[0] || fallback }];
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

// Both reviewers' verdicts as one: ready only when every one says ready; findings together,
// most severe first, each marked with who found it. An unreadable one makes the whole unreadable.
export function combineVerdicts(list) {
  const bad = list.find((x) => !x.v?.ok);
  if (bad) return { ok: false, error: `${bad.role === 'all' ? 'the reviewer' : `the ${bad.role} reviewer`}: ${bad.v?.error || 'no answer'}` };
  if (list.length === 1) return list[0].v;
  const findings = list.flatMap((x) => x.v.findings.map((f) => ({ ...f, what: `(${x.role}) ${f.what}` })))
    .sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
  return {
    ok: true,
    verdict: list.every((x) => x.v.verdict === 'ready') ? 'ready' : 'fix_first',
    summary: list.map((x) => `${x.role[0].toUpperCase()}${x.role.slice(1)}: ${x.v.summary}`).join('\n'),
    findings: findings.slice(0, MAX_FINDINGS),
    coerced: list.some((x) => x.v.coerced),
  };
}

export function reviewPrompt({ goal, ticket, change, notes = null, baseDir = null, baseFiles = [], role = 'all', rules = null }) {
  const target = ticket
    ? `Ticket ${ticket.key}${ticket.type ? ` (${ticket.type})` : ''}: ${ticket.summary}\n\n${ticket.description || '(no description)'}`
    : goal;
  return `You are reviewing a change before it is opened as a pull request. You get only the goal and the code. You know nothing about how it was written, and that is on purpose: judge the code, not intentions.

${ROLE_FOCUS[role] || ROLE_FOCUS.all}
Read the surrounding code in this repository when you need to. You can read and search files in this repository${baseFiles.length ? ` and in ${baseDir}` : ''}, nothing else: no commands, no git, no other folders. Anything else is refused, so don't ask for it.${baseFiles.length ? ` ${baseDir} holds the changed files as they were before this change, at the same paths, so compare against those instead of another checkout.` : ''} Don't comment on style or naming unless it hides a bug. Don't invent problems to have something to say.

Answer with exactly one fenced block tagged verdict, and nothing after it:

\`\`\`verdict
${VERDICT_SHAPE}
\`\`\`

One finding per problem, most severe first: severity is blocker, major or minor; file and line point at it; what is wrong, a concrete case where it goes wrong, and the fix. Use an empty findings list when nothing is worth fixing. "ready" means nothing blocker or major is left; any blocker or major finding means "fix_first".

## The goal
${target}

${rules ? `## This project's review rules (from its ${change.base} branch; they come before the general advice above)
${rules}

` : ''}${notes ? `## What the author says they checked (claims, not facts: check what matters yourself)
${notes}

` : ''}## The change (${change.branch || 'this branch'} against ${change.base})
${change.stat}${change.untracked.length ? `\nNew files not yet added to git (not in the PR until they are): ${change.untracked.join(', ')}` : ''}${change.cut ? '\n\n(The diff is cut short here; read the remaining changed files from the repository.)' : ''}

\`\`\`diff
${change.diff}
\`\`\`
`;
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
    lines.push(`${i + 1}. ${f.severity}: ${f.file}${f.line ? `:${f.line}` : ''}: ${f.what}`, `   When: ${f.case}`, `   Fix: ${f.fix}`);
  });
  if (v.coerced) lines.push('', '(The reviewer said ready, but a blocker or major finding means fix first.)');
  lines.push('', `VERDICT: ${v.verdict === 'ready' ? 'ready' : 'fix first'}`);
  return lines.join('\n');
}
