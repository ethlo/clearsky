// Tasks: every chat that is a task as a card (GET /api/tasks, lib/tasks.mjs), in the tracker's own
// columns: with Jira one per status of the projects on the board (in the workflow's order as
// learned from ticket moves, or as you dragged the headers), else To do, In progress, In review,
// Done. Its ticket's status puts a card there, or its PR when it has no ticket. What the agent is
// doing (checks, review, fix…) is the chip.
// Dragging a card to another column moves its ticket (Jira status, GitHub open/closed); the ⋯ menu
// also lists the project's statuses and the agent's steps. Optionally in lanes by repo, ticket,
// project or agent. The filter decides what shows: mine (chats you're in, here or in a terminal)
// or all (with scheduled runs and hand-offs), a repo, an agent, needs you only, and done tasks
// (the last day's, all or none). The filter is kept in the address bar (#tasks?…), so a view can
// be bookmarked. A card opens the task (web/js/50c-task.js).

let boardData = null, boardTimer = null;
const BOARD_DEFAULT = { who: 'mine', repo: '', agent: '', group: '', needs: '', done: '' };
const BOARD_GROUPS = { '': 'No lanes', repo: 'Repo', ticket: 'Ticket', project: 'Project', agent: 'Agent' };
const ORIGIN_TEXT = { here: '', outside: 'terminal or editor', schedule: 'scheduled', handoff: 'hand-off' };

function boardFilter() {
  const q = new URLSearchParams(location.hash.split('?')[1] || '');
  return Object.fromEntries(Object.entries(BOARD_DEFAULT).map(([k, d]) => [k, q.get(k) ?? d]));
}
function setBoardFilter(f) {
  const q = new URLSearchParams(Object.entries(f).filter(([k, v]) => v !== BOARD_DEFAULT[k]));
  history.replaceState(null, '', `#tasks${q.toString() ? `?${q}` : ''}`);
  renderBoard();
}
const laneOf = (t, g) => (g === 'repo' ? t.repo : g === 'ticket' ? t.ticket : g === 'project' ? t.ticket?.split('-')[0] : g === 'agent' ? t.agent : null) || '';
const DAY = 864e5;
// A done task from more than a day ago (by its merge; without one, by its last activity).
const oldDone = (t) => t.phase === 'done' && Date.now() - Date.parse(t.mergedAt || t.updatedAt || 0) > DAY;
const shown = (t, f) => (f.who === 'all' || t.origin === 'here' || t.origin === 'outside') && (!f.repo || t.repo === f.repo) && (!f.agent || t.agent === f.agent)
  && (!f.needs || t.stage === 'needs') && (t.phase !== 'done' || f.done === 'all' || (f.done === '' && !oldDone(t)));

async function loadBoard(quiet = false) {
  if (!boardData && !quiet) $('#board').innerHTML = skeleton(3);
  try { boardData = await getJson('/api/tasks'); } catch (e) { if (!quiet) boardData = { error: e.message, tasks: [], stages: [] }; }
  renderBoard();
  clearTimeout(boardTimer);
  boardTimer = setTimeout(() => { if (!$('#v-tasks').hidden && !document.hidden) loadBoard(true); }, 10_000);
}

