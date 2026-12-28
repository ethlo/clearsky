// Every chat as a task on the one pipeline (lib/tasks.mjs): its stage, the chip shown on its Work
// row and in its header, and for one task the rounds it went through. Built fresh from the chat
// list, the review records, the agent log and the PRs the GitHub module already fetched.
import * as localState from '../state.mjs';
import { readWrites, logWrite } from '../agent-log.mjs';
import { buildMap } from '../map.mjs';
import { reviewRounds, limitOf } from '../review-loop.mjs';
import { STAGES, stageOf, chipOf, timelineOf, prsOf, kindOf, factKey, mergedAtOf, knownOf, PHASES, columnsFor, learnFlow, phaseOf, phaseMoveOf, statusFor, learnStatuses } from '../tasks.mjs';
import { isReviewStatus, reviewHold } from '../review-gate.mjs';
import { stateFile, agentLogFile, tracker } from './config.mjs';
import { sourceCache, freshenSoon } from './work.mjs';
import { acpChats } from './chat-env.mjs';
import { ghModule, jiraModule } from './services.mjs';

// What GitHub says about the PRs chats named, by number or by branch (prFacts). The board is drawn
// from what is known now and asks for the rest in the background; until it's known, a PR isn't
// shown, rather than shown in a stage it isn't in. Merged and closed are final; an open PR is
// asked again after 5 minutes. A branch with no PR yet, or a ticket's PR list, waits 15: your own
// new PR shows up in your GitHub lists long before that (isOpen), and these lookups cost the most
// of GitHub's hourly budget.
const facts = new Map(); // factKey -> { at, fact }
const FACTS_FOR = 3 * 60_000, OPEN_FOR = 5 * 60_000, SEARCH_FOR = 15 * 60_000;
const factFor = (fact) => (fact.state === 'none' || fact.state === 'list' ? SEARCH_FOR : OPEN_FOR);
let asking = null, factsRetryAt = 0; // after a failure, wait a little before asking again
const isOpen = (open, k) => !k.ticket && open.some((p) => p.repo?.toLowerCase() === k.repo?.toLowerCase() && (k.number ? p.number === k.number : p.branch === k.branch));
function factsFor(known, open) {
  // A ticket's PRs can still come, so a ticket is asked again like an open PR.
  const fresh = (v) => v && (v.fact.state === 'merged' || v.fact.state === 'closed' || Date.now() - v.at < factFor(v.fact));
  const stale = [...new Map(known.filter((k) => !isOpen(open, k)).map((k) => [factKey(k), k])).entries()]
    .filter(([key]) => !fresh(facts.get(key)));
  const prs = stale.filter(([, k]) => !k.ticket).slice(0, 40), tickets = stale.filter(([, k]) => k.ticket).slice(0, 10);
  if ((prs.length || tickets.length) && !asking && Date.now() >= factsRetryAt) {
    asking = Promise.all([
      prs.length ? ghModule.prFacts(prs.map(([, k]) => k)) : [],
      // Your PRs for the ticket, by its key in the title or branch; someone else's aren't this task's.
      Promise.all(tickets.map(([, k]) => ghModule.ticketPrs(k.ticket).then((d) => ({ state: 'list', prs: (d.prs || []).filter((p) => p.mine) }), () => null))),
    ]).then(([a, b]) => {
      const at = Date.now();
      prs.forEach(([key], i) => { if (a[i]) facts.set(key, { at, fact: a[i] }); });
      tickets.forEach(([key], i) => { if (b[i]) facts.set(key, { at, fact: b[i] }); });
      if (b.some((x) => !x)) factsRetryAt = at + 2 * 60_000;
    }).catch((e) => { factsRetryAt = Date.now() + 2 * 60_000; console.error(`clearsky: the state of chats' PRs: ${e.message}`); })
      .finally(() => { asking = null; });
  }
  return new Map([...facts].map(([key, v]) => [key, v.fact]));
}

