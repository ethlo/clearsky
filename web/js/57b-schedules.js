// Clearsky page: scheduled chats. A message Clearsky sends to a new sandboxed chat at set times
// ("weekdays 08:30: check CI on my PRs"), like Claude Code's scheduled tasks (lib/schedules.mjs).
// Each run is an ordinary chat: what leaves the sandbox still waits for your OK.

let schedData = { schedules: [], running: [], sandbox: true };
let schedEdit = null; // the schedule being changed ('new' for a new one)
const SC_TEXT = { skipped: ['Nothing to report', 'gray'], working: ['Running', 'green'], 'needs-you': ['Needs your OK', 'amber'], done: ['Done', 'green'], failed: ['Didn’t run', 'red'], missed: ['Missed', 'gray'], queued: ['Waiting', 'gray'], stopped: ['Stopped', 'amber'] };

async function loadSchedules() {
  try { schedData = await getJson('/api/schedules'); } catch { return; }
  drawSchedules();
}
const whenAt = (iso) => { const d = new Date(iso); return sameDay(iso) ? hm(iso) : `${d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })} ${hm(iso)}`; };

function schedForm(s) {
  const v = s || { name: '', whenText: 'weekdays 08:30', cwd: '', prompt: '' };
  return `<form class="sc-form" data-sc-form="${esc(s?.id || 'new')}">
    <label>Name<input name="name" required maxlength="80" value="${esc(v.name)}" placeholder="Morning CI check"></label>
    <label>When<input name="when" required value="${esc(v.whenText)}" placeholder="weekdays 08:30"><small>weekdays 08:30 · mon,thu 16:15 · every 2h · every 15m · cron 0 9 * * 1-5 · on webhook</small></label>
    <label>Folder<input name="cwd" value="${esc(v.cwd || '')}" placeholder="${esc(chat.cwd || '~/dev/your-repo')} (optional)"><small>Where the chat works; empty: your first folder.</small></label>
    <label class="wide">Only when<select name="check">${checkOptions(v.watch?.check)}</select><small>Nothing picked: a chat every time. A check runs a fixed query first, with no AI, and a chat starts only when it finds something.</small></label>
    <div class="wide sc-watch" data-sc-watch>${watchFields(v.watch)}</div>
    <label class="wide">What the chat should do<textarea name="prompt" rows="4" data-talk spellcheck="true" placeholder="Check CI on my open PRs. For each failing one, find the cause and say what you'd change. Don't push anything.">${esc(v.prompt)}</textarea></label>
    <div class="sc-fb"><button type="submit" class="icon-btn small primary">${s ? 'Save' : 'Add schedule'}</button><button type="button" class="icon-btn small" data-sc-cancel>Cancel</button><span class="sc-err"></span></div></form>`;
}
// The checks plugins offer (lib/watches.mjs), and the settings of the one picked.
function checkOptions(picked) {
  const list = schedData.checks || [];
  return `<option value="">Always: no check</option>${list.map((c) => `<option value="${esc(c.id)}"${c.id === picked ? ' selected' : ''}>${esc(c.pluginLabel)}: ${esc(c.label)}</option>`).join('')}`
    + (picked && !list.some((c) => c.id === picked) ? `<option value="${esc(picked)}" selected>${esc(picked)} (not offered now)</option>` : '');
}
function watchFields(w, checkId = w?.check) {
  const c = (schedData.checks || []).find((x) => x.id === checkId);
  if (!c) return '';
  const val = (k) => w?.check === c.id ? w.params?.[k] ?? '' : '';
  const fields = c.params.map((p) => `<label>${esc(p.label)}${p.choices
    ? `<select name="p_${esc(p.key)}"${p.required ? ' required' : ''}>${p.choices.map((x) => `<option${x === val(p.key) ? ' selected' : ''}>${esc(x)}</option>`).join('')}</select>`
    : `<input name="p_${esc(p.key)}" value="${esc(val(p.key))}" placeholder="${esc(p.placeholder)}"${p.required ? ' required' : ''}>`}${p.hint ? `<small>${esc(p.hint)}</small>` : ''}</label>`).join('');
  const onlyNew = w?.check === c.id ? w.onlyNew : c.onlyNew;
  return `${c.about ? `<p class="sc-about">${esc(c.about)}</p>` : ''}${fields}
    <label>Then<select name="then"><option value="chat"${w?.then !== 'notify' ? ' selected' : ''}>Start a chat about it</option><option value="notify"${w?.then === 'notify' ? ' selected' : ''}>Just tell me (phone push)</option></select></label>
    <label class="sc-check"><input type="checkbox" name="onlyNew"${onlyNew ? ' checked' : ''}> Only what's new<small>Fire only on items this watch hasn't seen in 7 days.</small></label>
    <label>Quiet for (min)<input name="cooldownMinutes" type="number" min="0" value="${esc(w?.cooldownMinutes ?? 60)}"><small>The same finding doesn't fire again for this long.</small></label>
    <label>Chats a day, at most<input name="chatsPerDay" type="number" min="0" max="48" value="${esc(w?.chatsPerDay ?? 4)}"><small>After that it only tells you.</small></label>`;
}
document.addEventListener('change', (e) => {
  const sel = e.target.closest('.sc-form select[name=check]');
  if (sel) sel.closest('form').querySelector('[data-sc-watch]').innerHTML = watchFields(null, sel.value);
});