function boardCard(t) {
  const facts = [t.ticket && t.repo ? t.repo.split('/').pop() : t.repo, t.agent && t.agent !== 'copilot' ? t.agent : '', ORIGIN_TEXT[t.origin] || ''].filter(Boolean).join(' · ');
  const movable = !!t.ticketRef || canMove(t.stage, 'stop'); // a drag moves the ticket (or stops the chat); the ⋯ menu is always there
  return `<div class="bd-card s-${esc(t.status)}" role="button" tabindex="0" data-bd-task="${esc(t.id)}"${movable ? ' draggable="true"' : ''} title="${esc(t.title)}: click for its rounds${movable ? ', drag to move its ticket' : ''}">
    <div class="bd-t"><i class="bd-dot" title="${esc(STATUS_TEXT[t.status] || 'closed')}"></i><b>${esc(t.ticket ? t.title.replace(new RegExp(`^${t.ticket}:?\\s*`), '') : t.title)}</b><button type="button" class="bd-more" data-bd-menu="${esc(t.id)}" title="Open, send a message, move…" aria-label="Actions" aria-haspopup="menu">⋯</button></div>
    <div class="bd-m">${t.ticket ? `<a class="bd-key" href="${esc(itemForKey(t.ticketRef)?.url || '#')}" target="_blank" rel="noopener" ${t.ticketRef?.startsWith('gh:') ? `data-gh="${esc(t.ticket)}"` : `data-issue="${esc(t.ticket)}"`}>${esc(t.ticketRef?.startsWith('gh:') ? `#${t.ticket.split('#')[1]}` : t.ticket)}</a>${t.ticketStatus ? `<span class="bd-st" title="Its status in ${boardData?.tracker === 'github' ? 'GitHub' : 'Jira'}">${esc(t.ticketStatus)}</span>` : ''}` : ''}<span class="stage-chip t-${esc(t.chip.tone || 'none')}"><i></i>${esc(t.chip.text)}</span>${t.review?.forced ? `<span class="bd-forced" title="${t.review.skipCheck ? 'You marked it ready: reviewers and before-done check skipped' : 'You marked it ready: reviewers skipped'}">✋${t.review.skipCheck ? '<i class="bd-x">✕</i>' : ''}</span>` : ''}</div>
    <div class="bd-f"><span>${esc(facts)}</span><span>${esc(shortAgo(t.updatedAt))}</span></div>
    <div class="bd-a"><button type="button" data-bd-do="open" title="Open the chat">Open</button><button type="button" data-bd-do="say" title="Send the chat a message (it starts again if it isn't running)">Message</button>${nextAct(t)}</div></div>`;
}

// The one step a card offers as a button, by where the task stands; the rest is in its ⋯ menu.
function nextAct(t) {
  const btn = (to, label, tip) => (canMove(t.stage, to) ? `<button type="button" class="pri" data-bd-do="move" data-to="${to}" title="${esc(tip)}">${esc(label)}</button>` : '');
  if (t.stage === 'needs' && t.status === 'needs-you') return '<button type="button" class="pri" data-bd-do="open" title="The chat waits for your answer">Answer</button>';
  if (t.stage === 'needs') return btn('review', 'One more round', 'The review is at its limit: allow one more round now');
  if (t.stage === 'working') return btn('review', 'Review now', 'Start a review round on the change as it is');
  if (t.stage === 'fix') return btn('review', 'Review again', 'Start the next review round now');
  if (t.stage === 'pr' || t.stage === 'ci') return btn('working', 'Send back', 'Send it back to Working with a note');
  return '';
}

// Recent talks under the board, each with Make it a task, so a talk that turned into real work
// gets into the loop in one click.
function boardTalks(list) {
  if (!list.length) return '';
  return `<details class="bd-talks"${boardData?.tasks?.length ? '' : ' open'}><summary>Recent talks <small>${list.length}</small> <span class="hint">chats that aren't tasks: not on the board; one that changes code and says it's done becomes a task</span></summary>
    <ul>${list.map((x) => `<li><i class="bd-dot s-${esc(x.status)}"></i><a href="#copilot" data-bd-open="${esc(x.id)}" data-cwd="${esc(x.cwd || '')}">${esc(x.title)}</a><small>${esc(shortAgo(x.updatedAt))}</small>
      <button type="button" class="icon-btn small" data-bd-promote="${esc(x.id)}" title="Make it a task: it goes into the review loop and onto the board">Make it a task</button></li>`).join('')}</ul></details>`;
}

