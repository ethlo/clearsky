// One task on the pipeline (lib/tasks.mjs): the stages as a diagram with this task's stage lit and
// its round on the review loop, the rounds it went through (reviews and before-done checks), and
// its PRs. Opened from the stage chip on a Work row or in the chat header. Plain SVG, no library.

// Where each stage sits: the main line left to right, Fix and Needs you below it.
const TK_W = 112, TK_H = 38, TK_GAP = 26;
const TK_POS = { working: [0, 0], checks: [1, 0], review: [2, 0], ready: [3, 0], pr: [4, 0], ci: [5, 0], merged: [6, 0], fix: [1.5, 1], needs: [3, 1] };
const tkXY = (id) => { const [c, r] = TK_POS[id]; return [c * (TK_W + TK_GAP), r * (TK_H + 46)]; };

// The stage chip: shown when a task is past plain work, or its check failed. Opens the task.
function stageChip(id) {
  const t = cpLinks.tasks?.[id];
  if (!t?.chip || t.chip.text === 'Working') return '';
  return `<button type="button" class="stage-chip t-${esc(t.chip.tone || 'none')}" data-task="${esc(id)}" title="Where this task stands on the pipeline. Click for its rounds."><i></i>${esc(t.chip.text)}</button>`;
}

function taskDiagram(stages, task) {
  const label = Object.fromEntries(stages.map((s) => [s.id, s]));
  const mid = (id) => { const [x, y] = tkXY(id); return [x + TK_W / 2, y + TK_H / 2]; };
  const edge = (a, b, { from = 'r', to = 'l', cls = '' } = {}) => {
    const [ax, ay] = tkXY(a), [bx, by] = tkXY(b);
    const p = (x, y, side) => (side === 'r' ? [x + TK_W, y + TK_H / 2] : side === 'l' ? [x, y + TK_H / 2] : side === 'b' ? [x + TK_W / 2, y + TK_H] : [x + TK_W / 2, y]);
    const [x1, y1] = p(ax, ay, from), [x2, y2] = p(bx, by, to);
    return `<path class="tk-edge ${cls}" d="M${x1} ${y1} L${x2} ${y2}" marker-end="url(#tk-arrow)"/>`;
  };
  const edges = [['working', 'checks'], ['checks', 'review'], ['review', 'ready'], ['ready', 'pr'], ['pr', 'ci'], ['ci', 'merged']].map(([a, b]) => edge(a, b)).join('')
    + edge('review', 'fix', { from: 'b', to: 'r', cls: 'loop' }) + edge('fix', 'checks', { from: 't', to: 'b', cls: 'loop' })
    + edge('review', 'needs', { from: 'b', to: 't', cls: 'loop' });
  const nodes = Object.keys(TK_POS).map((id) => {
    const [x, y] = tkXY(id), s = label[id] || { label: id };
    return `<g class="tk-node${s.github ? ' gh' : ''}${task.stage === id ? ' on' : ''}"><rect x="${x}" y="${y}" width="${TK_W}" height="${TK_H}" rx="8"/><text x="${x + TK_W / 2}" y="${y + TK_H / 2 + 4}">${esc(s.label)}</text></g>`;
  }).join('');
  const r = task.review;
  const [fx, fy] = mid('fix');
  const round = r?.round ? `<text class="tk-round" x="${fx}" y="${fy + TK_H / 2 + 16}">round ${r.round}/${r.limit || r.round}</text>` : '';
  const w = 7 * TK_W + 6 * TK_GAP, h = TK_H * 2 + 46 + 24;
  return `<svg class="tk-svg" viewBox="-4 -4 ${w + 8} ${h + 8}" role="img" aria-label="The pipeline, with this task at ${esc(label[task.stage]?.label || task.stage)}">
    <defs><marker id="tk-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z"/></marker></defs>${edges}${nodes}${round}</svg>`;
}

