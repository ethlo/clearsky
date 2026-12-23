// The review loop, run by Clearsky rather than left to the chat. A chat that says its work is done
// (a `DONE:` line) gets a fresh review of its change; "fix first" sends the findings back, and
// when the chat has changed the code, the next round starts by itself. After AGENT_REVIEW_ROUNDS
// rounds (default 3) that still say "fix first", Clearsky stops and it's over to you; a message
// of yours after that allows one more round. Borrowed from zeroshot's enforced verifier loop:
// the agent can't skip the reviewer, ignore its verdict or raise the limit.
//
// Each verdict is tied to the exact change it judged (`changeId`: a git tree of the working
// state, committed or not), so a chat can't review, change more, and pass on the old verdict.
// The record per chat is kept in state.json (lib/state.mjs chatReviews), so a restart keeps it.

export const ROUNDS_DEFAULT = 3;

export function reviewRounds(env = process.env) {
  const s = String(env.AGENT_REVIEW_ROUNDS ?? '').trim();
  const n = Math.floor(Number(s));
  return s && Number.isFinite(n) ? Math.min(Math.max(n, 0), 6) : ROUNDS_DEFAULT; // 0: no automatic reviews, no limit
}

// Which PRs need a ready review first (AGENT_REVIEW_REQUIRED): 'ready-prs' (default: drafts go
// up freely, so CI can run early), 'all-prs', or 'off'.
export function reviewRequired(env = process.env) {
  const v = String(env.AGENT_REVIEW_REQUIRED || '').trim().toLowerCase();
  return ['all-prs', 'off'].includes(v) ? v : 'ready-prs';
}
export const needsReview = (opening, required) => !!opening && required !== 'off' && (required === 'all-prs' || !opening.draft);
// Whether a chat's record says ready for exactly this change. A ready you forced on the board
// skips the reviewers; unless you also skipped the before-done check, a failing check still holds.
export const readyFor = (rec, id, { checkFailed = false } = {}) => !!id && rec?.changeId === id && rec.verdict === 'ready' && !(rec.forced && !rec.skipCheck && checkFailed);
export const HOLD_REASON = 'no ready review for this change yet: the chat gets one by ending with a DONE: line, or Allow opens it anyway';

// The chat says it's done: a line starting with `DONE:` in its last answer.
export function saidDone(text) {
  return /^\s*\**DONE:\**\s*\S/m.test(String(text || ''));
}

// A shell script for the chat's sandbox that prints the change id of the repo in $1: the tree
// `git add -A` would make, in a throwaway index, so committing or pushing doesn't change it,
// any edit does, and ignored files don't count. The repo's hooks and monitor stay off.
export const CHANGE_ID_SCRIPT = [
  'set -e',
  'f=$(mktemp)',
  'rm -f "$f"',
  'export GIT_INDEX_FILE="$f"',
  "trap 'rm -f \"$f\"' EXIT",
  'r="$1"',
  'git -C "$r" -c core.fsmonitor=false -c core.hooksPath=/dev/null read-tree HEAD 2>/dev/null || git -C "$r" read-tree --empty',
  'git -C "$r" -c core.fsmonitor=false -c core.hooksPath=/dev/null add -A',
  'git -C "$r" -c core.fsmonitor=false -c core.hooksPath=/dev/null write-tree',
].join('\n');

// run: an execFile-like function (the chat's sandbox). Returns the tree id, or null.
export async function changeId(run, root) {
  try {
    const r = await run('sh', ['-c', CHANGE_ID_SCRIPT, 'clearsky-change-id', root], { timeout: 60_000, maxBuffer: 1024 * 1024 });
    const id = String(r.stdout || '').trim().split('\n').pop();
    return /^[0-9a-f]{40,64}$/.test(id) ? id : null;
  } catch { return null; }
}