// The board redraws every few seconds; not while one of its menus is open (that would close it).
let boardRedraw = false;
$('#board').addEventListener('focusout', () => { if (boardRedraw) { boardRedraw = false; setTimeout(renderBoard); } });
function renderBoard() {
  if (document.activeElement?.matches?.('#board select')) { boardRedraw = true; return; }
  const d = boardData, box = $('#board');
  if (!d || $('#v-tasks').hidden) return;
  if (d.error) { box.innerHTML = `<div class="err">${esc(d.error)}</div>`; return; }
  const f = boardFilter(), all = d.tasks || [], stages = d.columns || [];
  const opts = (key, label) => {
    // What you picked stays in the menu even when no task has it any more, so you can see it and take it off.
    const vals = [...new Set([...all.map((t) => t[key]), f[key]].filter(Boolean))].sort();
    if (!vals.length && !f[key]) return '';
    return `<select class="qf${f[key] ? ' on' : ''}" data-bd="${key}" aria-label="${label}"><option value="">${label}: all</option>${vals.map((v) => `<option value="${esc(v)}"${f[key] === v ? ' selected' : ''}>${label}: ${esc(v)}</option>`).join('')}</select>`;
  };
  const list = all.filter((t) => shown(t, f));
  $('#tasks-sub').textContent = `${list.length} of ${all.length} task${all.length === 1 ? '' : 's'}`;
  const bar = `<div class="bd-bar"><span class="seg" role="group" aria-label="Whose tasks"><button type="button" data-bd-who="mine" class="${f.who === 'mine' ? 'on' : ''}" title="Chats you're in, here or in a terminal or editor">Mine</button><button type="button" data-bd-who="all" class="${f.who === 'all' ? 'on' : ''}" title="Also scheduled runs and hand-offs">All</button></span>
    ${opts('repo', 'Repo')}${opts('agent', 'Agent')}
    <select class="qf${f.group ? ' on' : ''}" data-bd="group" aria-label="Lanes">${Object.entries(BOARD_GROUPS).map(([k, v]) => `<option value="${k}"${f.group === k ? ' selected' : ''}>${k ? `Lanes: ${v}` : v}</option>`).join('')}</select>
    <label class="bd-tick"><input type="checkbox" data-bd-tick="needs"${f.needs ? ' checked' : ''}> Needs you only</label>
    <select class="qf${f.done ? ' on' : ''}" data-bd="done" aria-label="Done tasks" title="A done task drops off the board a day after it was done">${[['', 'Done: last day'], ['all', 'Done: all'], ['none', 'Done: none']].map(([k, v]) => `<option value="${k}"${f.done === k ? ' selected' : ''}>${v}</option>`).join('')}</select>
    ${Object.entries(f).some(([k, v]) => v !== BOARD_DEFAULT[k]) ? '<button type="button" class="qf-clear" data-bd-clear>Clear filters</button>' : ''}</div>`;
  const talks = boardTalks(d.talks || []);
  if (!all.length) { box.innerHTML = `${bar}<p class="hint bd-empty">No tasks yet. A chat started on a ticket or PR is a task; any other chat is a talk until you make it one or it changes code and says it's done. Start one with New task, or make one of your talks a task below.</p>${talks}`; return; }
  const count = (id) => list.filter((t) => t.column === id).length;
  const older = all.filter((t) => oldDone(t) && shown(t, { ...f, done: 'all' })).length;
  const where = d.tracker === 'github' ? 'GitHub' : d.tracker === 'jira' ? 'Jira' : 'the PR';
  const tip = { todo: `Its ticket is to do in ${where}`, progress: `Its ticket is in progress in ${where}; without a ticket, no open PR yet`, review: `Its ticket is in a review status; without one, its PR is open`, done: `Its ticket is done; without one, its PR is merged` };
  const firstDone = stages.find((s) => s.phase === 'done')?.id;
  const colTip = (s) => (s.status ? `${s.status} in ${where}${s.phase === 'done' ? ', a done status' : s.phase === 'todo' ? ', a to do status' : ''}. Drag the header to move the column.` : tip[s.id] || '');
  const head = stages.map((s) => `<div class="bd-col-h" data-col-h="${esc(s.id)}"${s.status ? ' draggable="true"' : ''} title="${esc(colTip(s))}"><span>${esc(s.label)}</span><b>${count(s.id)}</b>${s.id === firstDone && f.done === '' && older ? `<button type="button" class="linkish bd-older" data-bd-older title="Done more than a day ago">+${older} older</button>` : ''}</div>`).join('');
  const lanes = f.group ? [...new Set(list.map((t) => laneOf(t, f.group)))].sort((a, b) => (!a) - (!b) || a.localeCompare(b)) : [''];
  const body = lanes.map((lane) => {
    const mine = list.filter((t) => !f.group || laneOf(t, f.group) === lane);
    const cells = stages.map((s) => `<div class="bd-cell" data-col="${esc(s.id)}">${mine.filter((t) => t.column === s.id).map(boardCard).join('')}</div>`).join('');
    return `${f.group ? `<div class="bd-lane"><span>${esc(lane || `No ${BOARD_GROUPS[f.group].toLowerCase()}`)} <small>${mine.length}</small></span></div>` : ''}${cells}`;
  }).join('');
  box.innerHTML = `${bar}<div class="bd-scroll"><div class="bd" style="--cols:${stages.length}">${head}${body}</div></div>${list.length ? '' : '<p class="hint bd-empty">No tasks match this filter.</p>'}
    <div class="bd-bin" data-stage="stop" title="Drop a card here to stop its chat">Drop here to stop the chat</div>${talks}`;
}