function timelineRow(e) {
  const when = `<span class="tk-at">${esc(ago(e.at))}</span>`;
  if (e.kind === 'move') {
    const name = (id) => ({ working: 'Working', checks: 'Checks', review: 'Review', fix: 'Fix', ready: 'Ready', stop: 'Stopped' })[id] || id;
    return `<li class="wait">${when}<b>You moved it to ${esc(name(e.to))}</b>${e.to === 'ready' ? `<span>${e.skipCheck ? 'reviewers and check skipped' : 'reviewers skipped'}</span>` : ''}${e.note ? `<small>${esc(e.note)}</small>` : ''}</li>`;
  }
  if (e.kind === 'check') return `<li class="${e.passed ? 'ok' : 'bad'}">${when}<b>Checks ${e.passed ? 'passed' : `failed (exit ${esc(e.code)})`}</b><code>${esc(e.what)}</code></li>`;
  const v = e.verdict === 'ready' ? 'ready' : e.verdict === 'fix_first' ? 'fix first' : 'no verdict';
  const who = (e.reviewers || []).filter((x) => x.role && x.role !== 'all').map((x) => `${x.role}${x.model ? ` (${x.model})` : ''}: ${x.verdict === 'ready' ? 'ready' : x.verdict ? 'fix first' : 'no verdict'}`).join(' · ');
  const items = e.items || [], gone = e.disproved || [];
  const at = (f) => `<code>${esc(f.file)}${f.line ? `:${esc(f.line)}` : ''}</code>`;
  const by = (f) => (f.by || []).filter((r) => r !== 'all').join(', ');
  const list = items.length || gone.length ? `<details class="tk-found"><summary>${items.length ? `${items.length} finding${items.length === 1 ? '' : 's'}` : 'No findings left'}${gone.length ? ` · ${gone.length} disproved` : ''}${e.unchecked ? ' · not checked' : ''}</summary>
    ${items.length ? `<ul>${items.map((f) => `<li><span class="tk-sev ${esc(f.severity)}">${esc(f.severity)}</span>${at(f)} ${esc(f.what)}${by(f) ? ` <small class="tk-by">found by ${esc(by(f))}</small>` : ''}</li>`).join('')}</ul>` : ''}
    ${gone.length ? `<p class="hint">Disproved by the checker against the code, so the chat didn't get these:</p><ul class="gone">${gone.map((f) => `<li>${at(f)} <s>${esc(f.what)}</s><small>${f.same_as ? 'Repeats another finding: ' : ''}${esc(f.why)}</small></li>`).join('')}</ul>` : ''}</details>` : '';
  return `<li class="${e.verdict === 'ready' ? 'ok' : e.verdict ? 'bad' : 'wait'}">${when}<b>Review round ${esc(e.round ?? '?')}${e.auto ? '' : ' (asked by the chat)'}: ${v}</b>${e.full ? '<span title="The contracts and claims hunters ran too">full pass</span>' : ''}${e.findings && !list ? `<span>${esc(e.findings)} finding${e.findings === 1 ? '' : 's'}</span>` : ''}${e.change ? `<span class="tk-ch" title="The change this round judged">change ${esc(e.change)}</span>` : ''}${who ? `<small>${esc(who)}</small>` : ''}${list}</li>`;
}