// The round a new review of `id` is: the next one after a "fix first" on another change, the
// same one again for the same change (or after a review that gave no verdict), else 1.
export function roundFor(rec, id) {
  if (!rec) return 1;
  if (rec.verdict === 'fix_first') return rec.changeId === id ? rec.round : rec.round + 1;
  if (!rec.verdict) return rec.round || 1; // failed or cut off by a restart: that round again
  return 1; // ready before: new work starts a new loop
}

// The rounds this record may have: the setting plus one per "one more round" from you.
export const limitOf = (rec, rounds) => rounds + (rec?.extra || 0);

// What a finished turn calls for:
// - 'review': start a review round now;
// - 'limit': the limit is reached with the change still "fix first": stop and tell (once per change);
// - null: nothing.
// done: the chat said it's done this turn. id: the change id now (null: not a repo, or unknown).
export function nextStep(rec, { id, done, rounds }) {
  if (!id || !rounds) return null;
  if (!rec) return done ? 'review' : null;
  if (rec.status === 'running') return null;
  if (rec.verdict === 'ready') return rec.changeId !== id && done ? 'review' : null;
  if (rec.verdict === 'fix_first') {
    if (rec.changeId === id) return null; // nothing changed since the verdict: the chat said why, or it's on you
    if (rec.round >= limitOf(rec, rounds)) return rec.limitAt === id ? null : 'limit';
    return 'review';
  }
  return done ? 'review' : null; // no verdict last time: again once it says it's done
}

// Tickets named in what you typed, in order, once each: Jira keys (ABC-12, also inside a pasted
// link) and GitHub issues (owner/name#12).
export function namedTickets(text) {
  const t = String(text || '');
  const hits = [...t.matchAll(/(?<![\w-])[A-Z][A-Z0-9_]+-\d+(?![\w-])/g), ...t.matchAll(/(?<![\w/#.-])[\w-][\w.-]*\/[\w-][\w.-]*#\d+(?![\w-])/g)];
  return [...new Set(hits.sort((a, b) => a.index - b.index).map((m) => m[0]))];
}

// The ticket an automatic review judges the change against: the one the chat was started on,
// else the first you named in your messages to it (a blank chat told "do ABC-12"; tickets the
// chat creates itself, like sub-tasks, aren't named by you). refs: 'issue:KEY' / 'gh:o/n#1'.
export function goalTicket({ refs = [], named = [], tracker = 'jira' } = {}) {
  const pre = tracker === 'github' ? 'gh:' : 'issue:';
  const started = (refs || []).find((k) => k.startsWith(pre));
  if (started) return started.slice(pre.length);
  const ok = tracker === 'github' ? /^[\w-][\w.-]*\/[\w-][\w.-]*#\d+$/ : /^[A-Z][A-Z0-9_]+-\d+$/;
  return (named || []).find((k) => ok.test(k)) || null;
}

// A message of yours after the limit: one more round.
export function grantRound(rec) {
  if (!rec?.limitAt) return null;
  const { limitAt, ...rest } = rec;
  return { ...rest, extra: (rec.extra || 0) + 1 };
}

// After a restart, a review that was running gave no verdict: its round runs again.
export function afterRestart(rec) {
  return rec?.status === 'running' ? { ...rec, status: 'interrupted', verdict: null } : rec;
}

// What the chat is told after an automatic round.
export function findingsMessage(rendered, { round, limit }) {
  return `[Clearsky] Review round ${round} of ${limit} says fix first. A fresh reviewer, which saw only the goal and the code, found:\n\n${rendered}\n\n`
    + 'Check each finding against the code. Fix the ones that hold up and say in one line why you skip the others. '
    + 'When you are done, end with a DONE: line again; Clearsky then reviews the new change.';
}
export function limitMessage({ round }) {
  return `[Clearsky] The review still says fix first after ${round} round${round === 1 ? '' : 's'}, which is the limit. `
    + 'Stop changing the code now: tell the user in a few lines what the reviewer still finds and what you think of it. The user decides what happens next.';
}
