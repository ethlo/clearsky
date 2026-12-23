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
// (a DONE: line starts a review), get a stage chip and a card on the Tasks board. A chat nobody
// called a talk that says DONE: with a change in its repo becomes a task then (autoReview in
// lib/app/chat.mjs), so work started in a blank chat is reviewed too. `explicit` is what you or
// that chose ('task', 'talk' or nothing); `refs` the items it was started on.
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

// A round's findings from its log entry (lib/review.mjs findingItems), checked again.
const itemsOf = (list, dropped = false) => (Array.isArray(list) ? list.slice(0, 30).filter((f) => f && typeof f === 'object').map((f) => ({
  severity: ['blocker', 'major', 'minor'].includes(f.severity) ? f.severity : 'minor', file: String(f.file || ''), line: Number.isInteger(f.line) ? f.line : null,
  what: String(f.what || ''), by: Array.isArray(f.by) ? f.by.map(String) : [], ...(dropped && { why: String(f.why || ''), same_as: f.same_as ? String(f.same_as) : null }),
})) : []);

// The rounds of one chat, oldest first, from its agent log entries (newest first, as readWrites
// gives them): each review round and each before-done check, with its change id and result.
export function timelineOf(entries = []) {
  return [...entries].reverse().filter((e) => e.where === 'review' || e.where === 'check' || e.where === 'move').map((e) => (e.where === 'move'
    ? { at: e.at, kind: 'move', from: e.from || null, to: e.to || null, note: e.note || null, skipCheck: !!e.skipCheck }
    : e.where === 'review'
    ? { at: e.at, kind: 'review', round: e.round || null, change: e.change ? String(e.change).slice(0, 8) : null, auto: !!e.auto,
      verdict: e.decided === 'reviewed' ? (e.verdict === 'ready' ? 'ready' : 'fix_first') : null, findings: e.findings ?? null,
      reviewers: Array.isArray(e.reviewers) ? e.reviewers.map((r) => ({ role: r.role, model: r.model || null, verdict: r.verdict || null })) : [],
      items: itemsOf(e.items), disproved: itemsOf(e.disproved, true), unchecked: !!e.unchecked, full: !!e.full }
    : { at: e.at, kind: 'check', what: String(e.what || '').slice(0, 200), passed: e.decided === 'passed', code: e.code ?? null }));
}

// Where a ref's fact is kept: by number, by branch and since (lib/modules/github.mjs prFacts), or
// by ticket (your PRs that name it, ticketPrs).
export const factKey = (k) => (k.ticket ? `ticket:${k.ticket}` : k.number ? `${k.repo}#${k.number}` : `${k.repo}@${k.branch}@${k.since || ''}`);