// Where each task's ticket stands (the board's columns follow it): Jira statuses in one twg
// search, GitHub issues in one query, asked in the background like the PRs and kept a few
// minutes. The statuses seen on tickets (yours in Work, and these) are learned per project, so a
// drop on a column picks a status the project has.
const tickets = new Map(); // 'issue:KEY' | 'gh:repo#n' -> { at, info }
const learned = new Map();
let askingTickets = null;
function ticketsFor(refs) {
  const stale = [...new Set(refs)].filter((k) => { const v = tickets.get(k); return !v || Date.now() - v.at > FACTS_FOR; });
  const jira = stale.filter((k) => k.startsWith('issue:')).map((k) => k.slice(6)), gh = stale.filter((k) => k.startsWith('gh:'));
  if ((jira.length && tracker() === 'jira') || (gh.length && tracker() === 'github')) {
    askingTickets ||= Promise.all([
      jira.length && tracker() === 'jira' ? jiraModule.ticketStatuses(jira).catch((e) => { console.error(`clearsky: tasks' ticket statuses: ${e.message}`); return null; }) : null,
      gh.length && tracker() === 'github' ? ghModule.issueStates(gh.map((k) => { const m = k.match(/^gh:(.+)#(\d+)$/); return { repo: m[1], number: Number(m[2]) }; })).catch(() => null) : null,
    ]).then(([j, g]) => {
      const at = Date.now();
      if (j) for (const key of jira) if (j[key]) tickets.set(`issue:${key}`, { at, info: { tracker: 'jira', ...j[key] } });
      if (j) learnStatuses(Object.entries(j).map(([key, v]) => ({ key, project: v.project, status: v.status, statusCategory: v.category })), learned);
      if (j) seeStatuses(Object.entries(j).map(([key, v]) => ({ key, project: v.project, status: v.status })));
      if (g) gh.forEach((k, i) => { if (g[i]) tickets.set(k, { at, info: { tracker: 'github', ...g[i] } }); });
    }).finally(() => { askingTickets = null; });
  }
  return (k) => tickets.get(k)?.info || null;
}
// The statuses known per project: from your tickets in Work and the tasks' own.
export function knownStatuses() {
  const assigned = sourceCache.get('jira')?.data?.assigned || [];
  seeStatuses(assigned);
  return learnStatuses(assigned, learned);
}

// The workflow's order, learned from the moves tickets make (lib/tasks.mjs learnFlow), kept on disk.
let flowState = null;
function seeStatuses(list) {
  flowState ||= localState.statusFlow(stateFile);
  if (learnFlow(list, flowState)) localState.setStatusFlow(stateFile, flowState);
}
export function statusFlow() {
  flowState ||= localState.statusFlow(stateFile);
  return flowState.flow;
}

// One task from a chat row ({ id, title, status, updatedAt, cwd, agent }) and what is known.
// origin: 'here' (a chat you started in Clearsky), 'outside' (a terminal or editor), 'schedule'
// or 'handoff' (chats that started by themselves). "Mine" on the board is the first two.
export function taskOf(x, { reviews, mapped, open, facts = new Map(), refs = [], stored = [], origin = null, ticketOf = () => null }) {
  const c = acpChats.get(x.id);
  const raw = reviews[x.id] || null;
  const review = raw && { ...raw, limit: limitOf(raw, reviewRounds()) };
  const t = { status: x.status || 'closed', review, check: c?.check || null, prs: prsOf(knownOf({ mapped, refs, stored }), open, { facts }) };
  // Keep what was found, so the task still has its PR once its agent log lines are gone.
  const found = t.prs.map((p) => `${p.repo}#${p.number}`).filter((k) => !stored.includes(k));
  if (found.length) localState.addTaskPrs(stateFile, x.id, found);
  const stage = stageOf(t);
  const repo = (mapped?.nodes || []).find((n) => n.kind === 'repo')?.key || t.prs[0]?.repo || null;
  const ticketRef = ticketRefOf(refs);
  const ticket = ticketRef ? ticketOf(ticketRef) : null;
  return {
    phase: phaseOf({ ticket, prs: t.prs }), ticketRef, ticketStatus: ticket ? (ticket.tracker === 'jira' ? ticket.status : ticket.state === 'closed' ? 'Closed' : 'Open') : null, ticketCategory: ticket?.category || null,
    id: x.id, title: x.title || 'Untitled chat', status: t.status, updatedAt: x.updatedAt || null, cwd: x.cwd || null, agent: x.agent || c?.agentName || null,
    stage, chip: chipOf(t, stage), repo, ticket: ticketRef ? ticketRef.replace(/^(issue|gh):/, '') : null, prs: t.prs, mergedAt: mergedAtOf(t.prs), origin: origin || (c ? 'here' : 'outside'),
    review: review && { round: review.round || null, limit: review.limit, verdict: review.verdict || null, status: review.status || null, findings: review.findings ?? null, change: review.changeId ? review.changeId.slice(0, 8) : null, atLimit: !!review.limitAt, forced: !!review.forced, skipCheck: !!review.skipCheck },
    check: t.check,
  };
}

// The ticket a task was started on, for the tracker in use: 'issue:KEY' or 'gh:owner/name#12'.
const ticketRefOf = (refs = []) => refs.find((k) => k.startsWith(tracker() === 'github' ? 'gh:' : 'issue:')) || null;

// Whether a chat is a task or a talk (lib/tasks.mjs kindOf): your choice, else its refs.
export function chatKind(id, { kinds = localState.chatKinds(stateFile), refs = localState.sessionRefs(stateFile) } = {}) {
  return kindOf({ explicit: kinds[id], refs: refs[id] || [] });
}

// The tasks for a chat list: one per chat that is a task (not a talk) and has anything to show
// (here now, a review record, or something in the agent log), newest first.
export function tasksFor(rows, { origins = {} } = {}) {
  const reviews = localState.chatReviews(stateFile), refs = localState.sessionRefs(stateFile), titles = localState.sessionTitles(stateFile), kinds = localState.chatKinds(stateFile);
  const stored = localState.taskPrs(stateFile);
  const maps = new Map(buildMap(readWrites(agentLogFile, { limit: 5000 })).map((m) => [m.id, m]));
  const gh = sourceCache.get('github')?.data;
  const open = gh?.myPrs || [];
  const keep = rows.filter((x) => chatKind(x.id, { kinds, refs }) === 'task' && (acpChats.has(x.id) || reviews[x.id] || maps.has(x.id) || stored[x.id]));
  const knownFor = (x) => ({ mapped: maps.get(x.id), refs: refs[x.id] || [], stored: stored[x.id] || [] });
  // Without GitHub data (no login yet) nothing is asked.
  const facts = gh ? factsFor(keep.flatMap((x) => knownOf(knownFor(x))), open) : new Map();
  const ticketOf = ticketsFor(keep.map((x) => ticketRefOf(refs[x.id] || [])).filter(Boolean));
  return keep
    .map((x) => taskOf(x, { reviews, ...knownFor(x), open, facts, ticketOf, origin: origins[x.id] || (refs[x.id] || titles[x.id] ? 'here' : null) }));
}

// One task in full: the task, the stages to draw and its rounds from the agent log.
export function taskDetail(row, opts = {}) {
  const [task] = tasksFor([row], opts);
  const reviews = localState.chatReviews(stateFile), refs = localState.sessionRefs(stateFile);
  const t = task || taskOf(row, { reviews, mapped: null, open: [], refs: refs[row.id] || [] });
  return { task: t, kind: chatKind(row.id), stages: STAGES, rounds: reviewRounds(), timeline: timelineOf(readWrites(agentLogFile, { chat: row.id, limit: 3000 })) };
}

// A drop on a column: the task's ticket moves to that phase's status (Jira: the project's own
// status for it, or `status` when you picked one; GitHub: closed for Done, else open). Moving to a
// review status waits for a person to be asked to review the PR, as it does for chats
// (lib/review-gate.mjs). Logged in the agent log, so the task's timeline shows it.
export async function moveTicket(task, { phase = null, status = null } = {}) {
  const to = phase || null;
  if (to) { const m = phaseMoveOf(task, to); if (!m.ok) return { code: 400, error: m.why }; }
  else if (!status || !task.ticketRef) return { code: 400, error: 'say which column or status' };
  const ref = task.ticketRef, log = (what, extra = {}) => logWrite(agentLogFile, { where: 'move', what, from: task.phase, to: to || status, note: what, chats: [{ id: task.id }], decided: 'done', ...extra });
  if (ref.startsWith('gh:')) {
    const m = ref.match(/^gh:(.+)#(\d+)$/);
    const state = to === 'done' || /^(done|closed?)$/i.test(status || '') ? 'closed' : 'open';
    await ghModule.setIssueState(m[1], Number(m[2]), state);
    tickets.set(ref, { at: Date.now(), info: { tracker: 'github', state } });
    freshenSoon('github', 2000, 'user'); // Work's lists show it too
    log(`${state === 'closed' ? 'closed' : 'reopened'} ${ref.slice(3)}`, { repo: m[1] });
    return { ok: true, text: `${ref.slice(3)} ${state === 'closed' ? 'closed' : 'reopened'}.` };
  }
  const key = ref.slice(6), project = key.split('-')[0];
  const name = status || statusFor(to, knownStatuses()[project] || []);
  if (isReviewStatus(name)) {
    const held = await reviewHold(key, name, (k) => ghModule.ticketPrs(k, { fresh: true }));
    if (held) return { code: 409, error: `${key} stays where it is: ask a person to review its PR first` };
  }
  await jiraModule.transition(key, name);
  tickets.delete(ref);
  freshenSoon('jira', 2000, 'user'); // your tickets in Work show the new status too
  log(`moved ${key} to ${name}`);
  return { ok: true, text: `${key} moved to ${name}.` };
}

export { PHASES, columnsFor };