$('#board').addEventListener('change', (e) => {
  const f = boardFilter();
  const s = e.target.closest('[data-bd]'), tick = e.target.closest('[data-bd-tick]');
  if (s) { s.blur(); setBoardFilter({ ...f, [s.dataset.bd]: s.value }); }
  else if (tick) setBoardFilter({ ...f, [tick.dataset.bdTick]: tick.checked ? '1' : '' });
});
$('#board').addEventListener('click', (e) => {
  const who = e.target.closest('[data-bd-who]');
  if (who) return setBoardFilter({ ...boardFilter(), who: who.dataset.bdWho });
  if (e.target.closest('[data-bd-clear]')) return setBoardFilter({ ...BOARD_DEFAULT });
  if (e.target.closest('[data-bd-older]')) return setBoardFilter({ ...boardFilter(), done: 'all' });
  const card = e.target.closest('[data-bd-task]');
  const act = e.target.closest('[data-bd-do]');
  if (card && act) {
    const t = taskById(card.dataset.bdTask);
    if (!t) return;
    if (act.dataset.bdDo === 'open') openTaskChat(t);
    else if (act.dataset.bdDo === 'say') askSay(t);
    else askMove(t, act.dataset.to);
    return;
  }
  if (card && !e.target.closest('.bd-menu, [data-bd-menu]')) openTask(card.dataset.bdTask);
});
$('#board').addEventListener('keydown', (e) => {
  const card = e.target.closest('[data-bd-task]');
  if (card && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openTask(card.dataset.bdTask); }
});
$('#tasks-refresh').onclick = () => loadBoard();

// ---------------------------------------------------------------- moving a task by hand
// Drag a card to another column to move its ticket there (a Jira status column: that status; a
// phase column: lib/tasks.mjs phaseMoveOf and statusFor), or onto the bin to stop its chat. The ⋯
// menu (also for the keyboard and the phone) lists the project's statuses and the agent's steps
// from the server's table (lib/tasks.mjs MOVES): a step to Ready asks whether to skip the
// before-done check too; one to Working asks for a note for the chat. Every move waits 10 seconds
// with Undo before it is sent.
const MOVE_TEXT = { working: 'Working: send it back with a note', checks: 'Checks: run the before-done check now', review: 'Review: start a review round now',
  fix: 'Fix: send the last findings again', ready: 'Ready: skip the reviewers', stop: 'Stop the chat' };