function drawSchedules() {
  const el = $('#schedules');
  if (!el || $('#v-schedules').hidden) return;
  const list = schedData.schedules || [];
  const allPaused = schedData.paused;
  $('#sc-sub').textContent = allPaused ? 'All paused' : list.length ? `${list.filter((s) => !s.paused).length} on` : '';
  $('#sc-all').textContent = allPaused ? 'Resume all' : 'Pause all';
  $('#sc-all').hidden = !list.length && !allPaused;
  const pausedBar = allPaused ? `<div class="sc-paused"><span class="lbl amber"><i></i>All paused</span> since ${esc(whenAt(new Date(allPaused).toISOString()))}. Nothing runs on its own until you resume; their due times are noted as skipped. Run now still works.</div>` : '';
  const warn = schedData.sandbox ? '' : '<div class="err">Scheduled chats run only in the sandbox, and it isn’t installed here. See <a href="/welcome">the set-up check</a>.</div>';
  const rows = list.map((s) => {
    if (schedEdit === s.id) return `<div class="sc-r">${schedForm(s)}</div>`;
    const last = s.runs?.[0];
    const waitsOk = last?.detail?.approval && s.needsApproval;
    const [txt, tone] = waitsOk ? ['Waiting for your approval', 'amber'] : last ? SC_TEXT[last.status] || [last.status, 'gray'] : [];
    const running = (schedData.running || []).includes(s.id);
    const check = s.watch && (schedData.checks || []).find((c) => c.id === s.watch.check);
    const watchLine = s.watch ? `<div class="sc-note">Watches: ${esc(check ? `${check.pluginLabel}: ${check.label}` : s.watch.check)}${s.watch.params?.env ? ` in ${esc(s.watch.params.env)}` : ''}${s.watch.params?.query ? ` · <code>${esc(s.watch.params.query)}</code>` : ''} · then ${s.watch.then === 'notify' ? 'tells you' : 'starts a chat'}</div>` : '';
    const approveLine = s.needsApproval ? `<div class="sc-note"><span class="lbl amber"><i></i>Needs your approval</span> This check reads ${esc(s.watch.params?.env || 'an environment')}, which asks every time. Approve this exact check to let it run; changing it asks again.</div>` : '';
    // Its webhook (lib/webhooks.mjs): the URL to give Grafana's contact point, and its secret.
    const hookUrl = s.hook ? `${(schedData.hookBases || [])[0] || ''}/hooks/run/${s.id}` : '';
    const hookLine = s.hook ? `<div class="sc-note sc-hook">Webhook: POST <code>${esc(hookUrl)}</code> with <code>Authorization: Bearer …</code>
      <button class="link" data-sc-copy="${esc(hookUrl)}">Copy URL</button> <button class="link" data-sc-copy="${esc(s.hook.secret)}">Copy secret</button>
      <button class="link" data-sc="hook-new" data-id="${esc(s.id)}" title="A new secret; the old one stops working">New secret</button>${s.when?.webhook ? '' : ` <button class="link" data-sc="hook-off" data-id="${esc(s.id)}">Turn off</button>`}
      ${(schedData.hookBases || []).length > 1 ? `<br>From outside: <code>${esc(schedData.hookBases.slice(1).map((b) => `${b}/hooks/run/${s.id}`).join(', '))}</code>` : ''}</div>` : '';
    return `<div class="sc-r${s.paused ? ' paused' : ''}"><div class="ho-m"><div class="ho-t">${esc(s.name)} <span class="sc-when">${icon('clock', 12)}${esc(s.whenText)}</span></div>${watchLine}${approveLine}${hookLine}
      <div class="ho-s">${s.paused || allPaused ? 'Paused' : s.when?.webhook ? 'When its webhook is called' : s.next ? `Next ${esc(whenAt(s.next))}` : ''}${s.cwd ? ` · ${esc(tilde(s.cwd))}` : ''}
        ${last ? ` · Last <span class="lbl ${tone}"><i></i>${esc(txt)}</span> ${esc(ago(last.at))}${last.detail?.hook ? ' from its webhook' : ''}` : ''}</div>
      ${last?.note && !waitsOk ? `<div class="sc-note">${esc(last.note)}</div>` : ''}</div>
      <div class="ho-a">${last?.session ? `<button class="icon-btn small" data-ho-chat="${esc(last.session)}" data-cwd="${esc(last.cwd || s.cwd || '')}">Open chat</button>` : ''}
        ${s.needsApproval ? `<button class="icon-btn small primary" data-sc="approve" data-id="${esc(s.id)}">Approve check</button>` : ''}
        <button class="icon-btn small" data-sc="run" data-id="${esc(s.id)}"${running ? ' disabled' : ''}>${running ? 'Running…' : 'Run now'}</button>
        <button class="icon-btn small" data-sc="${s.paused ? 'resume' : 'pause'}" data-id="${esc(s.id)}">${s.paused ? 'Resume' : 'Pause'}</button>
        ${s.hook ? '' : `<button class="icon-btn small" data-sc="hook-on" data-id="${esc(s.id)}" title="A URL that starts this run when called, say by a Grafana alert">Add webhook</button>`}
        <button class="icon-btn small" data-sc-edit="${esc(s.id)}">Edit</button>
        <button class="icon-btn small only" data-sc="remove" data-id="${esc(s.id)}" title="Remove this schedule" aria-label="Remove">✕</button></div></div>`;
  }).join('');
  el.innerHTML = warn + pausedBar + (schedEdit === 'new' ? `<div class="sc-r">${schedForm(null)}</div>` : '')
    + (list.length ? rows : schedEdit === 'new' ? '' : `<div class="empty">No scheduled chats yet. A schedule sends a message to a new chat in the sandbox at the times you pick: a morning check of CI on your PRs, a weekly look for dependency updates, a sweep of flaky tests. Each run shows up in Work and History like any chat, and anything that leaves the sandbox waits for your OK.</div>`);
}

