// Where each task stands. A task is a chat on one fixed pipeline, the same for every repo:
//
//   Working → Checks → Review ─ready→ Ready → PR opened → CI and reviewers → Merged
//               ↑        │fix first
//               └─ Fix ←─┘   (round N still fix first → Needs you)
//
// The stage is worked out fresh from what Clearsky already keeps: the chat's status, its review
// record (lib/review-loop.mjs), its last before-done check, and the PRs the GitHub module fetched.
// There is no store of its own. The last three stages are GitHub's facts.

// Talks and tasks. A chat is a talk (a question, a discussion) unless it is a defined piece of
// work: one started on a ticket or PR, or one you made a task. Only tasks go into the review loop
// (a DONE: line starts a review), get a stage chip and a card on the Tasks board. `explicit` is
// what you chose ('task', 'talk' or nothing); `refs` the items it was started on.
export function kindOf({ explicit = null, refs = [] } = {}) {
  if (explicit === 'task' || explicit === 'talk') return explicit;
  return refs.some((k) => /^(issue|pr|gh):/.test(k)) ? 'task' : 'talk';
}

export const STAGES = [
  { id: 'working', label: 'Working' },
  { id: 'checks', label: 'Checks' },
  { id: 'review', label: 'Review' },
  { id: 'fix', label: 'Fix' },
  { id: 'ready', label: 'Ready' },
  { id: 'needs', label: 'Needs you' },
  { id: 'pr', label: 'PR opened', github: true },
  { id: 'ci', label: 'CI and reviewers', github: true },
  { id: 'merged', label: 'Merged', github: true },
];
export const STAGE_IDS = STAGES.map((s) => s.id);

// t: { status: 'working'|'needs-you'|'background'|'waiting'|'closed', review: the chat's review
// record or null, check: { state: 'running'|'passed'|'failed' } or null, prs: [{ state: 'open'|'merged'|'closed',
// draft, ci, pendingReviewers, changesRequested, approvals }] }. Returns a stage id.
export function stageOf(t = {}) {
  const rec = t.review || null, prs = t.prs || [];
  const busy = t.status === 'working' || t.status === 'background';
  if (t.status === 'needs-you') return 'needs';
  if (rec?.status === 'running') return 'review';
  if (t.check?.state === 'running') return 'checks';
  if (rec?.limitAt) return 'needs';
  if (busy) return rec?.verdict === 'fix_first' ? 'fix' : 'working';
  const open = prs.filter((p) => p.state === 'open');
  if (open.length) return open.some((p) => !p.draft && (p.ci || p.pendingReviewers?.length || p.approvals?.length || p.changesRequested?.length)) ? 'ci' : 'pr';
  // Merged only when GitHub says a PR of it was merged; a closed one leaves the task where its review is.
  if (prs.some((p) => p.state === 'merged')) return 'merged';
  if (rec?.verdict === 'ready') return 'ready';
  if (rec?.verdict === 'fix_first') return 'fix';
  return 'working';
}

// The chip on a Work row and the chat header: { text, tone } with tone good, bad, wait or none.
export function chipOf(t = {}, stage = stageOf(t)) {
  const rec = t.review || null;
  const of = rec?.round ? ` ${rec.round}/${rec.limit || rec.round}` : '';
  const pr = (t.prs || []).find((p) => p.state === 'open');
  switch (stage) {
    case 'review': return { text: `Review${of}: reading`, tone: 'wait' };
    case 'checks': return { text: 'Checks running', tone: 'wait' };
    case 'fix': return { text: `Review${of}: fix first`, tone: 'bad' };
    case 'ready': return rec?.forced ? { text: 'Ready: forced by you', tone: 'good' } : { text: `Review${of}: ready`, tone: 'good' };
    case 'needs': return rec?.limitAt ? { text: `Review${of}: needs you`, tone: 'bad' } : { text: 'Needs you', tone: 'bad' };
    case 'pr': return { text: pr?.draft ? 'Draft PR' : 'PR opened', tone: 'none' };
    case 'ci': {
      if (pr?.ci === 'FAILURE' || pr?.ci === 'ERROR') return { text: 'CI failing', tone: 'bad' };
      if (pr?.changesRequested?.length) return { text: 'Changes requested', tone: 'bad' };
      if (pr?.ci === 'PENDING' || pr?.ci === 'EXPECTED') return { text: 'CI running', tone: 'wait' };
      if (pr?.approvals?.length) return { text: 'Approved', tone: 'good' };
      return { text: pr?.pendingReviewers?.length ? 'Waiting for reviewers' : 'CI passed', tone: pr?.pendingReviewers?.length ? 'wait' : 'good' };
    }
    case 'merged': return { text: 'Merged', tone: 'good' };
    default: return t.check?.state === 'failed' ? { text: 'Checks failed', tone: 'bad' } : { text: 'Working', tone: 'none' };
  }
}