const canMove = (from, to) => !!boardData?.moves?.[to]?.from?.includes(from);
const targetsOf = (from) => Object.keys(boardData?.moves || {}).filter((to) => canMove(from, to));
const taskById = (id) => (boardData?.tasks || []).find((t) => t.id === id);
// Whether a card's ticket can go to a column: a status its project has (or none known yet), or a
// phase (the same rule as lib/tasks.mjs phaseMoveOf).
const columnById = (id) => (boardData?.columns || []).find((c) => c.id === id);
function columnOk(t, id) {
  const c = columnById(id);
  if (!c || !t.ticketRef || t.column === id) return false;
  if (!c.status) return !(t.ticketRef.startsWith('gh:') && c.id === 'review');
  const known = boardData?.statuses?.[t.ticket.split('-')[0]] || [];
  return t.ticketRef.startsWith('issue:') && (!known.length || known.some((x) => x.name === c.status));
}
const phaseLabel = (id) => columnById(id)?.label || id;
// The statuses a card's ticket can be moved to from its menu: its project's, as seen on tickets.
function statusesOf(t) {
  if (!t.ticketRef) return [];
  if (t.ticketRef.startsWith('gh:')) return t.phase === 'done' ? [{ name: 'Open', label: 'Reopen' }] : [{ name: 'Closed', label: 'Close as done' }];
  return (boardData?.statuses?.[t.ticket.split('-')[0]] || []).filter((x) => x.name !== t.ticketStatus).map((x) => ({ name: x.name, label: x.name }));
}
// When a plugin can ask Jira (twg), the menu lists the moves Jira allows from the ticket's status
// now, by their names, instead of the statuses seen on tickets.
async function allowedMoves(t, m) {
  let r;
  try { r = await (await fetch(`/api/tasks/transitions?key=${encodeURIComponent(t.ticket)}`)).json(); } catch { return; }
  const box = m.querySelector('.bd-menu-st');
  if (!box || !m.isConnected || !Array.isArray(r?.transitions)) return;
  const list = r.transitions.filter((x) => x.to && x.to !== t.ticketStatus);
  box.innerHTML = list.map((x) => `<button type="button" role="menuitem" data-bd-status="${esc(x.to)}"${x.name !== x.to ? ` title="${esc(x.name)}"` : ''}>${esc(x.to)}</button>`).join('')
    || '<p class="hint">Jira allows no move from here.</p>';
}
// A ticket move: to a column (`phase`) or to a status from the menu. 10 seconds with Undo, as other moves.
function queueTicketMove(t, { phase = null, status = null }) {
  const what = status || phaseLabel(phase);
  clearTimeout(pendingMoves.get(t.id));
  pendingMoves.set(t.id, setTimeout(async () => {
    pendingMoves.delete(t.id);
    try { const r = await post(`/api/tasks/${encodeURIComponent(t.id)}/move`, phase ? { phase } : { status }); boardToast(esc(r.text || 'Done.')); }
    catch (e) { boardToast(`Couldn't move ${esc(t.ticket)}: ${esc(e.message)}`, { ms: 12_000 }); }
    loadBoard(true);
  }, 10_000));
  boardToast(`Moving ${esc(t.ticket)} to ${esc(what)}…`, { undo: () => { clearTimeout(pendingMoves.get(t.id)); pendingMoves.delete(t.id); boardToast('Not moved.'); }, ms: 10_000 });
}

function boardToast(html, { undo = null, action = null, ms = 6000 } = {}) {
  let el = $('#bd-toast');
  if (!el) { el = document.createElement('div'); el.id = 'bd-toast'; el.setAttribute('role', 'status'); document.body.append(el); }
  el.innerHTML = `<span>${html}</span>${undo ? '<button type="button" data-bd-undo>Undo</button>' : ''}${action ? `<button type="button" data-bd-act>${esc(action[0])}</button>` : ''}`;
  el.hidden = false;
  el.onclick = (e) => { if (e.target.closest('[data-bd-undo]')) { el.hidden = true; undo(); } else if (e.target.closest('[data-bd-act]')) { el.hidden = true; action[1](); } };
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.hidden = true; }, ms);
}

function askMove(t, to) {
  if (!canMove(t.stage, to)) return;
  if (to !== 'ready' && to !== 'working') return queueMove(t, to, {});
  const box = $('#mv');
  box.hidden = false;
  $('#mv-name').textContent = to === 'ready' ? `Mark ready: ${t.title}` : `Back to Working: ${t.title}`;
  $('#mv-body').innerHTML = to === 'ready'
    ? `<p>The PR door lets this change through without the reviewers. Any further edit by the chat drops this, as it drops a verdict.</p>
      <label class="bd-tick"><input type="checkbox" id="mv-skip"> Also skip the before-done check</label>
      <p class="hint">Unticked, a failing check still holds the PR.</p>`
    : `<label for="mv-note">A note for the chat (optional)</label><textarea id="mv-note" rows="3" data-talk spellcheck="true" placeholder="What still needs doing"></textarea>
      <p class="hint">Any ready review no longer counts, so the next PR needs a new one.</p>`;
  $('#mv-ok').textContent = to === 'ready' ? 'Skip the reviewers' : 'Send it back';
  $('#mv-ok').onclick = () => { const skipCheck = !!$('#mv-skip')?.checked, note = $('#mv-note')?.value || ''; box.hidden = true; queueMove(t, to, { skipCheck, note }); };
  ($('#mv-note') || $('#mv-ok')).focus();
}
$('#mv-cancel').onclick = () => { $('#mv').hidden = true; };
$('#mv').addEventListener('click', (e) => { if (e.target.id === 'mv') $('#mv').hidden = true; });
$('#mv').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); $('#mv').hidden = true; } });

