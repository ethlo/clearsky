// A ticket goes to a review status ("Code review", "In Review") only once a person is asked to
// review its PR. Opening the PR isn't enough, and Copilot's PR reviewer doesn't count: until a
// person has it, the ticket stays where it is (In Progress). Chats move tickets with twg (or
// `ticket move`, which becomes twg): in the sandbox the broker checks this before the Jira door
// (lib/broker.mjs), outside it the twg wrapper does (scripts/twg-bin).

// A status that means "someone is reviewing it": Code review, In Review, Review, Ready for review.
export const isReviewStatus = (s) => /(^|[^a-z])review($|[^a-z])/i.test(String(s || ''));

// What `twg jira workitem transition --id KEY --transition-id N` moves: { keys, transitionId },
// or null for any other command and for the listing form (no --transition-id), which only reads.
export function transitionOf(argv = []) {
  const at = argv.findIndex((a, i) => a === 'transition' && argv[i - 1] === 'workitem' && argv[i - 2] === 'jira');
  if (at < 0) return null;
  const values = (name) => {
    const out = [];
    for (let i = at + 1; i < argv.length; i++) {
      if (argv[i] === name) out.push(argv[i + 1] ?? '');
      else if (argv[i].startsWith(`${name}=`)) out.push(argv[i].slice(name.length + 1));
    }
    return out;
  };
  const transitionId = values('--transition-id')[0];
  if (transitionId == null) return null;
  const keys = values('--id').flatMap((v) => v.split(',')).map((k) => k.trim().toUpperCase()).filter(Boolean);
  return { keys, transitionId: String(transitionId).trim() };
}

// The people on a PR from `ticketPrs` (lib/modules/github.mjs): asked to review, or have reviewed.
// Bots and teams aren't people here.
export const prReviewers = (pr) => [...new Set([...(pr.pendingReviewers || []).filter((r) => !r.startsWith('team:')),
  ...(pr.reviewers || []), ...(pr.approvals || []), ...(pr.changesRequested || [])])].filter((r) => r && r !== pr.author);

// Whether `key` may go to a review status, from its PRs: { ok: true, who } or { ok: false, why }.
export function reviewReady(key, prs = []) {
  const live = prs.filter((p) => p.state !== 'closed');
  for (const p of live) {
    const who = prReviewers(p);
    if (who.length) return { ok: true, who, pr: `${p.repo}#${p.number}` };
  }
  if (!live.length) return { ok: false, why: `no PR with ${key} in its title was found` };
  const p = live[0];
  return { ok: false, why: `nobody is asked to review ${p.repo}#${p.number} yet${p.draft ? ' (it is a draft)' : ''}`, pr: `${p.repo}#${p.number}` };
}

// What a chat is told when the move waits.
export const notYet = (key, status, why) => `Clearsky: ${key} stays where it is: it goes to "${status}" only once a person is asked to review its PR, `
  + `and ${why}. Copilot's review doesn't count. Leave the ticket as it is (In Progress) and say so; once a reviewer is requested `
  + `(by me, or with \`gh pr edit <n> --add-reviewer <login>\` if I asked you to), move it then.\n`;

// The check for one twg command: null when it may go ahead, else the message to answer with.
// `prsFor(key)` gives the key's PRs as `ticketPrs` does ({ prs }); `movesOf(key)` the moves Jira
// allows it now ([{ id, name, to }], lib/modules/jira.mjs), which say where the transition id
// leads. When GitHub or Jira can't be asked, the move isn't held up here (`null`): Jira changes
// ask you anyway.
export async function reviewGate(argv, prsFor, movesOf) {
  const t = transitionOf(argv);
  if (!t) return null;
  if (!t.keys.length) return null; // twg itself says what's missing
  for (const key of t.keys) {
    let status;
    try { const m = (await movesOf(key) || []).find((x) => String(x.id) === t.transitionId); status = m && (isReviewStatus(m.to) ? m.to : isReviewStatus(m.name) ? m.name : null); } catch { return null; }
    if (!status) continue;
    const held = await reviewHold(key, status, prsFor);
    if (held) return held;
  }
  return null;
}

// The same check for a move to a status by name (the Tasks board).
export async function reviewHold(key, status, prsFor) {
  if (!isReviewStatus(status)) return null;
  let prs;
  try { const d = await prsFor(key); if (d?.noGitHub) return null; prs = d?.prs; } catch { return null; }
  if (!Array.isArray(prs)) return null;
  const r = reviewReady(key, prs);
  return r.ok ? null : notYet(key, status, r.why);
}