async function openTask(id) {
  const box = $('#task');
  box.hidden = false;
  box.dataset.id = id;
  $('#tk-name').textContent = 'Task';
  $('#tk-body').innerHTML = '<span class="typing">Loading</span>';
  try {
    const d = await getJson(`/api/tasks/${encodeURIComponent(id)}`), t = d.task;
    $('#tk-name').textContent = t.title;
    const prs = (t.prs || []).map((p) => `<a href="${esc(p.url || '#')}" target="_blank" rel="noopener" data-pr="${esc(`${p.repo}#${p.number}`)}">${esc(p.repo)}#${esc(p.number)}</a> <small>${p.state === 'open' ? `${p.draft ? 'draft' : 'open'}${p.ci ? `, CI ${esc(p.ci.toLowerCase())}` : ''}` : esc(p.state)}</small>`).join(' · ');
    const facts = [t.repo && esc(t.repo), t.ticket && `<a href="${esc(itemForKey(t.ticketRef)?.url || '#')}" target="_blank" rel="noopener" ${t.ticketRef?.startsWith('gh:') ? `data-gh="${esc(t.ticket)}"` : `data-issue="${esc(t.ticket)}"`}>${esc(t.ticket)}</a>${t.ticketStatus ? ` (${esc(t.ticketStatus)})` : ''}`, t.review?.change && `reviewed change ${esc(t.review.change)}`].filter(Boolean).join(' · ');
    $('#tk-body').innerHTML = `<div class="tk-top"><span class="stage-chip t-${esc(t.chip.tone || 'none')}"><i></i>${esc(t.chip.text)}</span><span class="tk-facts">${facts}</span><span class="spacer"></span><button type="button" class="icon-btn small" data-tk-open>Open the chat</button></div>
      ${taskDiagram(d.stages, t)}
      ${prs ? `<p class="tk-prs">PRs: ${prs}</p>` : ''}
      <h3 class="tk-h">Rounds</h3>
      ${d.timeline.length ? `<ol class="tk-line">${d.timeline.map(timelineRow).join('')}</ol>` : `<p class="hint">No review rounds or checks yet. A review starts by itself when the chat ends with a DONE: line${d.rounds ? '' : ' (automatic reviews are off in Settings)'}.</p>`}`;
    box.dataset.cwd = t.cwd || '';
  } catch (e) { $('#tk-body').innerHTML = `<div class="err">${esc(e.message)}</div>`; }
}
const closeTask = () => { $('#task').hidden = true; };
$('#tk-close').onclick = closeTask;
$('#tk-reload').onclick = () => openTask($('#task').dataset.id);
$('#task').addEventListener('click', (e) => {
  if (e.target.id === 'task') return closeTask();
  if (e.target.closest('[data-tk-open]')) { const { id, cwd } = $('#task').dataset; closeTask(); openChat(true, true); openSession(id, cwd); }
});
$('#task').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeTask(); } });
document.addEventListener('click', (e) => {
  const c = e.target.closest('.stage-chip[data-task]');
  if (!c) return;
  e.preventDefault(); e.stopPropagation();
  openTask(c.dataset.task);
}, true);
// The chat header's chip, and its Talk/Task switch: only a task goes into the review loop (a
// DONE: line starts a review), gets a chip and a card on the Tasks board. A chat started on a
// ticket or PR is a task unless you switch it; any other becomes one when it says DONE: with a
// change, unless you made it a talk.
function drawStage() {
  const el = $('#chat-stage');
  if (!el) return;
  const kind = chat.session && chat.turns ? cpLinks.kinds?.[chat.session] : null;
  const html = kind === 'task' ? stageChip(chat.session) : '';
  el.innerHTML = html;
  el.hidden = !html;
  const k = $('#chat-kind');
  k.hidden = !kind;
  if (!kind) return;
  k.innerHTML = `${icon(kind === 'task' ? 'board' : 'chat', 14)}${kind === 'task' ? 'Task' : 'Talk'}`;
  k.setAttribute('aria-pressed', String(kind === 'task'));
  k.title = kind === 'task'
    ? 'A task: its work is reviewed when it says DONE:, and it shows on the Tasks board. Click to make it a talk.'
    : 'A talk: not on the Tasks board. If it changes code and says DONE:, it becomes a task and is reviewed, unless you made it a talk yourself. Click to make it a task.';
}
$('#chat-kind').onclick = async () => {
  const id = chat.session, now = cpLinks.kinds?.[id];
  if (!id || !now) return;
  try {
    const r = await post('/api/chat/kind', { chat: id, kind: now === 'task' ? 'talk' : 'task' });
    cpLinks.kinds = { ...(cpLinks.kinds || {}), [id]: r.kind };
    drawStage();
    loadLinks();
  } catch (e) { $('#chat-sub').textContent = `Couldn't switch it: ${e.message}`; }
};