// Moves waiting out their 10 seconds, one per task; each toast's Undo cancels its own.
const pendingMoves = new Map();
function queueMove(t, to, opts) {
  const label = to === 'stop' ? 'Stopping' : `Moving to ${(boardData.stages.find((s) => s.id === to) || {}).label || to}`;
  clearTimeout(pendingMoves.get(t.id));
  pendingMoves.set(t.id, setTimeout(async () => {
    pendingMoves.delete(t.id);
    try {
      const r = await post(`/api/tasks/${encodeURIComponent(t.id)}/move`, { from: t.stage, to, ...opts });
      boardToast(esc(r.text || 'Done.'));
    } catch (e) {
      if (e.data?.needsOpen) boardToast(`Couldn't move it: ${esc(e.message)}.`, { action: ['Open the chat', () => openTaskChat(t)], ms: 12_000 });
      else boardToast(`Couldn't move it: ${esc(e.message)}`, { ms: 9000 });
    }
    loadBoard(true);
  }, 10_000));
  boardToast(`${esc(label)}: ${esc(t.title)}…`, { undo: () => { clearTimeout(pendingMoves.get(t.id)); pendingMoves.delete(t.id); boardToast('Not moved.'); }, ms: 10_000 });
}

// Drag and drop.
$('#board').addEventListener('dragstart', (e) => {
  // A status column's header: drag it before another to put the columns in your order (saved).
  const h = e.target.closest?.('[data-col-h][draggable="true"]');
  if (h) {
    e.dataTransfer.setData('text/plain', h.dataset.colH);
    e.dataTransfer.effectAllowed = 'move';
    h.classList.add('dragging');
    for (const x of document.querySelectorAll('#board [data-col-h]')) x.classList.add(x !== h && columnById(x.dataset.colH)?.status ? 'drop-ok' : 'drop-no');
    $('#board').dataset.draggingCol = h.dataset.colH;
    return;
  }
  const card = e.target.closest('[data-bd-task]'), t = card && taskById(card.dataset.bdTask);
  if (!t) return;
  e.dataTransfer.setData('text/plain', t.id);
  e.dataTransfer.effectAllowed = 'move';
  card.classList.add('dragging');
  for (const cell of document.querySelectorAll('#board [data-col]')) cell.classList.add(columnOk(t, cell.dataset.col) ? 'drop-ok' : 'drop-no');
  for (const bin of document.querySelectorAll('#board [data-stage="stop"]')) bin.classList.add(canMove(t.stage, 'stop') ? 'drop-ok' : 'drop-no');
  $('#board').dataset.dragging = t.id;
});
$('#board').addEventListener('dragend', () => {
  for (const el of document.querySelectorAll('#board .drop-ok, #board .drop-no, #board .drop-on, #board .dragging')) el.classList.remove('drop-ok', 'drop-no', 'drop-on', 'dragging');
  delete $('#board').dataset.dragging;
  delete $('#board').dataset.draggingCol;
});
// Put column `from` where `to` is, and keep that order (POST /api/tasks/columns).
async function moveColumn(from, to) {
  const names = (boardData?.columns || []).filter((c) => c.status).map((c) => c.status);
  const a = columnById(from)?.status, b = columnById(to)?.status;
  if (!a || !b || a === b) return;
  const rest = names.filter((n) => n !== a);
  rest.splice(rest.indexOf(b) + (names.indexOf(a) < names.indexOf(b) ? 1 : 0), 0, a);
  try { await post('/api/tasks/columns', { order: rest }); } catch (e) { boardToast(`Couldn't keep the order: ${esc(e.message)}`); }
  loadBoard(true);
}
$('#board').addEventListener('dragover', (e) => {
  const cell = e.target.closest('[data-col].drop-ok, [data-stage].drop-ok, [data-col-h].drop-ok');
  if (!cell) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  for (const el of document.querySelectorAll('#board .drop-on')) if (el !== cell) el.classList.remove('drop-on');
  cell.classList.add('drop-on');
});
$('#board').addEventListener('drop', (e) => {
  const head = e.target.closest('[data-col-h].drop-ok');
  if (head && $('#board').dataset.draggingCol) { e.preventDefault(); return moveColumn($('#board').dataset.draggingCol, head.dataset.colH); }
  const cell = e.target.closest('[data-col].drop-ok, [data-stage].drop-ok'), t = taskById($('#board').dataset.dragging || e.dataTransfer.getData('text/plain'));
  if (!cell || !t) return;
  e.preventDefault();
  if (cell.dataset.col) { const c = columnById(cell.dataset.col); queueTicketMove(t, c?.status ? { status: c.status } : { phase: cell.dataset.col }); }
  else askMove(t, cell.dataset.stage);
});