// The rounds of one chat, oldest first, from its agent log entries (newest first, as readWrites
// gives them): each review round and each before-done check, with its change id and result.
export function timelineOf(entries = []) {
  return [...entries].reverse().filter((e) => e.where === 'review' || e.where === 'check' || e.where === 'move').map((e) => (e.where === 'move'
    ? { at: e.at, kind: 'move', from: e.from || null, to: e.to || null, note: e.note || null, skipCheck: !!e.skipCheck }
    : e.where === 'review'
    ? { at: e.at, kind: 'review', round: e.round || null, change: e.change ? String(e.change).slice(0, 8) : null, auto: !!e.auto,
      verdict: e.decided === 'reviewed' ? (e.verdict === 'ready' ? 'ready' : 'fix_first') : null, findings: e.findings ?? null,
      reviewers: Array.isArray(e.reviewers) ? e.reviewers.map((r) => ({ role: r.role, model: r.model || null, verdict: r.verdict || null })) : [] }
    : { at: e.at, kind: 'check', what: String(e.what || '').slice(0, 200), passed: e.decided === 'passed', code: e.code ?? null }));
}

// Where a ref's fact is kept: by number, or by branch and since (lib/modules/github.mjs prFacts).
export const factKey = (k) => (k.number ? `${k.repo}#${k.number}` : `${k.repo}@${k.branch}@${k.since || ''}`);

// The PRs of a chat as stageOf wants them: `known` [{ repo, number? | branch, since? }] from the
// agent log, matched to `open` (the GitHub module's open PRs, yours) and `facts` (Map factKey ->
// what GitHub says, from prFacts). A PR is only merged or closed when GitHub says so: not being
// among your open PRs proves nothing (someone else's PR, another org, a search that lags). A ref
// GitHub hasn't been asked about yet, an issue, or a branch with no PR is left out.
export function prsOf(known = [], open = [], { facts = new Map() } = {}) {
  const out = new Map();
  for (const k of known) {
    const hit = open.find((p) => p.repo?.toLowerCase() === k.repo?.toLowerCase() && (k.number ? p.number === k.number : k.branch && p.branch === k.branch));
    if (hit) { out.set(`${hit.repo}#${hit.number}`, { repo: hit.repo, number: hit.number, url: hit.url || null, state: 'open', draft: !!hit.draft, ci: hit.ci || null,
      pendingReviewers: hit.pendingReviewers || [], approvals: hit.approvals || [], changesRequested: hit.changesRequested || [] }); continue; }
    const f = facts.get(factKey(k));
    if (!f || !['open', 'merged', 'closed'].includes(f.state)) continue;
    const number = k.number || f.number;
    const key = `${k.repo}#${number}`;
    if (!number || out.has(key)) continue;
    const url = f.url || `https://github.com/${k.repo}/pull/${number}`;
    out.set(key, f.state === 'open'
      ? { repo: k.repo, number, url, state: 'open', draft: !!f.draft, ci: f.ci || null, pendingReviewers: f.pendingReviewers || [], approvals: f.approvals || [], changesRequested: f.changesRequested || [] }
      : { repo: k.repo, number, url, state: f.state, ...(f.state === 'merged' && { mergedAt: f.mergedAt || null }) });
  }
  return [...out.values()];
}

// When a task's last PR was merged (for the board, which lets merged tasks drop off after a day).
export const mergedAtOf = (prs = []) => prs.filter((p) => p.state === 'merged' && p.mergedAt).map((p) => p.mergedAt).sort().at(-1) || null;

// Moving a task by hand (drag and drop, or Move to… on the board). One table, used by the server
// to decide and sent to the page to draw drop targets, so the two can't disagree. Per target: the
// stages it may come from, and what the move does:
// - tell: the chat hears "the user moved this back" with your note, and a ready verdict (or your
//   override) is cleared, so the next PR needs a new review;
// - check: the before-done check runs now;
// - review: a review round starts now (from Needs you at the limit, with one more round);
// - findings: the last review's findings go to the chat again;
// - force: your override, "ready" for the change as it is now, without the reviewers; any later
//   edit drops it, as it drops a verdict;
// - stop: the chat's turn stops.
// GitHub's stages (PR opened, CI and reviewers, Merged) are never targets, and Needs you isn't one.
const CLEARSKY = ['working', 'checks', 'review', 'fix', 'ready', 'needs'];
export const MOVES = {
  working: { from: ['checks', 'review', 'fix', 'ready', 'needs', 'pr', 'ci'], does: 'tell' },
  checks: { from: ['working', 'fix', 'ready', 'needs'], does: 'check' },
  review: { from: ['working', 'checks', 'fix', 'ready', 'needs'], does: 'review' },
  fix: { from: ['review', 'ready', 'needs'], does: 'findings' },
  ready: { from: ['working', 'checks', 'review', 'fix', 'needs'], does: 'force' },
  stop: { from: [...CLEARSKY, 'pr', 'ci'], does: 'stop' },
};

// Whether a task at `from` may go to `to`, as { ok, does } or { ok: false, why }.
export function moveOf(from, to) {
  const m = MOVES[to];
  if (!m) return { ok: false, why: STAGES.find((s) => s.id === to)?.github ? 'that stage is GitHub\'s: the PR, its CI and reviewers, and the merge happen there' : 'not a stage a task can be moved to' };
  if (from === to) return { ok: false, why: 'the task is there already' };
  if (!m.from.includes(from)) return { ok: false, why: `a task at ${STAGES.find((s) => s.id === from)?.label || from} can't go to ${STAGES.find((s) => s.id === to)?.label || to}` };
  return { ok: true, does: m.does };
}

// What the chat is told when you move it back to Working.
export const movedBackText = (note) => `[Clearsky] The user moved this task back to Working${note ? `: ${note}` : '.'} Any earlier ready review no longer counts; when you're done again, end with a DONE: line.`;