$('#sc-all').onclick = async () => {
  const b = $('#sc-all');
  b.disabled = true;
  try {
    const r = await post('/api/schedules', { action: schedData.paused ? 'resume-all' : 'pause-all' });
    Object.assign(schedData, { schedules: r.schedules, paused: r.paused });
    if (r.stopped) $('#status').textContent = `Paused. Stopped ${r.stopped} chat${r.stopped === 1 ? '' : 's'} they had working.`;
    drawSchedules();
  } catch (err) { $('#status').textContent = err.message; }
  b.disabled = false;
};
$('#sc-new').onclick = () => { schedEdit = 'new'; drawSchedules(); $('#schedules [name=name]')?.focus(); };
document.addEventListener('click', async (e) => {
  if (e.target.closest('[data-sc-cancel]')) { schedEdit = null; drawSchedules(); return; }
  const ed = e.target.closest('[data-sc-edit]');
  if (ed) { schedEdit = ed.dataset.scEdit; drawSchedules(); return; }
  const cp = e.target.closest('[data-sc-copy]');
  if (cp) { navigator.clipboard?.writeText(cp.dataset.scCopy).then(() => { const was = cp.textContent; cp.textContent = 'Copied'; setTimeout(() => { cp.textContent = was; }, 1500); }, () => {}); return; }
  const b = e.target.closest('[data-sc]');
  if (!b) return;
  b.disabled = true;
  try {
    const r = await post('/api/schedules', { action: b.dataset.sc, id: b.dataset.id });
    if (b.dataset.sc === 'run') { $('#status').textContent = 'Started: its chat shows up in Work in a moment'; setTimeout(loadSchedules, 1500); }
    else { Object.assign(schedData, { schedules: r.schedules, paused: r.paused }); drawSchedules(); }
  } catch (err) { $('#status').textContent = err.message; b.disabled = false; }
});
document.addEventListener('submit', async (e) => {
  const f = e.target.closest('[data-sc-form]');
  if (!f) return;
  e.preventDefault();
  const id = f.dataset.scForm, d = Object.fromEntries(new FormData(f));
  try {
    const watch = d.check ? { check: d.check, params: Object.fromEntries(Object.entries(d).filter(([k]) => k.startsWith('p_')).map(([k, x]) => [k.slice(2), x])),
      then: d.then, onlyNew: !!d.onlyNew, cooldownMinutes: d.cooldownMinutes, chatsPerDay: d.chatsPerDay } : null;
    const r = await post('/api/schedules', { action: id === 'new' ? 'add' : 'edit', id, schedule: { name: d.name, when: d.when, cwd: d.cwd ? untildeHome(d.cwd) : '', prompt: d.prompt, watch } });
    schedEdit = null; schedData.schedules = r.schedules; drawSchedules();
  } catch (err) { f.querySelector('.sc-err').textContent = err.message; }
});
// "~/dev/x" as typed: the server wants the full path.
function untildeHome(p) { return p.startsWith('~/') && chat.home ? `${chat.home}${p.slice(1)}` : p; }
setInterval(() => { if (!document.hidden && !$('#v-schedules').hidden && !schedEdit) loadSchedules(); }, 15_000);
