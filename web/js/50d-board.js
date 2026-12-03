// Tasks: every chat as a card on the pipeline (GET /api/tasks, lib/tasks.mjs), one column per
// stage with a count, optionally in lanes by repo, ticket, project or agent. The filter decides
// what shows: mine (chats you're in, here or in a terminal) or all (with scheduled runs and
// hand-offs), a repo, an agent, needs you only, and hide merged. The filter is kept in the address
// bar (#tasks?…), so a view can be bookmarked. A card opens the task (web/js/50c-task.js).

let boardData = null, boardTimer = null;
const BOARD_DEFAULT = { who: 'mine', repo: '', agent: '', group: '', needs: '', merged: '' };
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
const shown = (t, f) => (f.who === 'all' || t.origin === 'here' || t.origin === 'outside') && (!f.repo || t.repo === f.repo) && (!f.agent || t.agent === f.agent)
  && (!f.needs || t.stage === 'needs') && (!f.merged || t.stage !== 'merged');

async function loadBoard(quiet = false) {
  if (!boardData && !quiet) $('#board').innerHTML = skeleton(3);
  try { boardData = await getJson('/api/tasks'); } catch (e) { if (!quiet) boardData = { error: e.message, tasks: [], stages: [] }; }
  renderBoard();
  clearTimeout(boardTimer);
  boardTimer = setTimeout(() => { if (!$('#v-tasks').hidden && !document.hidden) loadBoard(true); }, 10_000);
}

function boardCard(t) {
  const facts = [t.ticket && t.repo ? t.repo.split('/').pop() : t.repo, t.agent && t.agent !== 'copilot' ? t.agent : '', ORIGIN_TEXT[t.origin] || ''].filter(Boolean).join(' · ');
  return `<div class="bd-card s-${esc(t.status)}" role="button" tabindex="0" data-bd-task="${esc(t.id)}" title="${esc(t.title)}: click for its rounds">
    <div class="bd-t"><i class="bd-dot" title="${esc(STATUS_TEXT[t.status] || 'closed')}"></i><b>${esc(t.ticket ? t.title.replace(new RegExp(`^${t.ticket}:?\\s*`), '') : t.title)}</b></div>
    <div class="bd-m">${t.ticket ? `<span class="bd-key">${esc(t.ticket)}</span>` : ''}<span class="stage-chip t-${esc(t.chip.tone || 'none')}"><i></i>${esc(t.chip.text)}</span></div>
    <div class="bd-f"><span>${esc(facts)}</span><span>${esc(shortAgo(t.updatedAt))}</span></div></div>`;
}

function renderBoard() {
  const d = boardData, box = $('#board');
  if (!d || $('#v-tasks').hidden) return;
  if (d.error) { box.innerHTML = `<div class="err">${esc(d.error)}</div>`; return; }
  const f = boardFilter(), all = d.tasks || [], stages = d.stages || [];
  const opts = (key, label) => {
    const vals = [...new Set(all.map((t) => t[key]).filter(Boolean))].sort();
    if (!vals.length && !f[key]) return '';
    return `<select class="qf${f[key] ? ' on' : ''}" data-bd="${key}" aria-label="${label}"><option value="">${label}: all</option>${vals.map((v) => `<option value="${esc(v)}"${f[key] === v ? ' selected' : ''}>${label}: ${esc(v)}</option>`).join('')}</select>`;
  };
  const list = all.filter((t) => shown(t, f));
  $('#tasks-sub').textContent = `${list.length} of ${all.length} task${all.length === 1 ? '' : 's'}`;
  const bar = `<div class="bd-bar"><span class="seg" role="group" aria-label="Whose tasks"><button type="button" data-bd-who="mine" class="${f.who === 'mine' ? 'on' : ''}" title="Chats you're in, here or in a terminal or editor">Mine</button><button type="button" data-bd-who="all" class="${f.who === 'all' ? 'on' : ''}" title="Also scheduled runs and hand-offs">All</button></span>
    ${opts('repo', 'Repo')}${opts('agent', 'Agent')}
    <select class="qf${f.group ? ' on' : ''}" data-bd="group" aria-label="Lanes">${Object.entries(BOARD_GROUPS).map(([k, v]) => `<option value="${k}"${f.group === k ? ' selected' : ''}>${k ? `Lanes: ${v}` : v}</option>`).join('')}</select>
    <label class="bd-tick"><input type="checkbox" data-bd-tick="needs"${f.needs ? ' checked' : ''}> Needs you only</label>
    <label class="bd-tick"><input type="checkbox" data-bd-tick="merged"${f.merged ? ' checked' : ''}> Hide merged</label>
    ${Object.entries(f).some(([k, v]) => v !== BOARD_DEFAULT[k]) ? '<button type="button" class="qf-clear" data-bd-clear>Clear filters</button>' : ''}</div>`;
  if (!all.length) { box.innerHTML = `${bar}<p class="hint bd-empty">No tasks yet. A chat shows up here once it is working on code: it changes files, gets reviewed or opens a PR.</p>`; return; }
  const count = (id) => list.filter((t) => t.stage === id).length;
  const head = stages.map((s) => `<div class="bd-col-h${s.github ? ' bd-gh' : ''}" title="${s.github ? 'From GitHub: the PR, its CI and reviewers, and the merge' : ''}"><span>${esc(s.label)}</span><b>${count(s.id)}</b></div>`).join('');
  const lanes = f.group ? [...new Set(list.map((t) => laneOf(t, f.group)))].sort((a, b) => (!a) - (!b) || a.localeCompare(b)) : [''];
  const body = lanes.map((lane) => {
    const mine = list.filter((t) => !f.group || laneOf(t, f.group) === lane);
    const cells = stages.map((s) => `<div class="bd-cell${s.github ? ' bd-gh' : ''}" data-stage="${esc(s.id)}">${mine.filter((t) => t.stage === s.id).map(boardCard).join('')}</div>`).join('');
    return `${f.group ? `<div class="bd-lane"><span>${esc(lane || `No ${BOARD_GROUPS[f.group].toLowerCase()}`)} <small>${mine.length}</small></span></div>` : ''}${cells}`;
  }).join('');
  box.innerHTML = `${bar}<div class="bd-scroll"><div class="bd" style="--cols:${stages.length}">${head}${body}</div></div>${list.length ? '' : '<p class="hint bd-empty">No tasks match this filter.</p>'}`;
}

$('#board').addEventListener('change', (e) => {
  const f = boardFilter();
  const s = e.target.closest('[data-bd]'), tick = e.target.closest('[data-bd-tick]');
  if (s) setBoardFilter({ ...f, [s.dataset.bd]: s.value });
  else if (tick) setBoardFilter({ ...f, [tick.dataset.bdTick]: tick.checked ? '1' : '' });
});
$('#board').addEventListener('click', (e) => {
  const who = e.target.closest('[data-bd-who]');
  if (who) return setBoardFilter({ ...boardFilter(), who: who.dataset.bdWho });
  if (e.target.closest('[data-bd-clear]')) return setBoardFilter({ ...BOARD_DEFAULT });
  const card = e.target.closest('[data-bd-task]');
  if (card) openTask(card.dataset.bdTask);
});
$('#board').addEventListener('keydown', (e) => {
  const card = e.target.closest('[data-bd-task]');
  if (card && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openTask(card.dataset.bdTask); }
});
$('#tasks-refresh').onclick = () => loadBoard();