// The PRs a task may have, as refs for prsOf. Its own: the PR it was started on, the branches it
// pushed or made (a PR from one opened after the chat first touched the repo, less a few minutes
// for clocks, so a name used again later doesn't borrow an old PR), PRs it edited or asked review
// on, and the PRs it was found to have before (`stored`, 'org/repo#12'). PRs it only commented on
// or reviewed are someone else's. Only when none of that names a PR: your PRs for the ticket it
// was started on.
const since = (at) => (at ? new Date(Date.parse(at) - 10 * 60_000).toISOString() : null);
export function knownOf({ mapped = null, refs = [], stored = [] } = {}) {
  const num = (s) => { const m = String(s).match(/^([\w.-]+\/[\w.-]+)#(\d+)$/); return m && { repo: m[1], number: Number(m[2]) }; };
  const out = [
    ...refs.filter((k) => k.startsWith('pr:')).map((k) => num(k.slice(3))),
    ...stored.map(num),
    ...(mapped?.nodes || []).filter((n) => n.kind === 'repo').flatMap((n) => [
      ...(n.ownPrs || []).map((number) => ({ repo: n.key, number })),
      ...n.branches.map((branch) => ({ repo: n.key, branch, since: since(n.first) }))]),
  ].filter(Boolean);
  const seen = new Set();
  const list = out.filter((k) => { const key = factKey(k).toLowerCase(); return !seen.has(key) && seen.add(key); });
  if (list.length) return list;
  return refs.filter((k) => k.startsWith('issue:')).map((k) => ({ ticket: k.slice(6) }));
}

// The PRs of a chat as stageOf wants them: `known` (knownOf) matched to `open` (the GitHub
// module's open PRs, yours) and `facts` (Map factKey -> what GitHub says, from prFacts, or for a
// ticket { state: 'list', prs }). A PR is only merged or closed when GitHub says so: not being
// among your open PRs proves nothing (someone else's PR, another org, a search that lags). A ref
// GitHub hasn't been asked about yet, an issue, or a branch with no PR is left out.
export function prsOf(known = [], open = [], { facts = new Map() } = {}) {
  const out = new Map();
  const put = (repo, number, f) => {
    const key = `${repo}#${number}`;
    if (!number || out.has(key)) return;
    const url = f.url || `https://github.com/${repo}/pull/${number}`;
    out.set(key, f.state === 'open'
      ? { repo, number, url, state: 'open', draft: !!f.draft, ci: f.ci || null, pendingReviewers: f.pendingReviewers || [], approvals: f.approvals || [], changesRequested: f.changesRequested || [] }
      : { repo, number, url, state: f.state, ...(f.state === 'merged' && { mergedAt: f.mergedAt || null }) });
  };
  for (const k of known) {
    if (k.ticket) {
      const f = facts.get(factKey(k));
      for (const p of f?.prs || []) if (['open', 'merged', 'closed'].includes(p.state)) {
        const live = p.state === 'open' && open.find((o) => o.repo?.toLowerCase() === p.repo?.toLowerCase() && o.number === p.number);
        put(p.repo, p.number, live ? { ...live, state: 'open' } : p);
      }
      continue;
    }
    const hit = open.find((p) => p.repo?.toLowerCase() === k.repo?.toLowerCase() && (k.number ? p.number === k.number : k.branch && p.branch === k.branch));
    if (hit) { put(hit.repo, hit.number, { ...hit, state: 'open' }); continue; }
    const f = facts.get(factKey(k));
    if (!f || !['open', 'merged', 'closed'].includes(f.state)) continue;
    put(k.repo, k.number || f.number, f);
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

// ---------------------------------------------------------------- the board's lanes
// Every task has a phase (to do, in progress, in review, done), used for filters such as "Done: last
// day". Where a task is comes from its ticket: a Jira status by its category (to do, in progress,
// done; "review" in the name is In review), a GitHub issue closed is Done. Without a ticket status
// (no tracker, no ticket, or not known yet) its PRs say: an open PR (not a draft) is In review, a
// merged one Done, else In progress. What the agent is doing (checks, review, fix…) is the stage,
// shown as the chip on the card.
//
// The board's columns are the tracker's own (columnsFor): with Jira, one per status of the
// projects on the board, as seen on tickets, so a QA, Verify or Blocked status is a column of its
// own; without Jira (GitHub Issues, no tracker), the phases.
export const PHASES = [
  { id: 'todo', label: 'To do' },
  { id: 'progress', label: 'In progress' },
  { id: 'review', label: 'In review' },
  { id: 'done', label: 'Done' },
];
export const PHASE_IDS = PHASES.map((p) => p.id);
const REVIEW_NAME = /(^|[^a-z])review($|[^a-z])/i;

// The phase of a Jira status: { name, category: 'new'|'indeterminate'|'done' }.
export function phaseOfStatus({ name = '', category = null } = {}) {
  if (category === 'done') return 'done';
  if (category === 'new') return 'todo';
  if (category === 'indeterminate') return REVIEW_NAME.test(name) ? 'review' : 'progress';
  return null;
}

// t: { ticket: { tracker: 'jira', status, category } | { tracker: 'github', state: 'open'|'closed' } | null, prs }.
export function phaseOf({ ticket = null, prs = [] } = {}) {
  if (ticket?.tracker === 'jira') { const p = phaseOfStatus({ name: ticket.status, category: ticket.category }); if (p) return p; }
  if (ticket?.tracker === 'github' && ticket.state === 'closed') return 'done';
  const open = prs.filter((p) => p.state === 'open');
  if (open.some((p) => !p.draft)) return 'review';
  if (open.length) return 'progress';
  if (prs.some((p) => p.state === 'merged')) return 'done';
  return 'progress';
}

// The status a drop on a phase moves a Jira ticket to, from the statuses known for its project
// ([{ name, category }], seen on your tickets): the usual name when it's there, else the first
// that fits. Without any known, the usual name, which twg tries (and says so if the workflow has
// no such status).
const USUAL = { todo: 'To Do', progress: 'In Progress', review: 'In Review', done: 'Done' };
export function statusFor(phase, known = []) {
  const fits = known.filter((s) => phaseOfStatus(s) === phase);
  return (fits.find((s) => s.name.toLowerCase() === USUAL[phase].toLowerCase()) || fits.find((s) => /^(code review|review)$/i.test(s.name) && phase === 'review') || fits[0])?.name || USUAL[phase] || null;
}

// Whether a task's ticket can be moved to a phase: { ok } or { ok: false, why }.
export function phaseMoveOf(task = {}, to) {
  if (!PHASE_IDS.includes(to)) return { ok: false, why: 'not a column a ticket can be moved to' };
  if (!task.ticketRef) return { ok: false, why: 'this task has no ticket: its column follows its PR' };
  if (task.phase === to) return { ok: false, why: 'it is there already' };
  if (task.ticketRef.startsWith('gh:') && to === 'review') return { ok: false, why: 'a GitHub issue is only open or closed: it is In review while its PR is' };
  return { ok: true };
}

// Learn statuses per project from tickets ([{ key, status, statusCategory }]) into `into`
// (Map project -> Map name -> category), and give them as { project: [{ name, category }] }.
export function learnStatuses(tickets = [], into = new Map()) {
  for (const t of tickets) {
    const project = t.project || String(t.key || '').split('-')[0];
    if (!project || !t.status || !t.statusCategory) continue;
    if (!into.has(project)) into.set(project, new Map());
    into.get(project).set(t.status, t.statusCategory);
  }
  return Object.fromEntries([...into].map(([p, m]) => [p, [...m].map(([name, category]) => ({ name, category }))
    .sort((a, b) => PHASE_IDS.indexOf(phaseOfStatus(a)) - PHASE_IDS.indexOf(phaseOfStatus(b)) || a.name.localeCompare(b.name))]));
}

// The board's columns and each task's column. tasks: [{ phase, ticket, ticketRef, ticketStatus }];
// statuses: { project: [{ name, category }] } (learnStatuses); order: status names in the order you
// put the columns (a name not in it goes after those of its category, by name).
// Gives { columns: [{ id, label, phase, status? }], columnOf: { taskId: columnId } }.
const CATEGORY_RANK = { new: 0, indeterminate: 1, done: 2 };
// flow: { project: { 'From\u0000To': times } } (learnFlow): the moves seen between statuses, which
// put the columns of one category in the workflow's order before you place any.
export function columnsFor({ tracker = null, tasks = [], statuses = {}, order = [], flow = {} } = {}) {
  const phases = () => ({ columns: PHASES.map((p) => ({ ...p, phase: p.id })), columnOf: Object.fromEntries(tasks.map((t) => [t.id, t.phase])) });
  if (tracker !== 'jira') return phases();
  const projects = new Set(tasks.filter((t) => t.ticketRef?.startsWith('issue:')).map((t) => t.ticket.split('-')[0]));
  const byName = new Map(); // lower-cased name -> { name, category }
  for (const p of projects) for (const st of statuses[p] || []) if (!byName.has(st.name.toLowerCase())) byName.set(st.name.toLowerCase(), st);
  for (const t of tasks) if (t.ticketStatus && t.ticketRef?.startsWith('issue:') && !byName.has(t.ticketStatus.toLowerCase())) byName.set(t.ticketStatus.toLowerCase(), { name: t.ticketStatus, category: t.ticketCategory || null });
  if (!byName.size) return phases();
  // Your order first; a status you haven't placed goes after the last placed one of its category
  // (or of an earlier one), so a new status shows up next to its kind.
  const rank = new Map(order.map((n, i) => [String(n).toLowerCase(), i]));
  const cat = (x) => CATEGORY_RANK[x.category] ?? 1;
  const edges = {};
  for (const p of projects) for (const [k, n] of Object.entries(flow[p] || {})) edges[k.toLowerCase()] = (edges[k.toLowerCase()] || 0) + n;
  const step = flowOrder([...byName.values()].sort((a, b) => cat(a) - cat(b) || a.name.localeCompare(b.name)).map((x) => x.name.toLowerCase()), edges);
  const all0 = [...byName.values()].sort((a, b) => cat(a) - cat(b) || step.get(a.name.toLowerCase()) - step.get(b.name.toLowerCase()));
  const list = all0.filter((x) => rank.has(x.name.toLowerCase())).sort((a, b) => rank.get(a.name.toLowerCase()) - rank.get(b.name.toLowerCase()));
  for (const x of all0.filter((y) => !rank.has(y.name.toLowerCase()))) {
    let at = -1;
    list.forEach((y, i) => { if (cat(y) <= cat(x)) at = i; });
    list.splice(at + 1, 0, x);
  }
  const columns = list.map((x) => ({ id: `status:${x.name}`, label: x.name, status: x.name, phase: phaseOfStatus(x) || 'progress' }));
  // A task with no Jira status (no ticket, or not known yet) goes to the first column of its phase:
  // its PR's. Without one of that phase, the first of the same category, else the phase's own.
  const extra = new Map();
  const near = (phase) => columns.find((c) => c.phase === phase && c.status.toLowerCase() === USUAL[phase].toLowerCase()) || columns.find((c) => c.phase === phase) || columns.find((c) => (c.phase === 'review' ? 'progress' : c.phase) === (phase === 'review' ? 'progress' : phase))
    || extra.get(phase) || (extra.set(phase, { ...PHASES.find((p) => p.id === phase), phase, id: phase }), extra.get(phase));
  const columnOf = Object.fromEntries(tasks.map((t) => [t.id, t.ticketStatus && t.ticketRef?.startsWith('issue:')
    ? `status:${byName.get(t.ticketStatus.toLowerCase()).name}` : near(t.phase).id]));
  const all = [...columns, ...extra.values()];
  // Phase columns that had to be added sit where their phase belongs.
  for (const x of extra.values()) { all.splice(all.indexOf(x), 1); const at = all.findIndex((c) => PHASE_IDS.indexOf(c.phase) > PHASE_IDS.indexOf(x.phase)); all.splice(at < 0 ? all.length : at, 0, x); }
  return { columns: all, columnOf };
}


// Statuses (lower-cased names, in a default order) in the order tickets move through them: again
// and again the one that the rest move into least (less what it moves out to them), ties kept in the default order. A loop (moved
// back) only weighs less than the usual way forward. Gives Map name -> place.
export function flowOrder(names, edges = {}) {
  const left = [...names], out = new Map();
  // Moved into from the rest, less moved out to them: the earliest has the most going out.
  const into = (n) => left.reduce((sum, m) => sum + (m !== n ? (edges[`${m}\u0000${n}`] || 0) - (edges[`${n}\u0000${m}`] || 0) : 0), 0);
  while (left.length) {
    let best = 0, bestIn = Infinity;
    left.forEach((n, i) => { const v = into(n); if (v < bestIn) { best = i; bestIn = v; } });
    out.set(left[best], out.size);
    left.splice(best, 1);
  }
  return out;
}

// Learn the workflow from what tickets do: each time a ticket ([{ key, project?, status }]) is seen
// in another status than last time, that move counts once. state: { last: { key: status }, flow:
// { project: { 'From\u0000To': times } } }, changed in place; gives whether anything changed.
export function learnFlow(tickets = [], state = { last: {}, flow: {} }) {
  let changed = false;
  for (const t of tickets) {
    if (!t?.key || !t.status) continue;
    const was = state.last[t.key];
    if (was === t.status) continue;
    state.last[t.key] = t.status;
    changed = true;
    if (!was) continue;
    const project = t.project || String(t.key).split('-')[0], k = `${was}\u0000${t.status}`;
    state.flow[project] ||= {};
    state.flow[project][k] = (state.flow[project][k] || 0) + 1;
  }
  const keys = Object.keys(state.last);
  for (const k of keys.slice(0, Math.max(0, keys.length - 3000))) delete state.last[k];
  return changed;
}
