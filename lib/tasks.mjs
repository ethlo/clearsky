// Where each task stands. A task is a chat on one fixed pipeline, the same for every repo:
//
//   Working → Checks → Review ─ready→ Ready → PR opened → CI and reviewers → Merged
//               ↑        │fix first
//               └─ Fix ←─┘   (round N still fix first → Needs you)
//
// The stage is worked out fresh from what Clearsky already keeps: the chat's status, its review
// record (lib/review-loop.mjs), its last before-done check, and the PRs the GitHub module fetched.
// There is no store of its own. The last three stages are GitHub's facts.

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
// record or null, check: { state: 'running'|'passed'|'failed' } or null, prs: [{ state: 'open'|'gone',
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
  if (prs.length && prs.every((p) => p.state === 'gone')) return 'merged';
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
    case 'ready': return { text: `Review${of}: ready`, tone: 'good' };
    case 'needs': return rec?.limitAt ? { text: `Review${of}: needs you`, tone: 'bad' } : { text: 'Needs you', tone: 'bad' };
    case 'pr': return { text: pr?.draft ? 'Draft PR' : 'PR opened', tone: 'none' };
    case 'ci': {
      if (pr?.ci === 'FAILURE' || pr?.ci === 'ERROR') return { text: 'CI failing', tone: 'bad' };
      if (pr?.changesRequested?.length) return { text: 'Changes requested', tone: 'bad' };
      if (pr?.ci === 'PENDING' || pr?.ci === 'EXPECTED') return { text: 'CI running', tone: 'wait' };
      if (pr?.approvals?.length) return { text: 'Approved', tone: 'good' };
      return { text: pr?.pendingReviewers?.length ? 'Waiting for reviewers' : 'CI passed', tone: pr?.pendingReviewers?.length ? 'wait' : 'good' };
    }
    case 'merged': return { text: 'Merged or closed', tone: 'none' };
    default: return t.check?.state === 'failed' ? { text: 'Checks failed', tone: 'bad' } : { text: 'Working', tone: 'none' };
  }
}

// The rounds of one chat, oldest first, from its agent log entries (newest first, as readWrites
// gives them): each review round and each before-done check, with its change id and result.
export function timelineOf(entries = []) {
  return [...entries].reverse().filter((e) => e.where === 'review' || e.where === 'check').map((e) => (e.where === 'review'
    ? { at: e.at, kind: 'review', round: e.round || null, change: e.change ? String(e.change).slice(0, 8) : null, auto: !!e.auto,
      verdict: e.decided === 'reviewed' ? (e.verdict === 'ready' ? 'ready' : 'fix_first') : null, findings: e.findings ?? null,
      reviewers: Array.isArray(e.reviewers) ? e.reviewers.map((r) => ({ role: r.role, model: r.model || null, verdict: r.verdict || null })) : [] }
    : { at: e.at, kind: 'check', what: String(e.what || '').slice(0, 200), passed: e.decided === 'passed', code: e.code ?? null }));
}

// The PRs of a chat as stageOf wants them: `known` [{ repo, number?, branch? }] from the agent log,
// matched to `open` (the GitHub module's open PRs). A numbered PR that isn't open any more is
// gone (merged or closed); a branch with no open PR is nothing yet. `fresh`: the open list is
// known at all (no GitHub data: nothing is called gone).
export function prsOf(known = [], open = [], { fresh = true } = {}) {
  const out = new Map();
  for (const k of known) {
    const hit = open.find((p) => p.repo?.toLowerCase() === k.repo?.toLowerCase() && (k.number ? p.number === k.number : k.branch && p.branch === k.branch));
    if (hit) out.set(`${hit.repo}#${hit.number}`, { repo: hit.repo, number: hit.number, url: hit.url || null, state: 'open', draft: !!hit.draft, ci: hit.ci || null,
      pendingReviewers: hit.pendingReviewers || [], approvals: hit.approvals || [], changesRequested: hit.changesRequested || [] });
    else if (k.number && fresh && !out.has(`${k.repo}#${k.number}`)) out.set(`${k.repo}#${k.number}`, { repo: k.repo, number: k.number, url: `https://github.com/${k.repo}/pull/${k.number}`, state: 'gone' });
  }
  return [...out.values()];
}