// The ⋯ menu: the same moves, for the keyboard and touch.
$('#board').addEventListener('click', (e) => {
  const b = e.target.closest('[data-bd-menu]');
  document.querySelector('.bd-menu')?.remove();
  if (!b) return;
  e.stopPropagation();
  const t = taskById(b.dataset.bdMenu), list = t ? targetsOf(t.stage) : [];
  const m = document.createElement('div');
  m.className = 'bd-menu';
  m.setAttribute('role', 'menu');
  m.innerHTML = `<button type="button" role="menuitem" data-bd-act="open">Open the chat</button><button type="button" role="menuitem" data-bd-act="say">Send it a message…</button><button type="button" role="menuitem" data-bd-act="rounds">Rounds and checks</button>
    ${t?.ticketRef ? `<div class="bd-menu-h">Move ${esc(t.ticketRef.startsWith('gh:') ? 'the issue' : t.ticket)} to…</div><div class="bd-menu-st">${statusesOf(t).map((x) => `<button type="button" role="menuitem" data-bd-status="${esc(x.name)}">${esc(x.label)}</button>`).join('') || '<p class="hint">No other status seen for this project yet: drag the card to a column.</p>'}</div>` : ''}
    <div class="bd-menu-h">Agent</div>${list.length ? list.map((to) => `<button type="button" role="menuitem" data-bd-to="${to}">${esc(MOVE_TEXT[to] || to)}</button>`).join('') : '<p class="hint">Nothing for the agent from here.</p>'}`;
  b.closest('.bd-card').append(m);
  m.querySelector('button')?.focus();
  if (t?.ticketRef?.startsWith('issue:')) allowedMoves(t, m);
  m.addEventListener('click', (ev) => {
    const to = ev.target.closest('[data-bd-to]')?.dataset.bdTo, act = ev.target.closest('[data-bd-act]')?.dataset.bdAct, status = ev.target.closest('[data-bd-status]')?.dataset.bdStatus;
    if (!to && !act && !status) return;
    ev.stopPropagation(); m.remove();
    if (status) queueTicketMove(t, { status });
    else if (to) askMove(t, to);
    else if (act === 'open') openTaskChat(t);
    else if (act === 'say') askSay(t);
    else openTask(t.id);
  });
  m.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { ev.stopPropagation(); m.remove(); b.focus(); } });
}, true);
document.addEventListener('click', (e) => { if (!e.target.closest('.bd-menu')) document.querySelector('.bd-menu')?.remove(); });

// Open a task's chat, and send it a message as if you typed it there (which also starts its agent
// again when it isn't running).
async function openTaskChat(t) {
  openChat(true, true);
  await openSession(t.id, t.cwd || '');
}
function askSay(t) {
  const box = $('#mv');
  box.hidden = false;
  $('#mv-name').textContent = `Message: ${t.title}`;
  $('#mv-body').innerHTML = `<label for="mv-note">What to tell the chat</label><textarea id="mv-note" rows="4" data-talk spellcheck="true" placeholder="e.g. Carry on. Or: the test still fails on CI, look at the log."></textarea>
    <p class="hint">Opens the chat and sends this as your message.</p>`;
  $('#mv-ok').textContent = 'Send';
  $('#mv-ok').onclick = async () => {
    const text = $('#mv-note').value.trim();
    if (!text) return;
    box.hidden = true;
    await openTaskChat(t);
    send(text);
  };
  $('#mv-note').focus();
}
$('#tasks-new').onclick = () => {
  newChat();
  chat.nextKind = 'task';
  openChat(true, true);
  chatSub();
  $('#chat-text').focus();
};
$('#board').addEventListener('click', async (e) => {
  const open = e.target.closest('[data-bd-open]'), promote = e.target.closest('[data-bd-promote]');
  if (open) { e.preventDefault(); openTaskChat({ id: open.dataset.bdOpen, cwd: open.dataset.cwd }); }
  if (promote) {
    promote.disabled = true;
    try { await post('/api/chat/kind', { chat: promote.dataset.bdPromote, kind: 'task' }); boardToast('It is a task now: its next DONE: starts a review.'); }
    catch (err) { boardToast(`Couldn't change it: ${esc(err.message)}`); }
    loadBoard(true);
  }
});
