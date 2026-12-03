// Every chat as a task on the one pipeline (lib/tasks.mjs): its stage, the chip shown on its Work
// row and in its header, and for one task the rounds it went through. Built fresh from the chat
// list, the review records, the agent log and the PRs the GitHub module already fetched.
import * as localState from '../state.mjs';
import { readWrites } from '../agent-log.mjs';
import { buildMap } from '../map.mjs';
import { reviewRounds, limitOf } from '../review-loop.mjs';
import { STAGES, stageOf, chipOf, timelineOf, prsOf, kindOf } from '../tasks.mjs';
import { stateFile, agentLogFile } from './config.mjs';
import { sourceCache } from './work.mjs';
import { acpChats } from './chat-env.mjs';

// The PRs and branches a chat's agent log names, per repo.
const knownOf = (mapped) => (mapped?.nodes || []).filter((n) => n.kind === 'repo')
  .flatMap((n) => [...n.prs.map((number) => ({ repo: n.key, number })), ...n.branches.map((branch) => ({ repo: n.key, branch }))]);

// One task from a chat row ({ id, title, status, updatedAt, cwd, agent }) and what is known.
// origin: 'here' (a chat you started in Clearsky), 'outside' (a terminal or editor), 'schedule'
// or 'handoff' (chats that started by themselves). "Mine" on the board is the first two.
export function taskOf(x, { reviews, mapped, open, fresh, refs = [], origin = null }) {
  const c = acpChats.get(x.id);
  const raw = reviews[x.id] || null;
  const review = raw && { ...raw, limit: limitOf(raw, reviewRounds()) };
  const t = { status: x.status || 'closed', review, check: c?.check || null, prs: prsOf(knownOf(mapped), open, { fresh }) };
  const stage = stageOf(t);
  const repo = (mapped?.nodes || []).find((n) => n.kind === 'repo')?.key || null;
  return {
    id: x.id, title: x.title || 'Untitled chat', status: t.status, updatedAt: x.updatedAt || null, cwd: x.cwd || null, agent: x.agent || c?.agentName || null,
    stage, chip: chipOf(t, stage), repo, ticket: refs.find((k) => k.startsWith('issue:'))?.slice(6) || null, prs: t.prs, origin: origin || (c ? 'here' : 'outside'),
    review: review && { round: review.round || null, limit: review.limit, verdict: review.verdict || null, status: review.status || null, findings: review.findings ?? null, change: review.changeId ? review.changeId.slice(0, 8) : null, atLimit: !!review.limitAt, forced: !!review.forced, skipCheck: !!review.skipCheck },
    check: t.check,
  };
}

// Whether a chat is a task or a talk (lib/tasks.mjs kindOf): your choice, else its refs.
export function chatKind(id, { kinds = localState.chatKinds(stateFile), refs = localState.sessionRefs(stateFile) } = {}) {
  return kindOf({ explicit: kinds[id], refs: refs[id] || [] });
}

// The tasks for a chat list: one per chat that is a task (not a talk) and has anything to show
// (here now, a review record, or something in the agent log), newest first.
export function tasksFor(rows, { origins = {} } = {}) {
  const reviews = localState.chatReviews(stateFile), refs = localState.sessionRefs(stateFile), titles = localState.sessionTitles(stateFile), kinds = localState.chatKinds(stateFile);
  const maps = new Map(buildMap(readWrites(agentLogFile, { limit: 5000 })).map((m) => [m.id, m]));
  const gh = sourceCache.get('github')?.data;
  const open = gh?.myPrs || [];
  return rows.filter((x) => chatKind(x.id, { kinds, refs }) === 'task' && (acpChats.has(x.id) || reviews[x.id] || maps.has(x.id)))
    .map((x) => taskOf(x, { reviews, mapped: maps.get(x.id), open, fresh: !!gh, refs: refs[x.id] || [], origin: origins[x.id] || (refs[x.id] || titles[x.id] ? 'here' : null) }));
}

// One task in full: the task, the stages to draw and its rounds from the agent log.
export function taskDetail(row, opts = {}) {
  const [task] = tasksFor([row], opts);
  const reviews = localState.chatReviews(stateFile), refs = localState.sessionRefs(stateFile);
  const t = task || taskOf(row, { reviews, mapped: null, open: [], fresh: false, refs: refs[row.id] || [] });
  return { task: t, kind: chatKind(row.id), stages: STAGES, rounds: reviewRounds(), timeline: timelineOf(readWrites(agentLogFile, { chat: row.id, limit: 3000 })) };
}
