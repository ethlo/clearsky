// Clearsky page: the Copilot chat, its sessions, references, theme and talk.
// The server joins web/js/*.js in name order into one script in index.html, so they share one scope.

// ---------------------------------------------------------------- Copilot chat

const chat = { session: null, cwd: null, turns: 0, stop: null, info: null, refs: [], files: [], title: null, items: [], queued: [] };
const CUR_KEY = 'clearsky.chatSession';
// Remember the open chat, so a reload picks it up again.
function rememberChat() {
  try { localStorage.setItem(CUR_KEY, chat.turns ? JSON.stringify({ id: chat.session, cwd: chat.cwd }) : ''); } catch {}
}
const CP_KEY = 'clearsky.copilot';
let cpPrefs = {};
try { cpPrefs = JSON.parse(localStorage.getItem(CP_KEY) || '{}'); } catch {}
// Each chat keeps the model, effort and access it was given, so switching back to it (or
// reopening it later) keeps its mode rather than taking whatever the pickers last showed.
const CHAT_MODES_KEY = 'clearsky.copilot.modes';
let chatModes = {};
try { chatModes = JSON.parse(localStorage.getItem(CHAT_MODES_KEY) || '{}') || {}; } catch {}
const pickerMode = () => ({ model: $('#cp-model').value.trim(), effort: $('#cp-effort').value, permission: $('#cp-perm').value });
function rememberMode(id = chat.session, mode = pickerMode()) {
  if (!id) return;
  delete chatModes[id];
  chatModes[id] = mode;
  const ids = Object.keys(chatModes);
  if (ids.length > 200) ids.slice(0, ids.length - 200).forEach((k) => delete chatModes[k]);
  try { localStorage.setItem(CHAT_MODES_KEY, JSON.stringify(chatModes)); } catch {}
}
function restoreMode(id) {
  const m = chatModes[id];
  if (!m || !chat.info?.permissions) return;
  $('#cp-model').value = m.model || '';
  $('#cp-effort').value = m.effort || '';
  if (chat.info.permissions[m.permission]) $('#cp-perm').value = m.permission;
  chatSub();
}
const saveCp = () => {
  cpPrefs = { model: $('#cp-model').value.trim(), effort: $('#cp-effort').value, permission: $('#cp-perm').value };
  try { localStorage.setItem(CP_KEY, JSON.stringify(cpPrefs)); } catch {}
  if (chat.turns) rememberMode();
  chatSub();
};
// ---------------------------------------------------------------- switching chats

// Chats you had open here lately, so you can hop between them (Alt+1…9, Alt+N for a new one).
const RECENT_KEY = 'clearsky.recentChats';
let recentChats = [];
try { recentChats = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); } catch {}
function saveRecent() { try { localStorage.setItem(RECENT_KEY, JSON.stringify(recentChats.slice(0, 8))); } catch {} }
function remember(id, cwd, title) {
  if (!id) return;
  // Tabs keep their place; a chat new to the list goes first.
  const old = recentChats.find((x) => x.id === id);
  if (old) Object.assign(old, { cwd: cwd || old.cwd, title: title || old.title });
  else recentChats = [{ id, cwd: cwd || null, title: title || null }, ...recentChats].slice(0, 8);
  saveRecent();
}
// Hot: its conversation is at hand (in this page, or kept by the server and still current), so
// it opens at once. Cold: opening it starts the agent to replay it, which takes a few seconds.
const isHot = (id) => histCache.has(id) || (cpLinks.cached || []).includes(id);
const hotMark = (hot) => (hot ? `<span class="hot" title="Cached: opens instantly">${icon('bolt', 10)}</span>` : '');
function chatTabs() {
  const live = new Map((cpLinks.live || []).map((x) => [x.id, x]));
  const known = new Map(Object.values(cpLinks.links || {}).flat().map((x) => [x.id, x]));
  const ids = [...new Set([...(cpLinks.live || []).map((x) => x.id), ...recentChats.map((x) => x.id)])];
  // Busy and waiting chats first, then the ones you used last; at most eight.
  return ids.map((id) => {
    const r = recentChats.find((x) => x.id === id), l = live.get(id) || known.get(id);
    const current = id === chat.session && (chat.turns || chat.stop);
    const status = current && chat.stop ? ($('#chat-log .perm-b button') ? 'needs-you' : 'working') : live.get(id)?.status || 'closed';
    const key = Object.entries(cpLinks.links || {}).find(([, list]) => list.some((x) => x.id === id))?.[0];
    return { id, hot: isHot(id), cwd: l?.cwd || r?.cwd, title: (current && chat.title) || (r?.title?.startsWith('/') && l?.title) || r?.title || l?.title || `${agentNow()} chat`, status, plan: live.get(id)?.plan, live: live.has(id), pr: prStateOf(key) };
  }).sort((a, b) => (b.live - a.live)).slice(0, 8);
}
function drawTabs() {
  const tabs = chatTabs(), onChat = !$('#chat').hidden;
  const isNew = !chat.turns && !chat.stop;
  const folder = (d) => (d || '').split('/').filter(Boolean).pop() || '';
  $('#side-cp').innerHTML = tabs.map((t, i) => `<a class="ni cp${onChat && t.id === chat.session && !isNew ? ' on' : ''}" href="#copilot"
      data-tab="${esc(t.id)}" data-cwd="${esc(t.cwd || '')}" title="${esc(t.title)}${STATUS_TEXT[t.status] ? ` · ${STATUS_TEXT[t.status]}` : ''}${i < 9 ? ` (Alt+${i + 1})` : ''}">
      <span class="live s-${esc(t.status)}"></span><span class="lab">${esc(t.title)}<small>${hotMark(t.hot)}${esc([STATUS_TEXT[t.status] || (t.live ? 'open' : ''), t.status === 'working' && planShort(t.plan), t.pr, folder(t.cwd)].filter(Boolean).join(' · '))}</small></span>
      ${t.status === 'working' || t.status === 'needs-you' ? '' : `<span class="x" data-nudge-tab="${esc(t.id)}" title="Nudge: send ${agentNow()} “Try again.”" aria-label="Nudge">${icon('refresh', 12)}</span>`}
      ${t.live ? '' : `<span class="x" data-forget="${esc(t.id)}" title="Remove from this list" aria-label="Remove">✕</span>`}</a>`).join('')
    + (onChat && isNew ? '<a class="ni cp on" href="#copilot"><span class="live"></span><span class="lab">New chat</span></a>' : '')
    + `<a class="ni cp-hist" href="#copilot" data-hist title="All your ${agentNow()} chats, closed ones too"><span class="ico">${icon('history', 14)}</span><span class="lab">History</span></a>`;
}
$('#side-cp').addEventListener('click', (e) => {
  const f = e.target.closest('[data-forget]');
  if (f) { e.preventDefault(); e.stopPropagation(); recentChats = recentChats.filter((x) => x.id !== f.dataset.forget); saveRecent(); if (f.dataset.forget === chat.session) newChat(); else drawTabs(); return; }
  if (e.target.closest('[data-hist]')) { e.preventDefault(); openHistory(); return; }
  const t = e.target.closest('[data-tab]');
  if (!t) return;
  e.preventDefault();
  if (e.target.closest('[data-nudge-tab]')) {
    e.stopPropagation();
    openChat(true, true);
    (async () => { if (t.dataset.tab !== chat.session || !chat.turns) await openSession(t.dataset.tab, t.dataset.cwd); if (!chat.stop) send('Try again.'); })();
    return;
  }
  openChat(true, true);
  // The chat on screen asking for your OK while it isn't working (a card that came after its turn): open it again to show the card.
  const asks = !chat.stop && t.querySelector('.live.s-needs-you');
  if (t.dataset.tab !== chat.session || !chat.turns || asks) openSession(t.dataset.tab, t.dataset.cwd);
});
$('#cp-hist-side').onclick = () => openHistory();
$('#cp-new-side').onclick = () => { newChat(); openChat(true, true); $('#chat-text').focus(); };
document.addEventListener('keydown', (e) => {
  if (!e.altKey || e.ctrlKey || e.metaKey) return;
  if (e.key === 'n' || e.key === 'N') { e.preventDefault(); newChat(); openChat(true, true); $('#chat-text').focus(); return; }
  const n = Number(e.key);
  if (n >= 1 && n <= 9) {
    const t = chatTabs()[n - 1];
    if (t) { e.preventDefault(); openChat(true, true); if (t.id !== chat.session || !chat.turns) openSession(t.id, t.cwd); }
  }
});
// While the panel is open, keep the dots fresh.
setInterval(() => { if (!$('#chat').hidden && !document.hidden) loadLinks(); }, 10_000);
// Back to this window: what the open chat did meanwhile shows now, not at the next tick.
document.addEventListener('visibilitychange', () => { if (!document.hidden && !$('#chat').hidden) loadLinks(); });

// The header under the title: what this chat is about, where it runs and where it's at.
function itemIndex() {
  const out = new Map(), g = state.github || {}, j = state.jira || {}, jm = state.jiraMentions || {};
  const pr = (p, status, tone) => itemKey(p.url || '') && !out.has(itemKey(p.url)) && out.set(itemKey(p.url), { title: p.title, url: p.url, status, tone });
  (g.reviewRequested || []).forEach((p) => pr(p, p.rerequested ? 'Re-review' : 'Review requested', 'amber'));
  (g.myPrs || []).forEach((p) => pr(p, p.status?.label, toneOf[p.status?.tone] || 'gray'));
  [...(g.mentions || []), ...(g.assigned || [])].forEach((p) => pr(p));
  (j.assigned || []).forEach((i) => out.set(`issue:${i.key}`, { title: i.summary, url: i.url, status: i.status, tone: statusTone(i.statusCategory) }));
  (jm.tickets || []).forEach((t) => !out.has(`issue:${t.key}`) && out.set(`issue:${t.key}`, { title: t.summary, url: t.url }));
  return out;
}
// Jira status of a ticket that isn't in your lists, fetched for the chat header and kept a
// couple of minutes, so a refresh (or reopening the chat) shows where it is now.
const ctxTickets = new Map();
// When each PR in a chat's header was last checked for merged or closed: again after two minutes.
const ctxPrs = new Map();
function ctxTicketStatus(key) {
  const hit = ctxTickets.get(key);
  if (hit && Date.now() - hit.at < 120_000) return hit.data;
  ctxTickets.set(key, { at: Date.now(), data: hit?.data || null });
  getJson(`/api/issue/${encodeURIComponent(key)}`).then((d) => {
    if (d?.error) return;
    ctxTickets.set(key, { at: Date.now(), data: { status: d.status, tone: statusTone(d.statusCategory) } });
    drawCtx();
  }).catch(() => {});
  return hit?.data || null;
}
function drawCtx() {
  drawTabs();
  if ($('#chat-ctx .rv-pick')) return; // don't redraw under an open review picker
  if (chat.session && chat.turns && chat.title) {
    const r = recentChats.find((x) => x.id === chat.session);
    if (!r) remember(chat.session, chat.cwd, chat.title); else if (r.title !== chat.title) { r.title = chat.title; saveRecent(); }
  }
  const el = $('#chat-ctx');
  const keys = new Set(chat.items);
  // Items linked to this session elsewhere: attached earlier, its branch, or its title.
  for (const [k, list] of Object.entries(cpLinks.links || {})) if (list.some((x) => x.id === chat.session)) keys.add(k);
  const live = [...(cpLinks.live || []), ...Object.values(cpLinks.links || {}).flat()].find((x) => x.id === chat.session);
  const title = chat.title || live?.title;
  const asking = !!$('#chat-log .perm-b button');
  const status = asking ? 'needs-you' : chat.stop ? 'working' : live?.status || (chat.turns ? 'waiting' : null);
  if (!chat.turns && !keys.size && !chat.cwd) { el.hidden = true; return; }
  const idx = itemIndex();
  const items = [...keys].map((k) => {
    const info = idx.get(k) || {};
    const label = k.replace(/^(pr|gh|issue):/, '');
    const url = info.url || (k.startsWith('pr:') ? `https://github.com/${label.replace('#', '/pull/')}` : k.startsWith('gh:') ? `https://github.com/${label.replace('#', '/issues/')}`
      : jiraBaseGuess() ? `${jiraBaseGuess()}/browse/${label}` : '');
    // Whether it's still open: a PR merged since the lists loaded can't take reviewers.
    if (k.startsWith('pr:') && !(Date.now() - (ctxPrs.get(label) || 0) < 120_000)) { ctxPrs.set(label, Date.now()); preview({ dataset: { pr: label } }).then((d) => { notePrState(label, d); if (prClosed.has(label)) drawCtx(); }); }
    const shut = prClosed.get(label);
    const st = info.status ? info : k.startsWith('issue:') ? ctxTicketStatus(label) || {} : {};
    const mine = !shut && k.startsWith('pr:') && (state.github?.myPrs || []).some((p) => `pr:${p.repo}#${p.number}` === k);
    return `<div class="ctx-item">${icon('clip', 13)} <a href="${esc(url || '#')}" data-open-key="${esc(k)}" title="Open here">${esc(label)}</a>${url ? `<a class="ext" href="${esc(url)}" target="_blank" rel="noopener" title="Open on ${k.startsWith('issue:') ? 'Jira' : 'GitHub'}" aria-label="Open on ${k.startsWith('issue:') ? 'Jira' : 'GitHub'}">↗</a>` : ''}
      ${shut ? `<span class="badge b-${shut === 'Merged' ? 'green' : 'gray'}">${shut}</span>` : st.status ? `<span class="badge b-${st.tone || 'gray'}">${esc(st.status)}</span>` : ''}<span>${esc(info.title || '')}</span>
      ${k.startsWith('pr:') && !shut ? reviewerChips(prByKey(k)) : ''}
      ${mine ? `<button class="chip" data-rv-open="${esc(label)}">${icon('users', 14)} Request review</button><div class="rv-slot"></div>` : ''}</div>`;
  }).join('');
  el.hidden = false;
  // The next step on this work: the PR's if there is one, else the ticket's.
  const mainKey = [...keys].find((k) => k.startsWith('pr:')) || [...keys].find((k) => k.startsWith('issue:')) || [...keys][0];
  const mainItem = mainKey && itemForKey(mainKey);
  // Not while this chat is at it, and not "continue the chat" when you're in it.
  const n = mainItem && !['working', 'needs-you'].includes(status) && nextStep(mainItem);
  const next = n && n.run !== 'copilot' ? nextHtml(mainItem, n) : '';
  // Each ticket and PR once: its row says what it is and where it stands, so the chat's
  // title is left out when it only repeats them.
  const labels = [...keys].map((k) => k.replace(/^(pr|gh|issue):/, '').replace(/^[\w.-]+\//, ''));
  const showTitle = !labels.some((l) => (title || '').includes(l));
  el.innerHTML = `${showTitle ? `<div class="ctx-line"><span class="ctx-title">${esc(title || (chat.turns ? `${agentNow()} session` : 'New chat'))}</span></div>` : ''}
    ${items}
    <div class="ctx-line ctx-work">${status ? `<span class="ctx-st s-${esc(status)}" title="This chat"><i></i>chat ${esc(STATUS_TEXT[status] || status)}</span>` : ''}</div>
    ${next ? `<div class="ctx-line ctx-next"><span class="lbl-next">Next</span>${next}</div>` : ''}
    ${chat.cwd ? `<div class="ctx-dir" title="${esc(chat.cwd)}">${icon('folder', 13)} ${esc(tilde(chat.cwd))}</div>` : ''}`;
}

// What this chat runs with: mode and whether it's in the sandbox, model, effort, tokens, folders.
let infoFor = null, infoAt = 0, infoData = null;
async function drawInfo(force) {
  const id = chat.turns ? chat.session : null;
  if (force || id !== infoFor || Date.now() - infoAt > 15_000) {
    infoFor = id; infoAt = Date.now();
    try { infoData = await getJson(`/api/chat/details${id ? `?id=${encodeURIComponent(id)}` : ''}`); } catch { infoData = null; }
    drawTrim();
  }
  const d = infoData || {}, i = chat.info || {};
  const fmtCredits = (n) => String(n >= 10 ? Math.round(n) : Math.round(n * 10) / 10);
  const k = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
  const perm = $('#cp-perm').value;
  const sandbox = d.sandboxed != null ? (d.sandboxed ? 'sandboxed' : 'not sandboxed') : perm === 'sandboxed' || d.sandbox ? 'sandboxed' : 'not sandboxed';
  const u = d.usage;
  const rows = [
    ['Mode', `${i.permissions?.[perm] || perm} · ${sandbox}`],
    chat.turns && ['Turns', String(chat.turns)],
    ['Model', $('#cp-model').value.trim() || `${agentNow()} default`],
    ['Effort', $('#cp-effort').selectedOptions[0]?.textContent || 'Balanced'],
    u && ['Tokens', `in ${k(u.input)}${u.input ? ` (${Math.floor(100 * u.cached / u.input)}% cached)` : ''} · out ${k(u.output)}${u.premium != null ? ` · ${u.premium} premium` : ''}`],
    // AI credits so far, split like the line a finished chat puts on its PR and ticket.
    d.credits && ['Credits', `${fmtCredits(d.credits.total)}${d.credits.cost ? ` · ${costText(d.credits.cost)}` : ''}${d.credits.parts.filter((p) => p.credits != null).length > 1 ? ` (${d.credits.parts.filter((p) => p.credits != null).map((p) => `${p.kind} ${fmtCredits(p.credits)}`).join(' · ')})` : ''}`],
    u?.context != null && ['Context', `${k(u.context)}${u.limit ? ` of ${k(u.limit)}` : ''}`],
    d.cwd && ['Folder', d.cwd],
    d.folders?.length && ['Can change', d.folders.join(', ')],
    d.read?.length && ['Can read', d.read.join(', ')],
    // Folders for this chat only: added here, on top of Settings → Agent.
    chat.turns && ['This chat', `${(d.chatFolders || []).map((f) => `<span class="cf">${esc(f)}<button type="button" class="x" data-folder-off="${esc(f)}" title="Take ${esc(f)} off this chat" aria-label="Remove">✕</button></span>`).join('')}<form class="cf-add" data-folder-form><input name="f" placeholder="~/dev/another-repo" spellcheck="false" aria-label="Folder to add to this chat"><button type="submit" class="linkish" title="This chat may read and change files there; review, vm and outside work there too. It applies from your next message.">Add folder</button></form>`],
    d.github && ['GitHub', d.github],
    d.hosts && ['Hosts', `<details><summary>${d.hosts.length} allowed</summary>${d.hosts.map(esc).join(', ')}</details>`],
  ].filter(Boolean);
  $('#cp-info').innerHTML = rows.map(([a, b]) => `<dt>${a}</dt><dd>${a === 'Hosts' || a === 'This chat' ? b : esc(b)}${a === 'Credits' && d.credits.line ? ` <button type="button" class="linkish" data-copy-text="${esc(d.credits.line)}" title="${esc(d.credits.line)}">Copy line</button>` : ''}</dd>`).join('');
  $('#cp-restart').disabled = !d.running;
  $('#cp-restart').hidden = $('#cp-close').hidden = !chat.turns;
}

// This chat's VM (`vm <command>`): what Copilot has running in it, what it can reach, and its log.
let vmData = null, vmFor = null;
// Keeping a chat lean. Every step sends Copilot the whole conversation again, so a long one gets
// slower and loses track; one picked up after hours idle is read in full (its cache has expired).
// So: Compact (Copilot's own /compact) once it's over 60% full and not working, and Start fresh
// for a big chat you come back to after a day. Never a clear: that throws away what it knows.
// After Compact or ✕ the banner stays away until the chat grows by `grow` of its limit past where
// it was then. A compact that worked shrinks it, and then it comes back on crossing the line again.
const TRIM = { compact: 0.6, cold: 0.3, coldMs: 24 * 3600e3, grow: 0.1 };
const TRIM_KEY = 'clearsky.copilot.trimQuiet';
let trimQuiet = {};
try { trimQuiet = JSON.parse(localStorage.getItem(TRIM_KEY) || '{}') || {}; } catch {}
function quietTrim(id, context) {
  if (context == null) delete trimQuiet[id]; else trimQuiet[id] = context;
  try { localStorage.setItem(TRIM_KEY, JSON.stringify(trimQuiet)); } catch {}
}
function drawTrim() {
  const el = $('#cp-trim'), d = infoData || {}, u = d.usage;
  const full = u?.context != null && u.limit ? u.context / u.limit : 0;
  const cold = d.lastAt && Date.now() - d.lastAt > TRIM.coldMs && full >= TRIM.cold;
  const id = chat.session, since = id != null ? trimQuiet[id] : undefined;
  if (since != null && u?.context != null && u.context < since * 0.9) quietTrim(id, null); // it shrank (compacted): back to the usual line
  const quiet = since != null && u?.limit && u.context < since + TRIM.grow * u.limit;
  const show = chat.turns && !chat.stop && !d.busy && !quiet && (full >= TRIM.compact || cold);
  el.hidden = !show;
  if (!show) return;
  const pct = `${Math.round(100 * full)}% full`;
  el.innerHTML = `<span>${cold ? `This chat is ${pct} and was last used ${esc(ago(new Date(d.lastAt).toISOString()))}: picking it up reads all of it again.`
    : `This chat's context is ${pct}: long chats get slower and lose track.`}</span>
    <button type="button" data-trim="compact" title="${agentNow()}'s /compact: it replaces the conversation with its own summary">Compact</button>
    ${cold ? '<button type="button" data-trim="fresh" title="A new chat in the same folder, with the same PRs and tickets and this chat\'s last answer, ready for you to edit and send. This one stays in History.">Start fresh</button>' : ''}
    <button type="button" data-trim="hide" class="x" title="Not now" aria-label="Not now">✕</button>`;
}
$('#cp-trim').addEventListener('click', (e) => {
  const b = e.target.closest('[data-trim]');
  if (!b) return;
  $('#cp-trim').hidden = true;
  const u = infoData?.usage;
  if (chat.session && u?.context != null && b.dataset.trim !== 'fresh') quietTrim(chat.session, u.context);
  if (b.dataset.trim === 'compact') send('/compact');
  if (b.dataset.trim === 'fresh') freshStart();
});
// A new chat that picks up where this one left off, from facts and its last answer (no extra
// request to the old chat). You read the handoff before sending it.
function freshStart() {
  const cwd = chat.cwd, title = chat.title, refs = (infoData?.refs || []).map(parseRefKey).filter(Boolean);
  const answers = [...document.querySelectorAll('#chat-log .msg.cp')].map((m) => (m.segs || []).filter((g) => g.type === 'text').map((g) => g.text).join('')).filter((t) => t.trim());
  const last = (answers.at(-1) || '').trim();
  newChat();
  chat.cwd = cwd;
  chat.refs = refs;
  drawRefs();
  $('#chat-text').value = `Pick up this work from an earlier chat${title ? ` ("${title}")` : ''}. Check the current state (git status, the branch, the PR) before doing anything.${last ? `\n\nThe earlier chat's last answer:\n${last.length > 3000 ? `${last.slice(0, 3000)}…` : last}` : ''}\n\nNext: `;
  $('#chat-text').focus();
}
const parseRefKey = (k) => {
  const i = k.match(/^issue:([A-Z][A-Z0-9_]+-\d+)$/);
  if (i) return { kind: 'issue', key: i[1] };
  const p = k.match(/^pr:([\w.-]+\/[\w.-]+)#(\d+)$/);
  return p ? { kind: 'pr', repo: p[1], number: Number(p[2]) } : null;
};

async function drawVm() {
  const el = $('#cp-vm');
  const id = chat.turns ? chat.session : null;
  if (id !== vmFor) { vmFor = id; vmData = null; }
  if (id && !$('#chat').hidden && !document.hidden) {
    try { const d = await getJson(`/api/vm?id=${encodeURIComponent(id)}`); if (vmFor === id) vmData = d.vm; } catch {}
  }
  const v = vmData;
  if (!v) { el.hidden = true; return; }
  el.hidden = false;
  const on = v.state === 'running', gb = (mb) => `${(mb / 1024).toFixed(1)} GB`;
  const up = v.startedAt ? Math.round((Date.now() - Date.parse(v.startedAt)) / 6e4) : null;
  const sys = v.system ? `${gb(v.system.memUsedMb)} of ${gb(v.system.memTotalMb)}` : gb(v.memMb);
  // Waiting in line for a VM (Settings → Agent → VMs at the same time): where, and of how many.
  const qd = v.queue?.position ? v.queue : null;
  const st = qd ? 'queued' : v.state;
  const head = `<div class="vm-h"><span class="vm-st s-${esc(st)}"><i></i>VM ${esc(qd ? 'waiting' : v.state === 'running' ? 'running' : v.state === 'starting' ? 'starting' : 'stopped')}</span>
    ${qd ? `<span class="vm-sub" title="${esc(`${qd.limit} VM${qd.limit === 1 ? '' : 's'} at a time (Settings → Agent). Starts on its own when it's this chat's turn.`)}">${qd.position === 1 ? 'next in line' : `${qd.position - 1} ahead`} · ${qd.running} running</span>` : ''}
    ${on && up != null ? `<span class="vm-sub">up ${up < 1 ? '<1' : up} min · ${v.commands} run${v.commands === 1 ? '' : 's'}</span>` : ''}
    ${qd ? '<button class="chip" id="vm-stop" type="button" title="Leave the line: the waiting vm command stops">Leave line</button>'
      : v.state !== 'off' ? '<button class="chip" id="vm-stop" type="button" title="Stop this chat\'s VM; the next vm command starts a fresh one">Stop</button>' : ''}</div>`;
  const shares = `<div class="vm-tier"><div class="vm-lbl">Shared in</div>${v.shares.map((s) => `<div class="vm-share">${icon('folder', 12)} ${esc(s)}</div>`).join('')}</div>`;
  const ctrs = v.containers.length
    ? v.containers.map((c) => `<div class="vm-ctr c-${esc(c.state)}" title="${esc(`${c.image}\n${c.status}${c.ports ? `\n${c.ports}` : ''}`)}"><i></i><b>${esc(c.name)}</b><span>${esc(c.image)}</span>
        ${c.state === 'running' && (c.cpu || c.mem) ? `<em>${esc([c.cpu, (c.mem || '').split(' / ')[0]].filter(Boolean).join(' · '))}</em>` : `<em>${esc(c.status || c.state)}</em>`}
        ${c.ports ? `<small>${esc(c.ports.replace(/0\.0\.0\.0:|\[::\]:/g, '').split(', ').filter((x, i, a) => a.indexOf(x) === i).join(', '))}</small>` : ''}</div>`).join('')
    : `<div class="vm-empty">${on ? 'No containers yet' : qd ? 'Starts when it\'s this chat\'s turn' : 'Starts on the next vm command'}</div>`;
  const box = `<div class="vm-box"><div class="vm-box-h">${icon('source', 13)} ${v.vcpus} vCPUs · ${sys}${v.diskBytes ? ` · disk ${gb(v.diskBytes / 1048576)}${v.diskGb ? ` of ${v.diskGb} GB` : ''}` : ''}</div>
    <div class="vm-lbl">Docker</div>${ctrs}${vmPortsHtml(id, v)}</div>`;
  // The hosts it can reach, grouped by what they're for.
  const GROUPS = [['Docker', /docker/], ['Maven', /maven|gradle|jfrog|sonatype/], ['GitHub', /github/], ['Ubuntu', /ubuntu/]];
  const groups = new Map();
  for (const h of v.network.hosts) { const g = (GROUPS.find(([, re]) => re.test(h)) || ['Other'])[0]; groups.set(g, [...(groups.get(g) || []), h]); }
  const net = `<div class="vm-tier"><div class="vm-lbl">Network · only via the sandbox's proxy</div>
    ${[...groups].map(([g, hs]) => `<div class="vm-net"><span>${esc(g)}</span><div>${hs.map((h) => `<code>${esc(h)}</code>`).join('')}</div></div>`).join('')}</div>`;
  const t = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const log = `<div class="vm-lbl">Events</div><ol class="vm-log">${v.events.map((e) => `<li class="k-${esc(e.kind)}"><time>${t(e.at)}</time><span>${esc(e.text)}</span></li>`).join('')}</ol>`;
  const old = el.querySelector('.vm-log'), atEnd = !old || old.scrollTop + old.clientHeight >= old.scrollHeight - 4;
  el.innerHTML = `<h4>VM</h4>${head}<div class="vm-map">${shares}<div class="vm-arrow"></div>${box}<div class="vm-arrow"></div>${net}</div>${log}`;
  const ol = el.querySelector('.vm-log');
  ol.scrollTop = atEnd ? ol.scrollHeight : old.scrollTop;
  const stop = $('#vm-stop');
  if (stop) stop.onclick = async () => { stop.disabled = true; await post('/api/vm/stop', { chat: id }).catch(() => {}); drawVm(); };
}
setInterval(() => { if (!$('#chat').hidden && !document.hidden && chat.turns) { drawVm(); if (jobsData?.jobs?.some((j) => j.state === 'running') || Date.now() - jobsAt > 15_000) drawJobs(); } }, 3000);

// ---- background jobs and the watchdog (lib/jobs.mjs, lib/watchdog.mjs)
// Messages Clearsky sent the chat on its own: a job's result, a nudge. Shown as Clearsky's, with
// a job's output folded away.
const AUTO_MARK = '[Clearsky] ';
const isAuto = (t) => String(t || '').trimStart().startsWith(AUTO_MARK);
function autoMsg(text) {
  const body = text.trimStart().slice(AUTO_MARK.length);
  const nl = body.indexOf('\n');
  const head = nl < 0 ? body : body.slice(0, nl), rest = nl < 0 ? '' : body.slice(nl + 1).replace(/^The last lines of its output:\n```\n?|\n?```(?=\nAll of it)/g, '');
  const kind = /^Background job/.test(head) ? (/ finished: exit 0/.test(head) ? 'ok' : 'bad') : 'nudge';
  // A job's command in a short line too; the whole of it heads the fold.
  const cmds = [];
  const said = head.split(/`([^`]+)`/).map((x, n) => { if (!(n % 2)) return esc(x); const short = stepLine(x); if (short !== x) cmds.push(x); return `<code>${esc(short)}</code>`; }).join('');
  const fold = [...cmds, rest.trim()].filter(Boolean).join('\n\n');
  return addMsg(`auto a-${kind}`, `<span class="auto-who">${icon(kind === 'nudge' ? 'refresh' : 'source', 12)} Clearsky</span>${said}${fold ? `<details><summary>Output</summary><pre>${esc(fold)}</pre></details>` : ''}`);
}
// A chat Clearsky woke (a job ended, a nudge) while you look at it: follow that turn here.
// A turn that started and ended between two looks: the chat is read again, so its answer shows.
// A turn shown here to its end counts as seen (sawTurn).
const sawTurn = (id, n) => { if (n != null && id === chat.session) chat.turnSeen = { id, n }; };
function followAutoTurn() {
  const me = chat.turns ? (cpLinks.live || []).find((x) => x.id === chat.session) : null;
  if (!me?.here) return;
  const seen = chat.turnSeen?.id === chat.session ? chat.turnSeen.n : null;
  chat.turnSeen = { id: chat.session, n: me.turnNo };
  if (chat.stop || chat.following || $('#chat').hidden) return;
  if (me.status !== 'working' && me.status !== 'needs-you') {
    if (seen != null && me.turnNo > seen) openSession(chat.session, chat.cwd);
    return;
  }
  chat.following = true;
  // The chat is on screen already: follow the new turn below it (it replays what it said so far),
  // rather than reading the whole chat again first. That read starts a second agent on a busy
  // session and can take half a minute, with nothing of the turn shown meanwhile.
  attachLive(chat.session).finally(() => { chat.following = false; });
}
let jobsData = null, jobsFor = null, jobsAt = 0;
async function drawJobs() {
  const el = $('#cp-jobs'), id = chat.turns ? chat.session : null;
  if (id !== jobsFor) { jobsFor = id; jobsData = null; }
  if (!id) { el.hidden = true; return; }
  try { const d = await getJson(`/api/chat/jobs?chat=${encodeURIComponent(id)}`); if (jobsFor === id) { jobsData = d; jobsAt = Date.now(); } } catch {}
  const d = jobsData;
  if (!d) { el.hidden = true; return; }
  const w = d.watchdog || {}, list = d.jobs || [];
  const dur = (ms) => { const s = Math.round(ms / 1000); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m`; };
  const WHERE = { sandbox: 'sandbox', vm: 'VM', outside: 'your machine' };
  const STATE = { running: 'running', done: 'passed', failed: 'failed', stopped: 'stopped', interrupted: 'cut short by a restart' };
  const rows = list.slice(0, 6).map((j) => `<li class="job j-${esc(j.state)}"><i></i><div><code title="${esc(`${j.command}\nin ${j.cwd}`)}">${esc(j.command)}</code>
      <small>${esc(STATE[j.state] || j.state)}${j.code != null && j.state === 'failed' ? ` (exit ${j.code})` : ''} · ${esc(WHERE[j.where] || j.where)} · ${dur(j.ms)}${j.state !== 'running' && !j.told ? ' · telling the chat' : ''}</small>
      <span class="job-acts"><button type="button" class="linkish" data-job-log="${esc(j.id)}">Output</button>${j.state === 'running' ? ` · <button type="button" class="linkish" data-job-stop="${esc(j.id)}" title="Stop it; the chat hears it was stopped">Stop</button>` : ''}</span>
      <pre class="job-log" data-log-for="${esc(j.id)}" hidden></pre></div></li>`).join('');
  // The watchdog for this chat: on or paused, how many nudges so far, and the next one.
  const wd = !w.on ? 'Off (Settings → Agent → Long tasks)'
    : w.paused ? 'Paused for this chat'
      : w.due ? `Nudging at ${clock(Date.parse(w.due))}: ${esc(w.reason || '')} (${w.nudges + 1} of ${w.max})`
        : w.gaveUp ? `Gave up after ${w.max} nudges: over to you`
          : `On · ${w.nudges ? `nudged ${w.nudges} of ${w.max} times since your last message` : `up to ${w.max} nudges if it stops early`}`;
  const open = [...el.querySelectorAll('.job-log:not([hidden])')].map((x) => x.dataset.logFor);
  el.hidden = false;
  el.innerHTML = `${list.length ? `<h4>Background jobs</h4><ul class="jobs-l">${rows}</ul>` : ''}
    <div class="wd"><span class="wd-st${w.on && !w.paused ? ' on' : ''}${w.due ? ' due' : ''}"><i></i>Watchdog</span> <span>${wd}</span>
    ${w.on ? `<button type="button" class="linkish" data-wd="${w.paused ? 'on' : 'pause'}">${w.paused ? 'Resume' : 'Pause'}</button>` : ''}</div>`;
  for (const jid of open) showJobLog(jid);
}
async function showJobLog(jid) {
  const pre = $('#cp-jobs').querySelector(`[data-log-for="${CSS.escape(jid)}"]`);
  if (!pre) return;
  try { pre.textContent = (await getJson(`/api/chat/job-log?chat=${encodeURIComponent(chat.session)}&id=${encodeURIComponent(jid)}`)).log || '(no output yet)'; } catch (e) { pre.textContent = e.message; }
  pre.hidden = false;
  pre.scrollTop = pre.scrollHeight;
}
$('#cp-jobs').addEventListener('click', async (e) => {
  const log = e.target.closest('[data-job-log]'), stop = e.target.closest('[data-job-stop]'), wd = e.target.closest('[data-wd]');
  if (log) { const pre = $('#cp-jobs').querySelector(`[data-log-for="${CSS.escape(log.dataset.jobLog)}"]`); if (pre && !pre.hidden) pre.hidden = true; else showJobLog(log.dataset.jobLog); }
  if (stop) { stop.disabled = true; await post('/api/chat/jobs/stop', { chat: chat.session, id: stop.dataset.jobStop }).catch(() => {}); drawJobs(); }
  if (wd) { await post('/api/chat/watchdog', { chat: chat.session, paused: wd.dataset.wd === 'pause' }).catch(() => {}); drawJobs(); }
});

// What this chat changed on GitHub and Jira (all chats: Copilot's changes in the menu).
async function drawChanges() {
  const el = $('#cp-changes'), id = chat.turns ? chat.session : null;
  let list = [];
  if (id) try { list = (await getJson(`/api/agent-log?chat=${encodeURIComponent(id)}&limit=8`)).writes; } catch {}
  if (id !== (chat.turns ? chat.session : null)) return;
  el.hidden = !list.length;
  el.innerHTML = list.length ? `<h4>Changed as you</h4>${changeRows(list, { chats: false })}<a href="#changes" class="more">All changes, from every chat</a>` : '';
}

// Files for the next message: dropped on the chat, pasted into the box or picked with the
// paperclip, uploaded at once. Images get a thumbnail here and go to the agent as images too.
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
async function attachFiles(list) {
  for (const file of [...list].slice(0, Math.max(0, 10 - chat.files.filter((x) => !x.pointed).length))) {
    const f = { name: file.name, size: file.size, path: null, thumb: IMAGE_TYPES.includes(file.type) ? URL.createObjectURL(file) : null };
    if (file.size > 25 * 1024 * 1024) { $('#chat-sub').textContent = `${file.name} is over 25 MB`; continue; }
    let uploaded;
    f.ready = new Promise((r) => { uploaded = r; });
    chat.files.push(f); drawRefs();
    try {
      const r = await fetchWithToken(`/api/chat/attach?name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' } });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || r.statusText);
      f.path = d.path;
    } catch (e) { chat.files = chat.files.filter((x) => x !== f); $('#chat-sub').textContent = `Couldn't attach ${file.name}: ${e.message}`; }
    uploaded();
    drawRefs();
  }
}
$('#cp-attach').onclick = () => $('#cp-file').click();
$('#cp-file').onchange = (e) => { attachFiles(e.target.files); e.target.value = ''; };
$('#cp-refs').addEventListener('click', (e) => { const b = e.target.closest('[data-unfile]'); if (b) { const [f] = chat.files.splice(Number(b.dataset.unfile), 1); if (f?.thumb) URL.revokeObjectURL(f.thumb); drawRefs(); } });
// Ctrl+V of a screenshot (or an image copied from a page or file manager): attached like a drop.
// A pasted screenshot has no name of its own, so it gets one from the time.
$('#chat-text').addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (!files.length) return;
  e.preventDefault();
  const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '');
  attachFiles(files.map((file, i) => (file.name && file.name !== 'image.png') ? file
    : new File([file], `pasted-${stamp}${files.length > 1 ? `-${i + 1}` : ''}.${(file.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}`, { type: file.type })));
});
for (const ev of ['dragover', 'drop']) {
  $('#chat').addEventListener(ev, (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    if (ev === 'drop') attachFiles(e.dataTransfer.files);
  });
}

// What this chat made and changed: its files (yours attached, its own, what it wrote) with a
// preview, and the PRs, branches, tickets and CI runs it touched, with the usual hover cards.
const fsize = (n) => (n == null ? '' : n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} kB` : `${(n / 1048576).toFixed(1)} MB`);
const FILE_KIND = { attached: 'you attached', pointed: 'you pointed at', research: 'research', file: 'its files', wrote: 'written' };
async function drawOutputs() {
  const el = $('#cp-out'), id = chat.turns ? chat.session : null;
  // Another chat's outputs never stay up while this one's load.
  if (el.dataset.chat !== (id || '')) { el.dataset.chat = id || ''; el.hidden = true; el.innerHTML = ''; }
  let d = null;
  if (id) try { d = await getJson(`/api/chat/outputs?chat=${encodeURIComponent(id)}`); } catch {}
  if (id !== (chat.turns ? chat.session : null)) return;
  const files = d?.files || [], links = d?.links || [];
  el.hidden = !files.length && !links.length;
  if (el.hidden) { el.innerHTML = ''; return; }
  const ref = (l) => (l.pr ? ` data-pr="${esc(l.pr)}"` : l.issue ? ` data-issue="${esc(l.issue)}"` : '');
  el.innerHTML = `${links.length ? `<ul class="outs">${links.map((l) => `<li><span class="mi">${icon({ pr: 'pr', branch: 'pr', ci: 'tool', ticket: 'ticket', project: 'ticket', env: 'source', repo: 'pr' }[l.kind] || 'tool', 13)}</span><div>${l.url ? `<a href="${esc(l.url)}" target="_blank" rel="noopener"${ref(l)}>${esc(l.label)}</a>` : `<b>${esc(l.label)}</b>`}${l.acts?.length ? `<small>${esc(l.acts.join(' · '))}</small>` : ''}</div></li>`).join('')}</ul>` : ''}
    ${files.length ? `<ul class="outs files">${files.slice(0, 30).map((f) => `<li class="${f.exists ? '' : 'gone'}"><span class="mi">${icon('clip', 13)}</span><div>${f.exists ? `<button type="button" class="linkish" data-fview="${esc(f.path)}" title="${esc(f.shown)}">${esc(f.name)}</button>` : `<s title="${esc(f.shown)}">${esc(f.name)}</s>`}<small>${esc([FILE_KIND[f.kind] || f.kind, fsize(f.size), f.at && ago(f.at), !f.exists && 'gone'].filter(Boolean).join(' · '))}</small></div></li>`).join('')}</ul>` : ''}`;
}
// A file in a box over the page: code highlighted with line numbers, what the chat changed in
// it as a diff (against where its branch left the default branch), images shown, and the rest
// opened in a new tab. VS Code opens the file itself.
const HL_KW = new Set(('abstract as assert async await break case catch class const continue def default defer delete do elif else enum export extends ' +
  'final finally fn for from func function go if impl implements import in instanceof interface is let match module mut namespace new nil none not null ' +
  'of or override package pass private protected pub public raise readonly record return sealed select self static struct super switch synchronized ' +
  'this throw throws trait true false try type typeof use val var void when where while with yield None True False').split(' '));
function hlLang(name) {
  const ext = (name.match(/\.(\w+)$/)?.[1] || name).toLowerCase();
  if (/^(sh|bash|zsh|py|rb|ya?ml|toml|properties|conf|cfg|env|ini|dockerfile|makefile|tf|hcl|gitignore)$/.test(ext)) return { line: '#' };
  if (/^(sql)$/.test(ext)) return { line: '--', block: true };
  if (/^(html?|xml|vue|svelte|md|markdown|csv|tsv|txt|log)$/.test(ext)) return null;
  return { line: '//', block: true };
}
// Comments, strings, numbers and keywords: enough to read code, small enough to live here.
function highlight(text, name) {
  const lang = hlLang(name);
  if (!lang) return esc(text);
  const lc = lang.line.replace(/[/#-]/g, (c) => `\\${c}`);
  const re = new RegExp(`(${lang.block ? '\\/\\*[\\s\\S]*?\\*\\/|' : ''}${lc}[^\\n]*)|("(?:[^"\\\\\\n]|\\\\.)*"|'(?:[^'\\\\\\n]|\\\\.)*'|\`(?:[^\`\\\\]|\\\\.)*\`)|\\b(\\d[\\d_.xXa-fA-FlLuU]*)\\b|(@?[A-Za-z_$][\\w$]*)`, 'g');
  let out = '', last = 0, m;
  while ((m = re.exec(text))) {
    out += esc(text.slice(last, m.index));
    const [w, com, str, num, id] = m;
    out += com ? `<span class="hl-c">${esc(com)}</span>` : str ? `<span class="hl-s">${esc(str)}</span>` : num ? `<span class="hl-n">${esc(num)}</span>`
      : id && id[0] === '@' ? `<span class="hl-a">${esc(id)}</span>` : id && HL_KW.has(id) ? `<span class="hl-k">${esc(id)}</span>`
      : id && /^[A-Z][a-z]/.test(id) ? `<span class="hl-t">${esc(id)}</span>` : esc(w);
    last = re.lastIndex;
  }
  return out + esc(text.slice(last));
}
// Highlighted HTML split into lines, keeping spans that run over a line end (a block comment) open.
function hlLines(html) {
  const out = [];
  let open = [];
  for (const line of html.split('\n')) {
    let l = open.join('') + line;
    for (const t of line.match(/<\/?span[^>]*>/g) || []) { if (t.startsWith('</')) open.pop(); else open.push(t); }
    out.push(l + '</span>'.repeat(open.length));
  }
  return out;
}
const codeView = (text, name) => `<div class="code">${hlLines(highlight(text, name)).map((l, i) => `<div class="ln"><i>${i + 1}</i><span>${l || ' '}</span></div>`).join('')}</div>`;
function diffView(diff, name) {
  const rows = [];
  let a = 0, b = 0;
  for (const line of diff.split('\n')) {
    const h = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (h) { a = Number(h[1]); b = Number(h[2]); rows.push(`<div class="ln hunk"><i></i><i></i><span>${esc(h[3].trim() || '⋯')}</span></div>`); continue; }
    if (!rows.length || /^\\ No newline/.test(line)) continue; // the header lines, and git's note
    const k = line[0], body = line.slice(1);
    const hl = hlLines(highlight(body, name))[0] || ' ';
    if (k === '+') rows.push(`<div class="ln add"><i></i><i>${b++}</i><span>${hl}</span></div>`);
    else if (k === '-') rows.push(`<div class="ln del"><i>${a++}</i><i></i><span>${hl}</span></div>`);
    else rows.push(`<div class="ln"><i>${a++}</i><i>${b++}</i><span>${hl}</span></div>`);
  }
  return `<div class="code diff">${rows.join('')}</div>`;
}
// vscode://file/… opens the file in VS Code wherever it's installed (Windows paths too).
const vscodeUrl = (p) => `vscode://file${p.startsWith('/') ? '' : '/'}${encodeURI(p.replace(/\\/g, '/'))}`;
let fvState = null;
function drawFview(tab) {
  const s = fvState, body = $('#fv-body');
  if (!s) return;
  s.tab = tab;
  document.querySelectorAll('[data-fv-tab]').forEach((b) => b.classList.toggle('on', b.dataset.fvTab === tab));
  body.classList.toggle('doc', tab === 'doc');
  if (tab === 'diff') body.innerHTML = diffView(s.diff, s.name);
  else if (tab === 'doc') body.innerHTML = `<article class="md-doc">${mdDocument(s.text.slice(0, 1_000_000), s.path.replace(/\/[^/]*$/, ''))}</article>`;
  else body.innerHTML = s.text.length > 300_000 ? `${codeView(s.text.slice(0, 300_000), s.name)}<p class="muted">… cut here; open it in VS Code for the rest.</p>` : codeView(s.text, s.name);
}
document.addEventListener('click', (e) => { const t = e.target.closest('[data-fv-tab]'); if (t) drawFview(t.dataset.fvTab); });
// Files open in a viewer over the page: code highlighted, Markdown as a document (Preview),
// with its source and what the chat changed a tab away. A Markdown link to another file opens
// that one in its place; Back returns.
let fvTrail = [];
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-fview]');
  if (!b) return;
  e.preventDefault();
  if (fvState && b.closest('#fv-body')) fvTrail.push({ path: fvState.path, tab: fvState.tab, top: $('#fv-body').scrollTop });
  else if (!b.closest('#fview')) fvTrail = [];
  // A relative path in a chat answer is the chat's folder's (a document's are resolved when drawn).
  const pth = b.dataset.fview;
  openFview(/^[~/]/.test(pth) || !chat.cwd ? pth : docPath(chat.cwd, pth), { at: b.dataset.fvAt });
});
async function openFview(pth, { tab = null, at = null, top = 0 } = {}) {
  const src = fileSrc(pth);
  const name = pth.split('/').pop();
  if (/\.pdf$/i.test(name)) { window.open(src, '_blank', 'noopener'); return; }
  fvState = null;
  $('#fv-name').textContent = name; $('#fv-name').title = pth; $('#fv-open').href = src; $('#fv-code').href = vscodeUrl(pth);
  $('#fv-tabs').hidden = true; $('#fview').hidden = false; $('#fv-back').hidden = !fvTrail.length;
  const body = $('#fv-body');
  body.classList.remove('doc');
  if (/\.(png|jpe?g|gif|webp|svg)$/i.test(name)) { body.innerHTML = `<img alt="${esc(name)}" src="${esc(src)}">`; return; }
  body.innerHTML = '<span class="typing">Loading</span>';
  try {
    const [r, d] = await Promise.all([fetch(src), getJson(`${src}&diff=1`).catch(() => ({ diff: '' }))]);
    if (!r.ok) throw new Error(r.status === 404 ? `${pth} isn't a file this chat can show.` : (await r.json().catch(() => ({}))).error || r.statusText);
    if (!/^text\/plain/.test(r.headers.get('content-type') || '')) { body.innerHTML = `<p>No preview for this kind of file. <a href="${esc(vscodeUrl(pth))}">Open it in VS Code</a> or <a href="${esc(src)}">download it</a>.</p>`; return; }
    const real = decodeURIComponent(r.headers.get('X-File-Path') || '') || pth;
    fvState = { name, path: real, text: await r.text(), diff: d.diff || '' };
    $('#fv-name').title = real; $('#fv-code').href = vscodeUrl(real);
    const doc = MD_FILE.test(name);
    document.querySelector('[data-fv-tab="doc"]').hidden = !doc;
    $('#fv-tabs').hidden = !doc && !fvState.diff;
    document.querySelector('[data-fv-tab="diff"]').hidden = !fvState.diff;
    drawFview(tab || (doc ? 'doc' : fvState.diff ? 'diff' : 'file'));
    if (at) $(`#md-${CSS.escape(at)}`)?.scrollIntoView(); else body.scrollTop = top;
  } catch (err) { body.innerHTML = `<div class="err">${esc(err.message)}</div>`; }
}
// A link to a heading in the document scrolls to it.
document.addEventListener('click', (e) => {
  const a = e.target.closest('[data-md-anchor]');
  if (!a) return;
  e.preventDefault();
  $(`#md-${CSS.escape(a.dataset.mdAnchor)}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
});
$('#fv-back').onclick = () => { const p = fvTrail.pop(); if (p) openFview(p.path, p); };
const closeFview = () => { $('#fview').hidden = true; $('#fv-body').innerHTML = ''; fvState = null; fvTrail = []; };
$('#fv-close').onclick = closeFview;
$('#fview').addEventListener('click', (e) => { if (e.target.id === 'fview') closeFview(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#fview').hidden) closeFview(); });

// This chat's map: the repos and tickets it works on and what it did to each.
async function drawMap() {
  const el = $('#cp-map'), id = chat.turns ? chat.session : null;
  let d = null;
  if (id) try { d = await getJson(`/api/chat/map?chat=${encodeURIComponent(id)}`); } catch {}
  if (id !== (chat.turns ? chat.session : null)) return;
  const ch = d?.chats?.find((x) => x.id === id);
  el.hidden = !ch?.nodes.length;
  el.innerHTML = ch?.nodes.length ? `<h4>Map</h4>${mapChat(ch, d.jira, { head: false })}<a href="#map" class="more">All chats' maps</a>` : '';
}

function chatSub() {
  drawCtx();
  drawInfo();
  drawVm();
  drawChanges();
  drawMap();
  drawOutputs();
  drawStage();
  if (!$('#chat-title input')) $('#chat-title').textContent = chat.title || (chat.turns ? `${agentNow()} session` : 'New chat');
  const i = chat.info;
  // The header keeps to the title; mode and turns are in the composer and under This chat.
  const sub = $('#chat-sub');
  if (i && !i.available) sub.textContent = 'Copilot CLI not found';
  else if (chat.stale?.shown) sub.innerHTML = staleNote(chat.stale);
  else if (chat.nextKind === 'task' && !chat.turns) sub.textContent = 'New task: it goes into the review loop and onto the Tasks board.';
  else sub.textContent = '';
  const hint = i?.permissionHints?.[$('#cp-perm').value];
  $('#cp-perm').title = hint ? `What ${agentNow()} may do without asking: ${hint}` : `What ${agentNow()} may do without asking`;
}

const jiraBaseGuess = () => standupData?.jiraBase || (state.jira?.assigned?.[0]?.url || '').replace(/\/browse\/.*$/, '') || '';

// Just enough Markdown for chat answers: code blocks, inline code, bold, and links for
// URLs, Jira keys and PRs (which get hover cards). A ```choices block is a question with
// buttons (Copilot is asked to use one when you should pick: see CHOICES_HINT on the server).
// The Markdown viewer reads whole documents with the same code (mdDocument): then headings keep
// their level, code blocks are highlighted by their language, chat cards are plain code, and
// relative links and pictures are the document's folder's. Set only while one is drawn.
let mdDoc = null;
function md(text) {
  const block = (lang, body) => (mdDoc ? docCode(lang, body) : lang === 'choices' ? choicesCard(body) : lang === 'remember' ? rememberCard(body) : lang === 'new-task' ? newTaskCard(body) : `<div class="cblock"><button type="button" class="b-copy" data-copy-block title="Copy" aria-label="Copy">${icon('copy', 13)}</button><pre><code>${esc(body.replace(/\n$/, ''))}</code></pre></div>`);
  let out = '', afterBlock = false;
  for (const seg of mdFences(String(text ?? '').replace(/\r\n?/g, '\n'))) {
    if (seg.text != null) { out += mdText(seg.text, afterBlock); afterBlock = false; continue; }
    afterBlock = true;
    // One still open (the agent is mid-answer) shows as code so far; a card waits until it's whole.
    if (seg.open && (!seg.body.trim() || (!mdDoc && ['choices', 'remember', 'new-task'].includes(seg.lang)))) continue;
    out += block(seg.lang, seg.body);
  }
  return out;
}
// Fenced code blocks, the way GitHub reads them: a line of three or more ` or ~ (indented too, as
// answers do inside lists) with an optional language, up to a line of at least as many of the same
// character. A backtick fence's language can't hold a backtick, so ```inline``` stays inline code.
// The body loses the opening line's indent. Returns text and code segments in order.
function mdFences(text) {
  const lines = text.split('\n'), segs = [];
  let plain = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([ \t]*)(`{3,}|~{3,})(.*)$/);
    if (!m || (m[2][0] === '`' && m[3].includes('`'))) { plain.push(lines[i]); continue; }
    const [, indent, fence, info] = m;
    const close = new RegExp(`^[ \\t]*${fence[0] === '`' ? '`' : '~'}{${fence.length},}[ \\t]*$`);
    const body = [];
    let j = i + 1;
    for (; j < lines.length && !close.test(lines[j]); j++) body.push(lines[j]);
    if (j >= lines.length && body.at(-1) === '') body.pop(); // the newline an open answer ends on
    if (plain.length) segs.push({ text: plain.join('\n') });
    plain = [];
    // "{.python}", "js title=x", "python3 copy" all name the language by their first word.
    const lang = (info.trim().match(/^[{.]*([\w+#-]*)/) || [])[1] || '';
    const strip = new RegExp(`^[ \\t]{0,${indent.replace(/\t/g, '    ').length}}`);
    segs.push({ lang, body: body.map((l) => l.replace(strip, '')).join('\n') + (body.length ? '\n' : ''), open: j >= lines.length });
    i = j;
  }
  if (plain.length) segs.push({ text: plain.join('\n') });
  return segs;
}
const docCode = (lang, body) => `<div class="cblock"><button type="button" class="b-copy" data-copy-block title="Copy" aria-label="Copy">${icon('copy', 13)}</button><pre><code>${lang && !/^(te?xt|plain|console|output)$/i.test(lang) ? highlight(body.replace(/\n$/, ''), `x.${lang}`) : esc(body.replace(/\n$/, ''))}</code></pre></div>`;
// A whole Markdown document, for the viewer: dir is its folder, for its relative links.
function mdDocument(text, dir) {
  mdDoc = { dir, ids: new Map() };
  try { return md(text.replace(/\r\n?/g, '\n').replace(/^---\n[\s\S]*?\n---\n/, '').replace(/<!--[\s\S]*?-->/g, '')); } finally { mdDoc = null; }
}
// A path a document links to, from its folder: "../docs/a.md" from /x/y is /x/docs/a.md.
function docPath(dir, rel) {
  try { rel = decodeURI(rel); } catch { /* as written */ }
  if (/^[~/]/.test(rel) || !dir) return rel;
  const parts = dir.split('/');
  for (const seg of rel.split('/')) { if (seg === '..') { if (parts.length > 1) parts.pop(); } else if (seg && seg !== '.') parts.push(seg); }
  return parts.join('/') || '/';
}
const MD_FILE = /\.(md|markdown)$/i;
const fileSrc = (pth) => `/api/chat/file?chat=${encodeURIComponent(chat.session)}&path=${encodeURIComponent(pth)}`;
// A heading's anchor, the way GitHub makes them: "## Fix it, now" is #fix-it-now.
const slug = (t) => t.toLowerCase().replace(/<[^>]+>/g, '').replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s/g, '-');
// [label](target) that isn't a web address: a heading in this document, another Markdown file
// (opens in the viewer), or anything else, which is shown as its label.
function mdLink(label, target) {
  const [pth, frag] = target.split('#');
  if (!pth && frag) return mdDoc ? `<a href="#" data-md-anchor="${esc(slug(frag))}">${label}</a>` : label;
  if (MD_FILE.test(pth)) {
    const full = mdDoc ? docPath(mdDoc.dir, pth) : pth;
    return `<a href="#" data-fview="${esc(full)}"${frag ? ` data-fv-at="${esc(slug(frag))}"` : ''} title="${esc(full)}">${label}</a>`;
  }
  return label;
}
function mdText(part, afterBlock) {
  // "> " lines (a draft comment, a quote from a thread) as one quote, with a Copy button that
  // copies the quote's own Markdown: code, backticks and all, ready to paste where it's posted.
  // A quote's body is Markdown of its own, so a ``` block inside it shows as code.
  const quotes = [];
  let t = (afterBlock ? part.replace(/^\n/, '') : part).replace(/\n?((?:^> ?.*(?:\n|$))+)\n?/gm, (m, q) => {
    const raw = q.replace(/\n$/, '').split('\n').map((l) => l.replace(/^> ?/, '')).join('\n').trim();
    quotes.push(`<blockquote class="quote"><button type="button" class="q-copy b-copy" data-copy-quote title="Copy" aria-label="Copy">${icon('copy', 13)}</button><div class="q-body" data-raw="${esc(raw)}">${md(raw)}</div></blockquote>`);
    return `\n\u0000${quotes.length - 1}\u0000\n`;
  });
  let h = mdBlocks(t);
  h = h.replace(/\u0000(\d+)\u0000/g, (m, i) => quotes[i]);
  return h ? `<div class="txt md rich">${h}</div>` : '';
}
// Inline Markdown: `code`, **bold**, *italic*, ~~strike~~, [text](url), bare URLs, and PR and
// Jira references (hover cards). Code and links are held aside first so nothing inside them is
// formatted; everything else is escaped by linkify.
function mdInline(text) {
  const keep = [];
  const hold = (html) => `\u0001${keep.push(html) - 1}\u0001`;
  // `docs/plan.md` opens in the Markdown viewer.
  // A run of backticks closes on the same run, so ``a `b` c`` and ```x``` are code too; one space
  // just inside both ends is padding.
  let t = text.replace(/(`+)(?!`)(.+?)(?<!`)\1(?!`)/g, (m, ticks, raw) => { const c = /^ .*[^ ].* $/.test(raw) ? raw.slice(1, -1) : raw; return hold(/^[\w~./-]+\.(md|markdown)$/i.test(c) ? mdLink(`<code>${esc(c)}</code>`, c) : `<code>${esc(c)}</code>`); });
  // Pictures: a document's own (its folder's) are shown; ones on the web, which the page may not
  // load, are a link.
  t = t.replace(/!\[([^\]\n]*)\]\(<?([^\s)>]+)>?(?:\s+"[^"]*")?\)/g, (m, alt, src) => hold(/^https?:\/\//.test(src) ? `<a href="${esc(src)}" target="_blank" rel="noopener">${esc(alt || src)}</a>`
    : mdDoc && !/^[a-z]+:/i.test(src) ? `<img class="md-img" alt="${esc(alt)}" src="${esc(fileSrc(docPath(mdDoc.dir, src)))}">` : esc(alt)));
  t = t.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (m, label, url) => hold(`<a href="${esc(url)}" target="_blank" rel="noopener"${refData(url)}>${linkify(label, jiraBaseGuess())}</a>`));
  t = t.replace(/\[([^\]\n]+)\]\(<?([^\s)>:]+)>?\)/g, (m, label, target) => hold(mdLink(linkify(label, jiraBaseGuess()), target)));
  t = t.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (m, pre, url) => pre + hold(`<a href="${esc(url)}" target="_blank" rel="noopener"${refData(url)}>${esc(url)}</a>`));
  // Emphasis as markers before escaping, so the tags linkify writes are never touched.
  t = t.replace(/\*\*([^*\n]+)\*\*/g, '\u0002b$1\u0003b').replace(/__([^_\n]+)__/g, '\u0002b$1\u0003b')
    .replace(/(^|[^\w*])\*(?!\s)([^*\n]+?)\*(?!\w)/g, '$1\u0002i$2\u0003i').replace(/(^|[^\w])_(?!\s)([^_\n]+?)_(?!\w)/g, '$1\u0002i$2\u0003i')
    .replace(/~~([^~\n]+)~~/g, '\u0002s$1\u0003s');
  const h = linkify(t, jiraBaseGuess()).replace(/\u0002([bis])/g, '<$1>').replace(/\u0003([bis])/g, '</$1>');
  return h.replace(/\u0001(\d+)\u0001/g, (m, i) => keep[i]);
}
// Block Markdown: headings, lists (nested by indent), tables, rules and paragraphs. A line that
// is only a held quote (\u0000n\u0000) passes through.
function mdBlocks(text) {
  const lines = text.split('\n');
  const out = [];
  let para = [];
  const flush = () => { if (para.length) { out.push(`<p>${para.map(mdInline).join('<br>')}</p>`); para = []; } };
  const cells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\u0000\d+\u0000$/.test(line.trim())) { flush(); out.push(line.trim()); continue; }
    if (!line.trim()) { flush(); continue; }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      flush();
      const title = h[2].replace(/\s+#+\s*$/, '');
      if (!mdDoc) { const l = Math.min(6, h[1].length + 2); out.push(`<h${l}>${mdInline(title)}</h${l}>`); continue; }
      // Anchors as GitHub makes them, a second "Notes" being notes-1.
      const base = slug(title), n = mdDoc.ids.get(base) || 0;
      mdDoc.ids.set(base, n + 1);
      out.push(`<h${h[1].length} id="md-${esc(n ? `${base}-${n}` : base)}">${mdInline(title)}</h${h[1].length}>`);
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); out.push('<hr>'); continue; }
    // A table: a | row, then a |---| line.
    if (line.includes('|') && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(lines[i + 1] || '')) {
      flush();
      const head = cells(line);
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]));
      i--;
      out.push(`<div class="tbl cblock"><button type="button" class="b-copy" data-copy-block title="Copy" aria-label="Copy">${icon('copy', 13)}</button><table><tr>${head.map((c) => `<th>${mdInline(c)}</th>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${mdInline(c)}</td>`).join('')}</tr>`).join('')}</table></div>`);
      continue;
    }
    // A list: items at an indent; deeper ones nest, and wrapped lines join their item.
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
      flush();
      const stack = []; // { indent, tag }
      let html = '';
      for (; i < lines.length; i++) {
        const m = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
        if (!m) {
          if (lines[i].trim() && /^\s+\S/.test(lines[i]) && stack.length) { html += ` ${mdInline(lines[i].trim())}`; continue; }
          break;
        }
        const indent = m[1].replace(/\t/g, '  ').length, tag = /\d/.test(m[2]) ? 'ol' : 'ul';
        while (stack.length && indent < stack.at(-1).indent) html += `</li></${stack.pop().tag}>`;
        const top = stack.at(-1);
        if (!top || indent > top.indent) { html += `<${tag}${tag === 'ol' && parseInt(m[2], 10) > 1 ? ` start="${parseInt(m[2], 10)}"` : ''}><li>`; stack.push({ indent, tag }); }
        else if (top.tag !== tag) { html += `</li></${stack.pop().tag}><${tag}><li>`; stack.push({ indent, tag }); }
        else html += '</li><li>';
        html += mdInline(m[3].replace(/^\[([ xX])\]\s+/, (x, c) => (c === ' ' ? '☐ ' : '☑ ')));
      }
      while (stack.length) html += `</li></${stack.pop().tag}>`;
      i--;
      out.push(html);
      continue;
    }
    para.push(line);
  }
  flush();
  return out.join('');
}
// "Question\n- Option | what happens\n- Option (recommended) | …"
function choicesCard(body) {
  const lines = body.split('\n').map((l) => l.trim()).filter(Boolean);
  const q = lines.filter((l) => !/^[-*]\s/.test(l)).join(' ');
  const opts = lines.filter((l) => /^[-*]\s/.test(l)).map((l) => {
    const [label, ...why] = l.replace(/^[-*]\s+/, '').split(/\s+\|\s+/);
    const rec = /\(recommended\)/i.test(label);
    return { label: label.replace(/\s*\(recommended\)/i, '').trim(), why: why.join(' | '), rec };
  });
  return `<div class="choices">${q ? `<div class="choices-q">${esc(q)}</div>` : ''}${opts.map((o) => `<button class="choice${o.rec ? ' rec' : ''}" data-choice="${esc(o.label)}">
    <b>${esc(o.label)}${o.rec ? ' <i>recommended</i>' : ''}</b>${o.why ? `<span>${esc(o.why)}</span>` : ''}</button>`).join('')}</div>`;
}

// Copilot's long-term memory (lib/memory.mjs). A ```remember block is a note it suggests:
// "repo: owner/name" (optional), then one note per line. Saved only when you press Save.
let memoryText = '';
const loadMemory = () => getJson('/api/chat/memory').then((m) => { memoryText = m.text || ''; }).catch(() => {});
loadMemory();
const MEM_SKIP_KEY = 'clearsky.copilot.memorySkipped';
const memSkipped = () => { try { return JSON.parse(localStorage.getItem(MEM_SKIP_KEY) || '[]'); } catch { return []; } };
const noteText = (l) => l.replace(/\s+/g, ' ').trim().replace(/^[-*]\s+/, '');
function parseRemember(body) {
  let repo = null;
  const lines = [];
  for (const raw of body.split('\n')) {
    const m = raw.match(/^\s*repo:\s*(\S+)\s*$/i);
    if (m && !lines.length && !repo) { repo = /^[\w.-]+\/[\w.-]+$/.test(m[1]) ? m[1] : null; continue; }
    const l = noteText(raw);
    if (l) lines.push(l);
  }
  return { repo, lines: lines.slice(0, 10) };
}
const memHas = (l) => memoryText.split('\n').some((x) => noteText(x) === l);
const memKey = ({ repo, lines }) => `${repo || ''}|${lines.join('\n')}`;
function rememberCard(body) {
  const note = parseRemember(body);
  if (!note.lines.length) return '';
  const marks = memSkipped(); // what you did with a card: its key when skipped, "saved:" and its key when saved as edited
  const state = note.lines.every(memHas) || marks.includes(`saved:${memKey(note)}`) ? 'Saved to memory' : marks.includes(memKey(note)) ? 'Skipped' : '';
  return `<div class="remember" data-remember-body="${esc(body)}"><div class="remember-t">${icon('bookmark', 13)} Remember${note.repo ? ` for ${esc(note.repo)}` : ' in every chat'}?</div>
    <ul>${note.lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>
    <div class="remember-b">${state ? `<span class="remember-done">${esc(state)}</span>`
      : '<button type="button" class="r-save" data-remember="save">Save</button><button type="button" data-remember="edit">Edit</button><button type="button" data-remember="skip">Skip</button>'}</div></div>`;
}
async function rememberClick(b) {
  const card = b.closest('.remember'), body = card.dataset.rememberBody, note = parseRemember(body);
  const done = (t) => { card.querySelector('.remember-b').innerHTML = `<span class="remember-done">${esc(t)}</span>`; };
  const act = b.dataset.remember;
  const mark = (k) => { try { localStorage.setItem(MEM_SKIP_KEY, JSON.stringify([...memSkipped(), k].slice(-200))); } catch {} };
  if (act === 'skip') { mark(memKey(note)); return done('Skipped'); }
  if (act === 'edit') {
    card.querySelector('ul').outerHTML = `<textarea class="remember-edit" data-talk spellcheck="true" rows="${Math.min(8, note.lines.length + 1)}" aria-label="Notes to remember, one per line">${esc(note.lines.join('\n'))}</textarea>`;
    card.querySelector('.remember-b').innerHTML = '<button type="button" class="r-save" data-remember="save">Save</button><button type="button" data-remember="cancel">Cancel</button>';
    card.querySelector('textarea').focus();
    return;
  }
  if (act === 'cancel') { card.outerHTML = rememberCard(body); return; }
  const edited = card.querySelector('textarea');
  const lines = edited ? edited.value.split('\n').map(noteText).filter(Boolean) : note.lines;
  if (!lines.length) return done('Skipped');
  card.querySelectorAll('button').forEach((x) => { x.disabled = true; });
  try {
    const r = await post('/api/chat/memory', { lines, repo: note.repo });
    memoryText = r.text ?? memoryText;
    if (edited) { mark(`saved:${memKey(note)}`); edited.outerHTML = `<ul>${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`; }
    card.querySelector('.remember-err')?.remove();
    done(r.added ? 'Saved to memory' : 'Already in memory');
  } catch (err) {
    card.querySelectorAll('button').forEach((x) => { x.disabled = false; });
    let m = card.querySelector('.remember-err');
    if (!m) { m = document.createElement('div'); m.className = 'remember-err'; card.append(m); }
    m.textContent = err.message;
  }
}

// New work gets its own chat (lib/new-task.mjs). A ```new-task block is a task this chat decided
// on: "ticket:", "title:" and "repo:" lines, then a short hand-off. The card asks where to do it:
// a new chat (the default) that starts with the ticket and the hand-off, or this one.
const TASK_KEY = 'clearsky.copilot.newTasks';
const taskMarks = () => { try { return JSON.parse(localStorage.getItem(TASK_KEY) || '{}'); } catch { return {}; } };
function markTask(key, mark) {
  try { const m = taskMarks(); m[key] = mark; const ks = Object.keys(m); for (const k of ks.slice(0, Math.max(0, ks.length - 200))) delete m[k]; localStorage.setItem(TASK_KEY, JSON.stringify(m)); } catch {}
}
function parseNewTask(body) {
  const out = { ref: null, title: '', repo: null, handoff: '' };
  const rest = [];
  let head = true;
  for (const raw of body.replace(/\r\n/g, '\n').split('\n')) {
    const m = head && raw.match(/^\s*(ticket|title|repo)\s*:\s*(.*?)\s*$/i);
    if (m) {
      const k = m[1].toLowerCase();
      if (k === 'ticket') { const v = m[2].trim(), hash = v.match(/^([\w-][\w.-]*\/[\w-][\w.-]*)#(\d+)$/); out.ref = hash ? { kind: 'gh', repo: hash[1], number: Number(hash[2]) } : parseRef(v); }
      else if (k === 'title') out.title = m[2].replace(/\s+/g, ' ').slice(0, 200);
      else if (/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(m[2])) out.repo = m[2];
      continue;
    }
    if (raw.trim()) head = false;
    if (!head) rest.push(raw.trimEnd());
  }
  out.handoff = rest.join('\n').trim().slice(0, 4000);
  if (!out.repo && out.ref?.repo) out.repo = out.ref.repo;
  if (!out.title) out.title = (out.ref && refLabel(out.ref)) || out.handoff.split('\n')[0].slice(0, 120);
  return out;
}
const taskKey = (t) => `${t.ref ? refLabel(t.ref) : ''}|${t.title}|${t.handoff.slice(0, 200)}`;
function newTaskCard(body) {
  const t = parseNewTask(body);
  if (!t.title && !t.ref) return '';
  const mark = taskMarks()[taskKey(t)];
  const label = t.ref ? refLabel(t.ref) : '';
  const done = !mark ? ''
    : mark.where === 'here' ? '<span class="remember-done">Continued in this chat</span>'
      : `<span class="remember-done">Started in a new chat</span>${mark.id ? `<button type="button" data-task="open" data-task-id="${esc(mark.id)}">Open it</button>` : ''}`;
  return `<div class="remember newtask" data-task-body="${esc(body)}"><div class="remember-t">${icon('plus', 13)}<span>New task${label ? `: ${esc(label)}` : ''}${t.title && t.title !== label ? ` · <span class="newtask-title">${esc(t.title)}</span>` : ''}</span></div>
    ${t.repo ? `<div class="newtask-repo">${esc(t.repo)}</div>` : ''}
    ${t.handoff ? `<div class="newtask-h"><div class="newtask-hl">Hand-off for the new chat</div>${mdBlocks(t.handoff)}</div>` : ''}
    <div class="remember-b">${done || `<button type="button" class="r-save" data-task="new" title="Start it in a new chat with the ticket and this hand-off; you can add instructions and pick a skill first (Shift+click starts right away). This chat stays about its own work">Start in a new chat…</button><button type="button" data-task="here" title="Do it in this chat instead">Continue here</button>`}</div></div>`;
}
async function newTaskClick(b, quick = false) {
  const card = b.closest('.newtask');
  const act = b.dataset.task;
  if (act === 'open') { const id = b.dataset.taskId, r = recentChats.find((x) => x.id === id); openChat(true, true); openSession(id, r?.cwd); return; }
  const t = parseNewTask(card.dataset.taskBody), key = taskKey(t), label = t.ref ? refLabel(t.ref) : t.title;
  if (act === 'here') {
    if (chat.stop) { $('#chat-sub').textContent = 'Wait for this answer to end, then pick.'; return; }
    markTask(key, { where: 'here' });
    card.outerHTML = newTaskCard(card.dataset.taskBody);
    send(`Continue here: start on ${label} in this chat.`);
    return;
  }
  // A new chat: it gets the ticket, the hand-off, and this chat's title, and you go there.
  // The start box asks first for anything to add and which skill (Shift+click skips it).
  const from = chat.title || '';
  const usual = hasSkill('feature-delivery') ? 'feature-delivery' : hasSkill('continue-work') ? 'continue-work' : '';
  const pick = quick ? null : await askStart({ label, title: t.title, skill: usual, handoff: t.handoff });
  if (!quick && !pick) return;
  markTask(key, { where: 'new' });
  card.outerHTML = newTaskCard(card.dataset.taskBody);
  newChat();
  if (t.ref) addRef({ ...t.ref, title: t.title });
  chat.title = t.title || label;
  openChat(true, true);
  send(t.handoff || `Start on ${label}.`, { newTask: { ref: t.ref, title: t.title, repo: t.repo, from, ...(pick && { skill: pick.skill, note: pick.extra }) }, taskKey: key });
}

document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-copy-quote]');
  if (!b) return;
  let ok = true;
  try { await navigator.clipboard.writeText(b.parentElement.querySelector('.q-body').dataset.raw); } catch { ok = false; }
  b.innerHTML = icon(ok ? 'check' : 'copy', 13); b.title = ok ? 'Copied' : 'Select and copy';
  setTimeout(() => { b.innerHTML = icon('copy', 13); b.title = 'Copy'; }, 1500);
});

// The chat follows new output only while you are at (or near) the bottom. Scrolled up to read,
// it stays where you are and a "New messages" button takes you down when you want.
const atBottom = (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 48;
function followLog(stick) {
  const log = $('#chat-log');
  if (stick) log.scrollTop = log.scrollHeight;
  $('#chat-jump').hidden = stick || atBottom(log);
}
const logToBottom = () => followLog(true);
// Call before changing the log, then pass the answer to followLog after.
const logAtBottom = () => atBottom($('#chat-log'));
$('#chat-log').addEventListener('scroll', () => { if (logAtBottom()) $('#chat-jump').hidden = true; }, { passive: true });
$('#chat-jump').addEventListener('click', () => { const log = $('#chat-log'); log.scrollTo({ top: log.scrollHeight, behavior: 'smooth' }); $('#chat-jump').hidden = true; });

function addMsg(cls, html) {
  const log = $('#chat-log');
  const stick = cls === 'me' || atBottom(log);
  log.querySelector('.chat-empty')?.remove();
  const el = document.createElement('div');
  el.className = `msg ${cls}`;
  el.innerHTML = html;
  log.append(el);
  followLog(stick);
  return el;
}

// Stop watching the chat on screen (it goes on in the background) before showing another.
// `chat.view` counts what's on screen: a turn or a session being opened checks it's still the
// one shown before it touches the panel, so a chat you left can't pull you back to it.
function detach() {
  chat.view = (chat.view || 0) + 1;
  chat.stop?.();
  chat.stop = chat.halt = null;
  sendWhenFree(chat.queued);
  chat.queued = [];
  sendLabel();
  setStale(null);
}

// Messages still waiting for the turn when you leave the chat: they said "Sends when … is done",
// so they go to the server, which holds each until the chat is free and then sends it (the
// chat's turns run one at a time there). Before, leaving the chat dropped them without a word.
function sendWhenFree(queued) {
  for (const q of queued) {
    const { attachments, files } = fileParts(q.files || []);
    fetchWithToken('/api/chat', { method: 'POST', body: JSON.stringify({ ...messageBody(q.text, { attachments, files }), resume: true }) })
      .then(async (res) => { if (res.body) for (const r = res.body.getReader(); !(await r.read()).done;); })
      .catch(() => {});
  }
}

// A chat drawn from the copy the page kept, while the server checks it for newer messages: the
// log steps back a little and the header says how old the copy is, until the answer lands. A
// quick "nothing changed" never shows it (it waits a moment first). `failed`: the check didn't
// get through, so what's on screen may be behind.
function setStale(s) {
  clearTimeout(setStale.timer);
  chat.stale = s;
  const paint = () => {
    if (chat.stale) chat.stale.shown = true;
    $('#chat-log').classList.toggle('stale', !!chat.stale && !chat.stale.failed);
    chatSub();
  };
  if (s && !s.failed) setStale.timer = setTimeout(paint, STALE_AFTER_MS);
  else paint();
}
const STALE_AFTER_MS = 250;
function staleNote(s) {
  const asOf = s.at ? ` as of ${esc(ago(s.at))}` : '';
  return s.failed
    ? `<span class="stale-note bad" title="Clearsky couldn't ask ${esc(agentNow())} what's new, so newer messages may be missing. Open the chat again to retry.">Couldn't check for newer messages · showing it${asOf}</span>`
    : `<span class="stale-note" title="Shown from what this page kept. Newer messages appear as soon as ${esc(agentNow())} answers.">${icon('refresh', 12)}Updating… · showing it${asOf}</span>`;
}

function newChat() {
  chat.nextKind = null;
  detach();
  cpWide(false);
  chat.session = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  chat.cwd = null;
  chat.turns = 0;
  chat.agent = null;
  chat.title = null; chat.items = [];
  drawAgent();
  if (chat.info?.permissions) { pickDefaults(); saveCp(); }
  rememberChat();
  showHistory(false);
  $('#chat-log').innerHTML = `<div class="chat-empty">Ask about your PRs, tickets and meetings. ${agentNow()} sees what's on your dashboard
    when the chat starts, and runs on your machine with your own ${agentNow()} login.</div>`;
  $('#chat-jump').hidden = true;
  chatSub();
}

// A new chat starts with the defaults from Settings → Agent, where set, else what you
// picked last, else Sandboxed where the sandbox can run; changing a picker applies to the chat
// you're in.
function pickDefaults() {
  const i = chat.info || {}, d = i.defaults || {};
  $('#cp-model').value = d.model || cpPrefs.model || '';
  $('#cp-effort').value = d.effort || cpPrefs.effort || '';
  const perm = [d.permission, cpPrefs.permission, d.fallbackPermission].find((p) => p && i.permissions?.[p]);
  $('#cp-perm').value = perm || 'ask';
}

// The chat's agent (lib/agents.mjs): a new chat may pick one (Auto: the rules in Settings →
// Copilot); a chat that started keeps its own, shown but not changeable.
function agentShown() {
  const i = chat.info || {};
  const name = chat.agent || $('#cp-agent').value;
  return (i.agents || []).find((a) => a.name === name) || i.agent || {};
}
function drawAgent() {
  const i = chat.info || {}, sel = $('#cp-agent');
  const usable = (i.agents || []).filter((a) => a.available);
  sel.hidden = usable.length < 2 && !i.rules;
  if (!sel.hidden) {
    const started = chat.agent;
    sel.innerHTML = (started ? '' : `<option value="">Auto (${esc(i.rules ? 'by folder and repo' : i.agent?.label || '')})</option>`)
      + (i.agents || []).filter((a) => a.available || a.name === chat.agent).map((a) => `<option value="${esc(a.name)}">${esc(a.label)}</option>`).join('');
    sel.value = started ? chat.agent : (sel.dataset.pick || '');
    sel.disabled = !!started;
    sel.title = started ? `This chat runs in ${(i.agents || []).find((a) => a.name === chat.agent)?.label || chat.agent}` : 'The agent for this chat (Auto: Settings → Agent decides by its folder and repo)';
  }
  const a = agentShown();
  // The models this chat's agent offers, as Settings → Agent allows them ([{ id, name }]). A model
  // the chat had that isn't offered any more falls back to the agent's default.
  const was = $('#cp-model').value || cpPrefs.model || '';
  // (Claude Code lists its default as a model of its own: that's "Default model" here.)
  const ms = (a.offered || a.models || []).filter((m) => m.id !== 'default');
  $('#cp-model').innerHTML = `<option value="">Default model</option>${ms.map((m) => `<option value="${esc(m.id)}"${m.description ? ` title="${esc(m.description)}"` : ''}>${esc(m.name)}</option>`).join('')}`;
  $('#cp-model').value = ms.some((m) => m.id === was) ? was : '';
  $('#cp-effort').innerHTML = `<option value="">Balanced</option>${(a.efforts || []).map((e) => `<option>${esc(e)}</option>`).join('')}`;
  $('#cp-effort').value = cpPrefs.effort || '';
  // Claude Code has no effort picker here.
  $('#cp-effort').hidden = !!a.name && !(a.efforts || []).length;
}

async function loadAgentInfo() {
  try { chat.info = await getJson('/api/chat'); } catch (e) { chat.info = { available: false, error: e.message }; }
  const i = chat.info;
  drawAgent();
  $('#cp-perm').innerHTML = Object.entries(i.permissions || {}).map(([k, l]) => `<option value="${k}" title="${esc(i.permissionHints?.[k] || '')}">${esc(l)}</option>`).join('');
  pickDefaults();
  $('#cp-skills').innerHTML = (i.skills || []).map((sk) =>
    `<button class="chip" data-skill="${esc(sk.name)}" title="${esc(sk.description)}">${esc(sk.name)}</button>`).join('');
  const missing = i.agent?.name === 'claude'
    ? `Claude Code’s ACP adapter wasn’t found on this machine. Install it with ${i.agent.install?.command || 'npm'}, or pick the agent in Settings → Agent.`
    : 'The GitHub Copilot CLI wasn’t found on this machine. Install it, or set COPILOT_BIN in ~/.config/clearsky/.env.';
  if (!i.available) addMsg('cp', `<div class="err">${esc(i.error || missing)}</div>`);
  chatSub();
}

// A tool step: its first event says when it started, a finished one when it ended.
function toolEvent(segs, e) {
  const t = segs.find((g) => g.type === 'tool' && g.id === e.id);
  if (!t) { segs.push({ ...e, start: e.at }); return; }
  Object.assign(t, Object.fromEntries(Object.entries(e).filter(([, v]) => v != null)));
  if (['completed', 'failed'].includes(e.status)) t.end ||= e.at;
}
// The agent's plan (its to-do list): each update is the whole list. One per answer, kept where
// it first showed up.
function planEvent(segs, e) {
  const p = segs.find((g) => g.type === 'plan');
  if (p) p.entries = e.entries; else segs.push({ type: 'plan', entries: e.entries, at: e.at });
}
function planCard(g, running) {
  const list = g.entries || [], done = list.filter((x) => x.status === 'completed').length;
  const mark = { completed: '<b>✓</b>', in_progress: running ? '<b class="p-now"></b>' : '<b>–</b>', pending: '<b>○</b>' };
  return `<div class="plan"><div class="plan-h">${icon('list', 13)}Plan<small>${done} of ${list.length} done</small></div>
    <ol>${list.map((x) => `<li class="p-${esc(x.status)}${!running && x.status === 'in_progress' ? ' p-left' : ''}">${mark[x.status] || mark.pending}<span>${esc(x.content)}</span></li>`).join('')}</ol></div>`;
}
// When each line happened (local time), and how long a step took.
const clock = (ms) => (ms ? new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '');
// A step's name in one line of at most STEP_LINE characters: its first line, without a leading
// `cd <folder> &&` (the folder is the chat's), cut short with "…".
const STEP_LINE = 90;
function stepLine(title) {
  const lines = String(title).trim().split('\n');
  let t = lines[0].replace(/^cd\s+("[^"]*"|'[^']*'|\S+)\s*&&\s*/, '').trim() || lines[0].trim();
  if (t.length > STEP_LINE) t = `${t.slice(0, STEP_LINE - 1).trimEnd()}…`;
  else if (lines.length > 1) t += ' …';
  return t;
}
const took = (a, b) => { const s = Math.round((b - a) / 1000); return s < 1 ? '' : s < 90 ? `${s}s` : `${Math.round(s / 60)} min`; };
const stamp = (ms) => (ms ? `<time class="at" datetime="${new Date(ms).toISOString()}">${clock(ms)}</time>` : '');
const sinceNow = (ms) => { const s = Math.max(0, Math.round((Date.now() - ms) / 1000)); return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)} min ago` : `${Math.floor(s / 3600)} h ago`; };
// "Last activity …" under a running answer keeps counting.
setInterval(() => { for (const el of document.querySelectorAll('.idle[data-at]')) el.querySelector('b').textContent = sinceNow(Number(el.dataset.at)); }, 5000);

const RESUME_WARN = /Warning: (\d+) tool call\(s\) had no recorded result at resume/;
const RESUME_WARN_ALL = /Warning: \d+ tool call\(s\) had no recorded result at resume\.(?:[^\n]*?Verify the current state before continuing\.)?/;

// One answer is a list of segments: text, tool steps and approval questions, in order.
function renderAnswer(segs, running = false) {
  // Stopped on an error or a failed step: a nudge sends "Try again" (shown on the last answer only).
  const end = segs.at(-1);
  const stuck = end && (end.type === 'error' || (end.type === 'tool' && end.status === 'failed'));
  // A chat picked up again after a restart: Copilot marks the steps that were running then as
  // failed and warns. That's routine (it checks and reruns them), so it reads as a note.
  const resumed = segs.some((g) => g.type === 'text' && RESUME_WARN.test(g.text));
  return segs.map((g, i) => {
    if (g.type === 'text' && RESUME_WARN.test(g.text)) {
      const n = Number(g.text.match(RESUME_WARN)[1]) || 1;
      return `<div class="tool s-resumed"><span>${icon('refresh', 13)}</span>Picked up after an interruption: ${n === 1 ? 'a step that was running didn’t finish' : `${n} steps that were running didn’t finish`}, so ${agentNow()} checks and runs ${n === 1 ? 'it' : 'them'} again.</div>${md(g.text.replace(RESUME_WARN_ALL, '').trim())}`;
    }
    if (g.type === 'text') return md(g.text);
    // Its thinking, folded (as a terminal shows it dimmed); a picture it answered with.
    // (Thinking with no words in it, which some agents send between steps, isn't shown at all.)
    if (g.type === 'thought') return g.text?.trim() ? `<details class="thought" data-fold="${i}"${g.open ? ' open' : ''}><summary>Thinking</summary>${md(g.text)}</details>` : '';
    if (g.type === 'image') return `<img class="ans-img" alt="A picture from ${esc(agentNow())}" src="data:${esc(g.mime)};base64,${esc(g.data)}">`;
    if (g.type === 'plan') return planCard(g, running);
    if (g.type === 'tool' && resumed && g.status === 'failed' && (!g.title || g.title === 'Tool')) return '';
    if (g.type === 'tool') {
      // A finished step is a quiet check; only failed, stopped or running ones say so in words.
      const done = g.status === 'completed';
      const said = [done ? '' : (g.status || '').replace('_', ' '), g.end && g.start ? took(g.start, g.end) : ''].filter(Boolean).join(' · ');
      // One short line: an agent that names a step by its whole command (a script, a heredoc)
      // gets its first line, cut short; the whole of it is in the fold.
      const title = g.title || 'Tool', short = stepLine(title);
      const row = `${stamp(g.start || g.at)}<span>${icon('tool', 13)}</span><span class="tool-t">${esc(short)}</span><i>${done ? '<b>✓</b>' : ''}${esc(said)}</i>`;
      // What the step ran and what it gave back, a click away (the title alone hid both).
      const full = g.input && g.input !== title ? g.input : short !== title ? title : '';
      const input = full ? `<code class="tool-in">${esc(full)}</code>` : '';
      if (!input && !g.output) return `<div class="tool s-${esc(g.status || 'pending')}">${row}</div>`;
      return `<details class="tool-d" data-fold="${i}"${g.open ? ' open' : ''}><summary class="tool s-${esc(g.status || 'pending')}">${row}</summary>${input}${g.output ? `<pre class="tool-out">${esc(g.output)}</pre>` : ''}</details>`;
    }
    if (g.type === 'permission') {
      const missing = permMissing(g);
      return `<div class="perm"><div class="perm-t">${stamp(g.at)}${esc(g.title)}</div>${g.detail ? `<code>${esc(g.detail)}</code>` : ''}${g.note ? `<div class="perm-n"${g.help ? ` title="${esc(g.help)}"` : ''}>${esc(g.note)}${g.help ? ' <span class="perm-i">ⓘ</span>' : ''}</div>` : ''}
        ${g.advice ? `<div class="perm-a a-${g.advice.level === 'fine' ? 'fine' : 'check'}" title="Clearsky's advice, from GitHub's and Jira's facts (not from PR or ticket text). You decide.">${esc(g.advice.text)}</div>` : ''}
        ${g.fields && !g.answered ? permFields(g) : ''}
        <div class="perm-b">${g.answered ? `<span class="perm-done">${esc(g.answered)}</span>`
          : g.options.map((o) => `<button class="${/^allow/.test(o.kind) ? 'ok' : 'no'}" data-perm="${esc(g.id)}" data-option="${esc(o.id)}" data-name="${esc(o.name)}"${missing && /^allow/.test(o.kind) ? ` disabled title="Pick ${esc(missing)} first"` : ''}>${esc(o.name)}</button>`).join('')}</div></div>`;
    }
    if (g.type === 'error') return `<div class="err">${stamp(g.at)}${esc(g.message)}</div>`;
    if (g.type === 'note') return `<div class="tool">${stamp(g.at)}<span>${icon('folder', 13)}</span>${esc(g.text)}</div>`;
    return '';
  }).join('')
    // The whole answer, as Markdown (or as formatted text where the paste takes it).
    + (!running && segs.some((g) => g.type === 'text' && g.text.trim()) ? `<button type="button" class="b-copy ans" data-copy-answer title="Copy the answer" aria-label="Copy the answer">${icon('copy', 13)}</button>` : '')
    + (running && segs.moved ? `<div class="idle" data-at="${segs.moved}">Last activity ${clock(segs.moved)} · <b>${sinceNow(segs.moved)}</b></div>` : '') + (stuck ? `<button class="nudge" data-nudge title="Send ${agentNow()} “Try again.”">${icon('refresh', 13)} Nudge</button>` : '');
}

// A card's fields (a new ticket's project and fix version): what you picked lives on the card
// (g.values), so a redraw keeps it. A field `by` another takes its choices from that one's value.
const permValues = (g) => (g.values ||= Object.fromEntries((g.fields || []).map((f) => [f.name, f.value ?? null])));
const permChoices = (g, f) => (f.by ? f.choices?.[permValues(g)[f.by]] || [] : f.options || []);
function permMissing(g) {
  const f = (g.fields || []).find((x) => x.required && !permChoices(g, x).some((o) => o.value === permValues(g)[x.name]));
  return f ? f.label.toLowerCase() : '';
}
function permFields(g) {
  const v = permValues(g);
  return `<div class="perm-f">${g.fields.map((f) => {
    const list = permChoices(g, f), note = f.by && f.notes?.[v[f.by]];
    // Nothing to choose (a project without fix versions): no field.
    if (list.length < 2 && !note && (!list.length || list[0].value === (f.value ?? ''))) return '';
    const blank = !list.some((o) => o.value === v[f.name]) ? `<option value="" disabled selected hidden>Pick one</option>` : '';
    return `<label>${esc(f.label)}<select data-perm-field="${esc(f.name)}" data-perm-of="${esc(g.id)}">${blank}${list.map((o) => `<option value="${esc(o.value)}"${o.value === v[f.name] ? ' selected' : ''}>${esc(o.label)}</option>`).join('')}</select>${note ? `<small>${esc(note)}</small>` : ''}</label>`;
  }).join('')}</div>`;
}

// Reopen a Copilot session (from here, the terminal or an editor) with its conversation so far.
// A folder with the home folder as ~ (Linux, macOS and Windows alike).
function tilde(dir = '') {
  const home = chat.home || (dir.match(/^(\/home\/[^/]+|\/Users\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)/) || [])[1];
  return home && (dir === home || dir.startsWith(home + '/') || dir.startsWith(home + '\\')) ? `~${dir.slice(home.length)}` : dir;
}
// Chats opened since the page loaded, newest last: going back to one shows it straight away,
// and the server then only says whether it changed (its log's stamp) before it is drawn again.
const HIST_KEEP = 30;
const histCache = new Map();
function keepHistory(h) {
  if (!h.stamp) return;
  h.seenAt = new Date().toISOString(); // when the server last said this is how it is
  histCache.delete(h.id);
  histCache.set(h.id, h);
  while (histCache.size > HIST_KEEP) histCache.delete(histCache.keys().next().value);
  drawTabs();
}
// One of your messages from the chat's history. The pictures you attached show as pictures again
// (the message names them on its "Files I attached:" line), not only as a path.
const PICTURE = /\.(png|jpe?g|gif|webp)$/i;
function myMessage(text) {
  const m = String(text).match(/\n*Files I attached: ([^\n]+)\s*$/);
  const pics = m ? m[1].split(', ').map((x) => x.trim()).filter((x) => x.startsWith('/') && PICTURE.test(x)) : [];
  if (!pics.length) return esc(text);
  const imgs = pics.map((p) => `<img src="${esc(fileSrc(p))}" alt="${esc(p.split('/').pop())}" title="${esc(p.split('/').pop())}">`).join('');
  return `<span class="imgs-sent">${imgs}</span>${esc(text)}`;
}
// Questions a chat that isn't working still has open (a host card for its VM's app, asked after
// its turn ended): no turn brings them, so they're drawn from what the server says when the chat
// opens. Answering works as for any card.
function showOpenCards(cards = []) {
  $('#chat-log').querySelector('.msg.open-cards')?.remove();
  if (!cards.length) return;
  const segs = cards.map((c) => ({ ...c }));
  const el = addMsg('cp', renderAnswer(segs, false));
  el.segs = segs;
  el.classList.add('open-cards');
}
// Draw a chat's conversation (what openSession fetched, or what it had already).
function showSession(h) {
  chat.session = h.id; chat.cwd = h.cwd; chat.home = h.home; chat.turns = h.messages.filter((m) => m.role === 'me').length || 1;
  chat.agent = h.agent || null;
  drawAgent();
  restoreMode(h.id);
  chat.items = [];
  chat.title = h.title || h.messages.find((m) => m.role === 'me')?.text.trim().split('\n')[0].slice(0, 120) || null;
  const log = $('#chat-log');
  log.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (const m of h.messages) {
    const el = document.createElement('div');
    if (m.role === 'me') {
      if (isAuto(m.text)) { log.append(frag); autoMsg(m.text); continue; } // in order: autoMsg adds to the log itself
      el.className = 'msg me'; el.innerHTML = myMessage(m.text);
    } else { el.className = 'msg cp'; el.innerHTML = renderAnswer(m.segs); el.segs = m.segs; }
    frag.append(el);
  }
  log.append(frag);
  logToBottom();
  if (!h.messages.length && !h.busy) addMsg('cp', '<span class="perm-done">Nothing said in this session yet. Carry on below.</span>');
  rememberChat();
  remember(h.id, h.cwd);
  jobsAt = 0; drawJobs();
  return log.childElementCount;
}
async function openSession(id, cwd) {
  detach();
  cpWide(false);
  const view = chat.view;
  chat.session = id; chat.turns = 1; // the list shows it as picked while it loads
  showHistory(false);
  const had = histCache.get(id);
  const fits = had && (!cwd || had.cwd === cwd);
  // Seen already: show it now, then ask whether it changed.
  let drawn = fits ? showSession(had) : -1;
  if (fits) setStale({ at: had.seenAt });
  if (!fits) {
    // Nothing of the chat you were on carries over while this one loads (a real session can
    // take seconds): its own name if we know it, and an empty side pane.
    chat.title = recentChats.find((r) => r.id === id)?.title || (cpLinks.live || []).find((x) => x.id === id)?.title || null;
    chat.items = []; chat.cwd = cwd || null;
    $('#chat-log').innerHTML = '<span class="typing">Opening session</span>';
    $('#chat-jump').hidden = true;
  }
  chatSub();
  try {
    const q = new URLSearchParams();
    if (cwd) q.set('cwd', cwd);
    if (fits) q.set('have', had.stamp);
    const h = await getJson(`/api/chat/sessions/${encodeURIComponent(id)}${q.size ? `?${q}` : ''}`);
    if (chat.view !== view) return; // you picked another chat meanwhile
    setStale(null);
    // Unchanged: keep what's on screen (and its scroll), with what's live about it now.
    const fresh = h.same ? { ...had, ...h, messages: had.messages } : h;
    delete fresh.same;
    keepHistory(fresh);
    // Changed, and you haven't started a turn meanwhile: draw it again. A turn you started while
    // it loaded keeps the log; drawing over it would leave that turn's answer off the page.
    if (!h.same && !chat.stop && (drawn < 0 || $('#chat-log').childElementCount === drawn)) drawn = showSession(fresh);
    else if (!h.same && chat.stop && drawn < 0) {
      // You sent a message before the chat had loaded: its history goes above that turn.
      const live = [...$('#chat-log').children].filter((el) => el.classList.contains('msg'));
      drawn = showSession(fresh);
      $('#chat-log').append(...live);
      $('#chat-log').scrollTop = $('#chat-log').scrollHeight;
    }
    else if (h.same) chat.title = fresh.title || chat.title;
    if (fresh.busy && !chat.stop) attachLive(fresh.id);
    else if (!fresh.busy && !chat.stop) showOpenCards(h.cards);
  } catch (e) {
    if (chat.view !== view) return;
    if (fits) { setStale({ at: had.seenAt, failed: true }); return; } // still showing what it had
    newChat();
    addMsg('cp', `<div class="err">Couldn't open that session: ${esc(e.message)}</div>`);
  }
  chatSub();
}

// The chats you're most likely to switch to (those working or waiting now), read ahead one at a
// time while the page is idle, so the first switch to each is quick too.
let warming = false;
async function warmHistories(list = []) {
  if (warming) return;
  warming = true;
  try {
    for (const x of list.filter((x) => x.id !== chat.session && !histCache.has(x.id)).slice(0, 6)) {
      await new Promise((r) => (window.requestIdleCallback || setTimeout)(r, { timeout: 2000 }));
      try { const h = await getJson(`/api/chat/sessions/${encodeURIComponent(x.id)}${x.cwd ? `?cwd=${encodeURIComponent(x.cwd)}` : ''}`); if (!histCache.has(h.id)) keepHistory(h); } catch {}
    }
  } finally { warming = false; }
}

let sessions = null;
async function loadSessions(force) {
  $('#hist-list').innerHTML = `<div class="chat-empty"><span class="typing">Asking ${agentNow()}</span></div>`;
  try { sessions = await getJson(`/api/chat/sessions${force ? '?refresh' : ''}`); drawSessions(); }
  catch (e) { $('#hist-list').innerHTML = `<div class="err">${esc(e.message)}</div>`; }
}
function drawSessions() {
  if (!sessions) return;
  const q = $('#hist-q').value.trim().toLowerCase(), here = $('#hist-here').checked;
  const list = sessions.sessions.filter((x) => (!here || x.cwd === sessions.cwd) && (!q || `${x.title} ${x.cwd}`.toLowerCase().includes(q)));
  const folder = (d) => (d || '').split('/').filter(Boolean).pop() || d || '';
  $('#hist-list').innerHTML = list.map((x) => `<button class="hs${x.id === chat.session ? ' cur' : ''}" data-sid="${esc(x.id)}" data-cwd="${esc(x.cwd || '')}">
      <b>${esc(x.title || 'Untitled session')}</b>${x.agent && (chat.info?.agents || []).filter((a) => a.available).length > 1 ? `<span class="hbadge agent" title="Runs in ${esc((chat.info.agents.find((a) => a.name === x.agent) || {}).label || x.agent)}">${esc(x.agent === 'claude' ? 'Claude' : 'Copilot')}</span>` : ''}
      <small>${x.updatedAt ? esc(ago(x.updatedAt)) : ''}${x.cwd ? ` · ${esc(folder(x.cwd))}` : ''}${x.limit ? ` · <span class="${x.context / x.limit >= TRIM.compact ? 'full' : ''}" title="How full its context is: ${Math.round(x.context / 1000)}k of ${Math.round(x.limit / 1000)}k tokens">${Math.round(100 * x.context / x.limit)}% full</span>` : ''}</small>${x.working ? '<span class="hbadge work">working</span>' : x.open ? '<span class="hbadge" title="Open in a terminal or editor">open</span>' : ''}${x.here ? '<span class="hbadge">live here</span>' : ''}${x.cached || histCache.has(x.id) ? `<span class="hbadge hot" title="Cached: opens instantly">${icon('bolt', 10)} cached</span>` : ''}
    </button>`).join('') || '<div class="chat-empty">No sessions match.</div>';
}
function showHistory(open = $('#chat-hist').hidden) {
  $('#chat-hist').hidden = !open;
  $('#chat-hist-btn').classList.toggle('on', open);
  if (open) { loadSessions(); $('#hist-q').focus(); }
}

// ---- PRs and tickets attached to the next message

function refLabel(r) { return r.kind === 'issue' ? r.key : `${r.repo.split('/').pop()}#${r.number}`; }
function refCandidates() {
  const out = new Map();
  const add = (r, title, where) => { const k = refLabel(r) + (r.repo || ''); if (!out.has(k)) out.set(k, { ...r, title, where }); };
  const g = state.github || {}, j = state.jira || {}, jm = state.jiraMentions || {};
  const pr = (p, where) => /\/pull\/\d+/.test(p.url || '') && add({ kind: 'pr', repo: p.repo, number: p.number }, p.title, where);
  (g.reviewRequested || []).forEach((p) => pr(p, 'review'));
  (g.myPrs || []).forEach((p) => pr(p, 'my PR'));
  (g.mentions || []).forEach((p) => pr(p, 'mention'));
  (g.assigned || []).forEach((p) => pr(p, 'assigned'));
  const ghIssue = (i, where) => /\/issues\/\d+/.test(i.url || '') && add({ kind: 'gh', repo: i.repo, number: i.number }, i.title, where);
  (g.assigned || []).forEach((i) => ghIssue(i, 'GitHub issue'));
  (g.mentions || []).forEach((i) => ghIssue(i, 'mention'));
  (jm.tickets || []).forEach((t) => add({ kind: 'issue', key: t.key }, t.summary, 'mention'));
  (j.assigned || []).forEach((i) => add({ kind: 'issue', key: i.key }, i.summary, i.status || 'Jira'));
  return [...out.values()];
}
// Also take a typed reference: ABC-1234, org/repo#12, or a PR or Jira link.
function parseRef(q) {
  q = q.trim();
  let m = q.match(/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)/);
  if (m) return { kind: 'gh', repo: m[1], number: Number(m[2]) };
  m = q.match(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/) || q.match(/^([\w.-]+\/[\w.-]+)#(\d+)$/);
  if (m) return { kind: 'pr', repo: m[1], number: Number(m[2]) };
  m = q.match(/\/browse\/([A-Z][A-Z0-9_]+-\d+)/i) || q.match(/^([A-Z][A-Z0-9_]+-\d+)$/i);
  return m ? { kind: 'issue', key: m[1].toUpperCase() } : null;
}
function drawRefs() {
  $('#cp-refs').querySelectorAll('.ref').forEach((el) => el.remove());
  for (const [i, f] of chat.files.entries()) {
    const el = document.createElement('span');
    el.className = 'ref file';
    if (f.thumb) el.classList.add('img');
    el.innerHTML = `${f.thumb ? `<img src="${esc(f.thumb)}" alt="">` : ''}<span title="${esc(f.pointed ? `${f.shown}: ${agentNow()} gets the path and reads it itself` : f.path || 'uploading')}">${f.pointed ? '@' : f.thumb ? '' : icon('clip', 12)} ${esc(f.name)}${f.dir ? '/' : ''}${f.path ? '' : ' …'}</span><button type="button" data-unfile="${i}" aria-label="Remove">✕</button>`;
    $('#cp-refs').append(el);
  }
  for (const [i, r] of chat.refs.entries()) {
    if (r.key && r.title?.startsWith(r.key)) r.title = r.title.slice(r.key.length).replace(/^\s*·\s*/, '');
    const el = document.createElement('span');
    el.className = 'ref';
    el.innerHTML = `<span title="${esc(r.title || '')}">${esc(refLabel(r))}${r.title ? ` ${esc(r.title)}` : ''}</span><button type="button" data-unref="${i}" aria-label="Remove">✕</button>`;
    $('#cp-refs').append(el);
  }
  sendLabel(); // a picture in the box makes the button Send (or Queue), not Stop
}
function addRef(r) {
  if (!r || chat.refs.some((x) => refLabel(x) === refLabel(r) && x.repo === r.repo) || chat.refs.length >= 8) return;
  chat.refs.push(r);
  drawRefs();
}
// A file or folder on disk for the next message: Copilot gets the path, not the contents.
function addFileRef(f) {
  if (chat.files.some((x) => x.path === f.path) || chat.files.length >= 20) return;
  chat.files.push({ name: f.name, path: f.path, shown: f.shown, dir: f.dir, pointed: true });
  drawRefs();
}
function closeRefPick() { $('#cp-refs .ref-pick:not(.slash)')?.remove(); }
function openRefPick() {
  if ($('#cp-refs .ref-pick:not(.slash)')) return closeRefPick();
  const box = document.createElement('div');
  box.className = 'ref-pick';
  box.innerHTML = '<input placeholder="Find a PR, ticket or file, or paste ABC-1234 / a link / a path" spellcheck="false"><ul></ul>';
  $('#cp-refs').append(box);
  const input = box.querySelector('input'), ul = box.querySelector('ul');
  const all = refCandidates();
  let shown = [], on = 0, files = [], asked = '';
  const pathy = (q) => /^(~|\/|\.\.?\/)/.test(q);
  const draw = () => {
    const q = input.value.trim().toLowerCase();
    shown = pathy(q) ? [] : all.filter((r) => !q || `${refLabel(r)} ${r.repo || ''} ${r.title || ''}`.toLowerCase().includes(q)).slice(0, 40);
    const typed = parseRef(input.value);
    if (typed && !shown.some((r) => refLabel(r) === refLabel(typed))) shown.unshift({ ...typed, title: '', where: 'add' });
    // Files after the PRs and tickets: a path you typed lists that folder, a word finds names.
    shown = [...shown, ...files.map((f) => ({ file: f }))];
    on = Math.min(on, Math.max(shown.length - 1, 0));
    ul.innerHTML = shown.map((r, i) => (r.file
      ? `<li data-i="${i}" class="${i === on ? 'on' : ''}"><code>${r.file.dir ? '▸' : '@'}</code>${esc(r.file.name)}${r.file.dir ? '/' : ''}<small title="${esc(r.file.shown)}">${esc(r.file.shown.replace(/\/[^/]*$/, '') || '/')}</small></li>`
      : `<li data-i="${i}" class="${i === on ? 'on' : ''}"><code>${esc(refLabel(r))}</code>${esc(r.title || '')}<small>${esc(r.where || '')}</small></li>`)).join('')
      || `<li class="none">${q.length < 2 ? 'Type a few letters of a PR, ticket or file name, or a path like ~/dev/' : 'Nothing matches. Type a key like ABC-1234, org/repo#12 or a path.'}</li>`;
  };
  let timer = null;
  const lookFiles = () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < 2 && !pathy(q)) { files = []; asked = ''; return draw(); }
    timer = setTimeout(async () => {
      asked = q;
      let found = [];
      try { found = (await getJson(`/api/chat/files?q=${encodeURIComponent(q)}&chat=${encodeURIComponent(chat.session || '')}&cwd=${encodeURIComponent(chat.cwd || '')}`)).files || []; } catch {}
      if (asked !== input.value.trim() || !box.isConnected) return;
      files = found; draw();
    }, 150);
  };
  const pick = (i, keepOpen) => {
    const r = shown[i]; if (!r) return;
    if (r.file) {
      // A folder picked with Tab opens it in the picker, to go further down.
      if (r.file.dir && keepOpen) { input.value = `${r.file.shown}/`; on = 0; lookFiles(); return; }
      addFileRef(r.file);
    } else addRef({ ...r });
    closeRefPick(); $('#chat-text').focus();
  };
  input.addEventListener('input', () => { on = 0; draw(); lookFiles(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { on = Math.min(on + 1, shown.length - 1); draw(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { on = Math.max(on - 1, 0); draw(); e.preventDefault(); }
    else if (e.key === 'Enter') { pick(on); e.preventDefault(); }
    else if (e.key === 'Tab' && shown[on]?.file?.dir) { pick(on, true); e.preventDefault(); }
    else if (e.key === 'Escape') { closeRefPick(); e.stopPropagation(); }
  });
  ul.addEventListener('mousedown', (e) => { const li = e.target.closest('[data-i]'); if (li) { e.preventDefault(); pick(+li.dataset.i); } });
  draw();
  input.focus();
}

// The files of a message: uploaded ones go as attachments, the ones you pointed at with @ by path.
const fileParts = (list) => ({ attachments: list.filter((f) => !f.pointed).map((f) => f.path), files: list.filter((f) => f.pointed).map((f) => f.path) });
// What a message to the chat on screen sends to the server.
function messageBody(text, { newTask, attachments = [], files = [], refs = [] } = {}) {
  return { message: newTask ? text : skillPrompt(text), newTask, attachments, files, session: chat.session, resume: chat.turns > 0, cwd: chat.cwd, refs,
    model: cpPrefs.model, effort: cpPrefs.effort, permission: $('#cp-perm').value, agent: chat.agent ? undefined : $('#cp-agent').value || undefined };
}

async function send(text, extra = {}) {
  // A message that waited (queued) brings the files it was sent with; otherwise the ones in the box.
  const picked = extra.files || chat.files;
  // A picture or file on its own is a message too: nothing has to be typed with it.
  if ((!text.trim() && !picked.length) || chat.stop) return;
  // A chat started with New task on the board is a task from its first message.
  const asKind = !chat.turns ? chat.nextKind : null;
  chat.nextKind = null;
  const firstLine = (text.trim().split('\n')[0] || picked.map((f) => f.name).join(', ')).slice(0, 120);
  // Still uploading (the submit waits for that; this is the last guard): the text goes back in the
  // box rather than being lost.
  if (picked.some((f) => !f.path)) { const box = $('#chat-text'); if (!box.value.trim()) box.value = text; $('#chat-sub').textContent = 'Still uploading your files: send again in a moment.'; return; }
  const refs = chat.refs.map(({ kind, key, repo, number }) => ({ kind, key, repo, number }));
  const { attachments, files } = fileParts(picked);
  const sentFiles = picked.filter((f) => !f.thumb).map((f) => f.name);
  const sentImages = picked.filter((f) => f.thumb).map((f) => `<img src="${esc(f.thumb)}" alt="${esc(f.name)}" title="${esc(f.name)}">`).join('');
  addMsg('me', `${refs.length ? `<span class="refs-sent">${icon('clip', 13)} ${chat.refs.map((r) => esc(refLabel(r))).join(', ')}</span>` : ''}${sentFiles.length ? `<span class="refs-sent">${icon('clip', 13)} ${sentFiles.map(esc).join(', ')}</span>` : ''}${sentImages ? `<span class="imgs-sent">${sentImages}</span>` : ''}${esc(text)}`);
  chat.refs = [];
  if (!extra.files) chat.files = [];
  chat.items = [...new Set([...chat.items, ...refs.map(refKeyOf)])];
  if (!chat.turns && !chat.title) chat.title = firstLine;
  drawRefs();
  const out = addMsg('cp', '<span class="typing">Thinking</span>');
  const segs = [];
  out.segs = segs;
  const draw = () => { const stick = logAtBottom(); out.innerHTML = renderAnswer(segs, !ended) || '<span class="typing">Thinking</span>'; followLog(stick); drawCtx(); };
  const apply = (e) => {
    const last = segs.at(-1);
    e.at ||= Date.now(); segs.moved = e.at;
    if (e.type === 'text' || e.type === 'thought') { if (last?.type === e.type) last.text += e.text; else segs.push({ type: e.type, text: e.text, at: e.at }); }
    else if (e.type === 'image') segs.push(e);
    else if (e.type === 'tool') toolEvent(segs, e);
    else if (e.type === 'plan') planEvent(segs, e);
    else if (e.type === 'permission' || e.type === 'error') segs.push(e);
    // Answered in another chat (a GitHub change asks in every sandboxed chat that's working).
    else if (e.type === 'permission-done') { const g = segs.find((x) => x.type === 'permission' && x.id === e.id); if (g && !g.answered) g.answered = e.expired ? e.note || 'Not answered before the turn ended' : 'Answered'; }
    else if (e.type === 'agent') { if (here()) { chat.agent = e.name; drawAgent(); } }
    else if (e.type === 'session') { if (asKind) post('/api/chat/kind', { chat: e.id, kind: asKind }).then(loadLinks).catch(() => {}); if (here()) { chat.session = e.id; rememberChat(); } rememberMode(e.id, mine.mode); mine.id = e.id; remember(e.id, chat.cwd, mine.title); if (extra.taskKey) markTask(extra.taskKey, { where: 'new', id: e.id }); drawTabs(); }
    else if (e.type === 'commands' && chat.info) chat.info.commands = e.commands;
    // A new chat about a PR or ticket is named after it, not after the skill or first words.
    else if (e.type === 'title') { mine.title = e.title; if (here()) { chat.title = e.title; drawCtx(); } }
    else if (e.type === 'cwd') { if (here()) { chat.cwd = e.cwd; drawCtx(); } segs.push({ type: 'note', text: `Working in ${e.cwd}`, at: e.at }); }
    else if (e.type === 'note') { segs.push({ type: 'note', text: e.text, at: e.at }); if (/^(GitHub|Jira):/.test(e.text)) setTimeout(drawChanges, 300); }
    if (e.type === 'done' || e.type === 'error') { ended = true; setTimeout(drawOutputs, 500); }
    if (e.type === 'done') sawTurn(mine.id || chat.session, e.turnNo);
  };
  let ended = false;
  const ctrl = new AbortController();
  // This turn's chat; a new one gets Copilot's own id once it starts.
  const mine = { id: chat.session, title: chat.turns ? null : firstLine, mode: pickerMode() };
  rememberMode(chat.session, mine.mode);
  const view = chat.view;
  const here = () => chat.session === mine.id && chat.view === view;
  let halted = false;
  chat.stop = () => ctrl.abort(); // stop watching (switching chats); the turn goes on
  setStale(null); // your turn is live now, whatever the check for news says
  chat.halt = () => { halted = true; haltTurn(mine.id); };
  sendLabel();
  drawCtx();
  try {
    const res = await fetchWithToken('/api/chat', { method: 'POST', signal: ctrl.signal,
      body: JSON.stringify(messageBody(text, { newTask: extra.newTask, attachments, files, refs })) });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
    const reader = res.body.getReader(), dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const l of lines) if (l.trim()) { try { apply(JSON.parse(l)); } catch {} }
      draw();
    }
    const last = segs.at(-1);
    if (last?.type === 'text') last.text = last.text.trimEnd();
    if (!ended) segs.push({ type: 'error', message: `Interrupted: ${agentNow()} stopped before finishing (was Clearsky restarted?). Send a message to carry on in this session.` });
    if (here()) chat.turns++;
  } catch (e) {
    segs.push({ type: 'error', message: e.name !== 'AbortError' ? e.message : halted ? 'Stopped.' : 'Stopped watching; it goes on in the background.' });
    if (e.name === 'AbortError' && here()) chat.turns++;
  } finally {
    if (here()) rememberChat();
    setTimeout(loadLinks, 500);
    if (!segs.length) segs.push({ type: 'error', message: 'No answer.' });
    ended = true; // however it ended: no "last activity" line on it any more
    // Steps still open when a turn is stopped didn't finish: say so instead of "pending".
    if (halted || segs.some((g) => g.type === 'error')) for (const g of segs) if (g.type === 'tool' && !['completed', 'failed'].includes(g.status)) g.status = 'stopped';
    // Switched to another chat meanwhile: that one owns the panel now.
    if (!here()) return;
    draw();
    chat.stop = chat.halt = null;
    sendLabel();
    chatSub();
    sendQueued();
  }
}

// Stop a turn on purpose (the Stop button), here or one that went on in the background.
async function haltTurn(id) {
  const turn = chat.stop; // only this turn: a message sent meanwhile is a new one, and goes on
  try { await post('/api/chat/stop', { chat: id }); } catch {}
  setTimeout(() => { if (chat.session === id && chat.stop === turn && turn) turn(); }, 3000);
}

// Back on a chat that is still busy: show its open questions and follow it to the end of the
// turn, then reload it so the whole answer is there.
async function attachLive(id) {
  const out = addMsg('cp', '<span class="typing">Still working</span>');
  const segs = [];
  out.segs = segs;
  const draw = () => { const stick = logAtBottom(); out.innerHTML = renderAnswer(segs, !done) || '<span class="typing">Still working</span>'; followLog(stick); drawCtx(); };
  const ctrl = new AbortController();
  const view = chat.view;
  chat.stop = () => ctrl.abort();
  chat.halt = () => haltTurn(id);
  sendLabel();
  drawCtx();
  let done = false;
  try {
    const res = await fetch(`/api/chat/sessions/${encodeURIComponent(id)}/live`, { signal: ctrl.signal });
    const reader = res.body.getReader(), dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done: end } = await reader.read();
      if (end) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const l of lines) {
        let e; try { e = JSON.parse(l); } catch { continue; }
        const last = segs.at(-1);
        e.at ||= Date.now(); segs.moved = e.at;
        if (e.type === 'text' || e.type === 'thought') { if (last?.type === e.type) last.text += e.text; else segs.push({ type: e.type, text: e.text, at: e.at }); }
        else if (e.type === 'image') segs.push(e);
        else if (e.type === 'tool') toolEvent(segs, e);
        else if (e.type === 'plan') planEvent(segs, e);
        else if (e.type === 'permission' || e.type === 'error') segs.push(e);
        else if (e.type === 'permission-done') { const g = segs.find((x) => x.type === 'permission' && x.id === e.id); if (g && !g.answered) g.answered = e.expired ? e.note || 'Not answered before the turn ended' : 'Answered'; }
        else if (e.type === 'note') { segs.push({ type: 'note', text: e.text, at: e.at }); if (/^(GitHub|Jira):/.test(e.text)) setTimeout(drawChanges, 300); }
        else if (e.type === 'done') { done = true; sawTurn(id, e.turnNo); }
      }
      draw();
    }
  } catch { /* switched away */ }
  // Left for another chat: that one owns the panel now (reopening this one here was what
  // pulled you back to a busy chat).
  if (chat.view !== view || chat.session !== id) return;
  done = true;
  draw();
  chat.stop = chat.halt = null;
  sendLabel();
  if (sendQueued()) return;
  if (done) openSession(id, chat.cwd); else chatSub();
}

// A step or thinking you unfolded stays unfolded while the answer is drawn again (each update redraws it).
$('#chat-log').addEventListener('toggle', (e) => {
  const d = e.target, seg = d.dataset?.fold != null && d.closest('.msg')?.segs?.[Number(d.dataset.fold)];
  if (seg) seg.open = d.open;
}, true);

// Approve or deny a step Copilot asked about (Ask mode).
$('#chat-log').addEventListener('click', async (e) => {
  const rb = e.target.closest('[data-remember]');
  if (rb) { rememberClick(rb); return; }
  const tb = e.target.closest('[data-task]');
  if (tb) { newTaskClick(tb, e.shiftKey); return; }
  const ch = e.target.closest('[data-choice]');
  if (ch && !chat.stop) {
    ch.closest('.choices').querySelectorAll('button').forEach((x) => { x.disabled = true; x.classList.toggle('picked', x === ch); });
    send(ch.dataset.choice);
    return;
  }
  if (e.target.closest('[data-nudge]') && !chat.stop) { send('Try again.'); return; }
  const b = e.target.closest('[data-perm]');
  if (!b) return;
  const msg = b.closest('.msg'), seg = msg?.segs?.find((g) => g.type === 'permission' && g.id === b.dataset.perm);
  if (seg) seg.answered = b.dataset.name;
  b.closest('.perm-b').innerHTML = `<span class="perm-done">${esc(b.dataset.name)}</span>`;
  drawCtx();
  try { await post('/api/chat/permission', { chat: chat.session, id: b.dataset.perm, option: b.dataset.option, values: seg?.fields ? permValues(seg) : undefined }); }
  catch (err) { if (seg) seg.answered = `Couldn't send: ${err.message}`; }
});

// The chat is a view of its own (#copilot). With `ready`, the caller has already picked the
// session; otherwise the one you had open last comes back.
function openChat(open = true, ready = false) {
  if (!open) return back();
  if (location.hash !== '#copilot') { openChatSkip = ready; location.hash = '#copilot'; } else showChat(ready);
}
function showChat(ready) {
  if (!chat.session && !ready) {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(CUR_KEY) || 'null'); } catch {}
    if (saved?.id) openSession(saved.id, saved.cwd); else newChat();
  }
  if (!chat.info) loadAgentInfo();
  drawCtx();
  if (histNext) { histNext = false; showHistory(true); } else setTimeout(() => $('#chat-text').focus(), 0);
}
// The chat view with its History open, from anywhere (the menu's Chats header).
let histNext = false;
function openHistory() { histNext = true; openChat(true); }

// ---------------------------------------------------------------- theme

function setTheme(t) {
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
  try { localStorage.setItem('clearsky.theme', t === 'auto' ? '' : t); } catch {}
  // One button that goes Auto → Light → Dark; it shows the one in use.
  const cur = t === 'light' || t === 'dark' ? t : 'auto', b = $('#theme');
  b.dataset.theme = cur;
  b.innerHTML = icon({ auto: 'contrast', light: 'sun', dark: 'moon' }[cur], 15);
  b.title = `Theme: ${{ auto: 'follows the system', light: 'light', dark: 'dark' }[cur]} (click to change)`;
}
$('#theme').onclick = () => setTheme({ auto: 'light', light: 'dark', dark: 'auto' }[$('#theme').dataset.theme || 'auto']);
setTheme(document.documentElement.dataset.theme || 'auto');

// ---------------------------------------------------------------- talk

// Click to talk (web/js/12-talk.js): what you say lands in the message box; you still press Send.
if (Speech) {
  $('#chat-mic').hidden = false;
  $('#chat-mic').onclick = () => talkInto($('#chat-text'), $('#chat-mic'), (why) => addMsg('cp', `<div class="err">Talk: ${esc(why)}</div>`));
}
$('#chat-new').onclick = newChat;
$('#chat-hist-btn').onclick = () => showHistory();
$('#hist-q').addEventListener('input', drawSessions);
$('#hist-here').addEventListener('change', drawSessions);
$('#hist-refresh').onclick = () => loadSessions(true);
$('#hist-list').addEventListener('click', (e) => { const b = e.target.closest('[data-sid]'); if (b) openSession(b.dataset.sid, b.dataset.cwd); });
$('#cp-ref-add').onclick = openRefPick;
$('#cp-refs').addEventListener('click', (e) => { const i = e.target.closest('[data-unref]')?.dataset.unref; if (i != null) { chat.refs.splice(+i, 1); drawRefs(); } });
document.addEventListener('mousedown', (e) => { if (!e.target.closest('.ref-pick, #cp-ref-add')) closeRefPick(); });
for (const id of ['#cp-model', '#cp-effort', '#cp-perm']) $(id).addEventListener('change', saveCp);
// A new chat's agent: kept for the next new chat too, and its models and efforts shown.
$('#cp-agent').addEventListener('change', () => { $('#cp-agent').dataset.pick = $('#cp-agent').value; drawAgent(); });
$('#chat-form').onsubmit = async (e) => {
  e.preventDefault();
  autoFixLast($('#chat-text'));
  const t = $('#chat-text').value;
  // While Copilot works, a message waits for the turn to end; an empty box means Stop.
  // A pasted picture with nothing typed is a message to send, not Stop.
  const has = t.trim() || chat.files.length;
  if (chat.stop && !has) return chat.halt ? chat.halt() : chat.stop();
  if (!has) return;
  const now = e.submitter?.dataset.now != null || forceNext;
  forceNext = false;
  // A file still uploading (a screenshot pasted just before Enter): wait for it, with the text
  // kept in the box until then. Clearing the box first and then refusing to send lost the message.
  const uploading = chat.files.filter((f) => !f.path).map((f) => f.ready);
  if (uploading.length) {
    $('#chat-sub').textContent = 'Sending once your files are uploaded…';
    const view = chat.view;
    await Promise.all(uploading);
    chatSub();
    if (chat.view !== view || $('#chat-text').value !== t) return; // you moved on: it stays in the box
  }
  $('#chat-text').value = '';
  if (chat.stop) queueMessage(t, now);
  else send(t);
  sendLabel();
};
// A message typed while the agent works waits for its turn to end, with the files it was sent with.
function queueMessage(t, now = false) {
  const files = chat.files;
  chat.files = [];
  drawRefs();
  const shown = files.length ? `<span class="refs-sent">${icon('clip', 13)} ${files.map((f) => esc(f.name)).join(', ')}</span>` : '';
  const el = addMsg('me', `${shown}${esc(t)}<span class="queued">Sends when ${agentNow()} is done · <button type="button" class="linkish" data-now>Send now</button> · <button type="button" class="linkish" data-unqueue title="Take it back; its text goes back in the box">Cancel</button></span>`);
  el.classList.add('is-queued');
  const q = { text: t, files, el };
  chat.queued.push(q);
  if (now) sendNow(q);
}
// Send now (Ctrl+Enter, or the button on a waiting message): stop what Copilot is doing and send
// this next. If Copilot doesn't stop within a few seconds (a step that hangs), its process is
// restarted on the same conversation, as with Restart, and the message goes to that.
let forceNext = false;
function sendNow(q) {
  if (!chat.stop) return;
  chat.queued = [q, ...chat.queued.filter((x) => x !== q)];
  q.el.querySelector('.queued').textContent = `Sending now: stopping what ${agentNow()} is doing`;
  const id = chat.session;
  (chat.halt || chat.stop)();
  setTimeout(async () => {
    if (chat.session !== id || !chat.stop || chat.queued[0] !== q) return;
    q.el.querySelector('.queued').textContent = `Sending now: ${agentNow()} didn\'t stop, restarting it on this conversation`;
    await post('/api/chat/close', { chat: id, restart: true }).catch(() => {});
    chat.stop?.();
  }, 8000);
}
// Cancel a waiting message: it's dropped, and its text goes back in the box to change or send later.
$('#chat-log').addEventListener('click', (e) => {
  if (!e.target.closest('[data-unqueue]')) return;
  const q = chat.queued.find((x) => x.el.contains(e.target));
  if (q) unqueue(q);
});
// (A "Send now" already stopping Copilot carries on stopping; the message just isn't sent.)
function unqueue(q) {
  chat.queued = chat.queued.filter((x) => x !== q);
  q.el.remove();
  if (q.files?.length) { chat.files = [...q.files, ...chat.files]; drawRefs(); }
  const box = $('#chat-text');
  box.value = box.value.trim() ? `${box.value}\n${q.text}` : q.text;
  box.focus();
  sendLabel();
}
// ↑ in an empty box takes the last waiting message back, to change it.
$('#chat-text').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowUp' && !e.target.value && chat.queued.length) { e.preventDefault(); unqueue(chat.queued.at(-1)); }
});
$('#chat-log').addEventListener('click', (e) => {
  if (e.target.closest('[data-now]') == null) return;
  const q = chat.queued.find((x) => x.el.contains(e.target));
  if (q) sendNow(q);
});
// The button says what Enter will do.
const SEND_ICONS = {
  send: '<path d="M2.5 2.75 14 8 2.5 13.25 4.25 8zM4.25 8H9"/>',
  queue: '<path d="M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13.5h10"/>',
  stop: '<rect x="1" y="1" width="14" height="14" rx="2"/>',
};
function sendLabel() {
  const st = !chat.stop ? 'send' : $('#chat-text').value.trim() || chat.files.length ? 'queue' : 'stop', b = $('#chat-send');
  if (b.dataset.state === st) return;
  b.dataset.state = st;
  b.innerHTML = `<svg viewBox="0 0 16 16">${SEND_ICONS[st]}</svg>`;
  const t = { send: 'Send (Enter)', queue: `Queue: sends when ${agentNow()} is done (Enter; Ctrl+Enter stops ${agentNow()} and sends now)`, stop: `Stop ${agentNow()}` }[st];
  b.title = t; b.setAttribute('aria-label', t.replace(/ \(.*/, ''));
}
$('#chat-text').addEventListener('input', sendLabel);
// Typing @ (at the start or after a space) opens the PR/ticket picker instead.
$('#chat-text').addEventListener('input', (e) => {
  const ta = e.target, i = ta.selectionStart;
  if (e.data !== '@' || ta.value[i - 1] !== '@' || (i > 1 && !/\s/.test(ta.value[i - 2]))) return;
  ta.value = ta.value.slice(0, i - 1) + ta.value.slice(i);
  ta.setSelectionRange(i - 1, i - 1);
  openRefPick();
});
// After a turn: send the next message you typed meanwhile. True if it did.
function sendQueued() {
  const next = chat.queued.shift();
  if (!next) return false;
  next.el.remove();
  send(next.text, { files: next.files });
  return true;
}
// "/" at the start of the message opens a menu of skills and a few panel commands.
const SLASH = [
  { name: 'new', description: 'Start a new chat', run: () => newChat() },
  { name: 'history', description: `Your ${agentNow()} sessions`, run: () => showHistory(true) },
  { name: 'ref', description: 'Attach a PR, ticket or file', run: () => openRefPick() },
  { name: 'rewind', description: 'Put the files back as they were before one of your messages ', run: () => openRewind() },
];
let slash = null;
function slashItems() {
  const q = $('#chat-text').value.match(/^\/([\w-]*)$/)?.[1];
  if (q == null) return null;
  const skills = (chat.info?.skills || []).map((sk) => ({ ...sk, skill: true }));
  // In Ask mode Copilot runs slash commands itself, so offer everything it listed.
  const names = new Set(skills.map((x) => x.name));
  const cmds = (chat.info?.commands || []).filter((c) => !names.has(c.name)).map((c) => ({ ...c, skill: true, kind: 'command' }));
  return [...skills, ...cmds, ...SLASH].filter((x) => x.name.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => b.name.toLowerCase().startsWith(q.toLowerCase()) - a.name.toLowerCase().startsWith(q.toLowerCase()));
}
function drawSlash() {
  const items = slashItems();
  $('#cp-refs .slash')?.remove();
  if (!items) { slash = null; return; }
  slash = { items, on: Math.min(slash?.on || 0, Math.max(items.length - 1, 0)) };
  const box = document.createElement('div');
  box.className = 'ref-pick slash';
  box.innerHTML = `<ul>${items.map((x, i) => `<li data-si="${i}" class="${i === slash.on ? 'on' : ''}"><code>/${esc(x.name)}</code>${esc(x.description || '')}<small>${x.kind || (x.skill ? 'skill' : '')}</small></li>`).join('')
    || '<li class="none">No skill or command matches.</li>'}</ul>`;
  $('#cp-refs').append(box);
}
function pickSlash(i) {
  const x = slash?.items[i];
  if (!x) return;
  const ta = $('#chat-text');
  ta.value = x.skill ? `/${x.name} ` : '';
  $('#cp-refs .slash')?.remove();
  slash = null;
  if (x.run) x.run(); else ta.focus();
}
// Click the chat's title to rename it; Enter saves, Esc cancels.
$('#chat-title').addEventListener('click', () => {
  const h = $('#chat-title');
  if (!chat.session || !chat.turns || h.querySelector('input')) return;
  const input = Object.assign(document.createElement('input'), { value: chat.title || '', className: 'rename', maxLength: 120 });
  input.setAttribute('aria-label', 'Chat name');
  h.replaceChildren(input);
  input.focus(); input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const v = input.value.trim();
    h.textContent = (save && v) || chat.title || `${agentNow()} session`;
    if (save && v && v !== chat.title) {
      chat.title = v;
      rememberChat();
      await post('/api/chat/rename', { id: chat.session, title: v }).catch(() => {});
      loadLinks();
    }
    drawCtx();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
});
// /commands go to Copilot as typed; without its command list, skills are asked for in words.
function skillPrompt(text) {
  if (chat.info?.commands) return text;
  const m = text.match(/^\/([\w-]+)(?:\s+([\s\S]*))?$/);
  const sk = m && (chat.info?.skills || []).find((x) => x.name === m[1]);
  return sk ? `Use the ${sk.name} skill.${m[2] ? ` ${m[2]}` : ''}` : text;
}
$('#chat-text').addEventListener('input', drawSlash);
$('#chat-text').addEventListener('blur', () => setTimeout(() => { $('#cp-refs .slash')?.remove(); slash = null; }, 150));
$('#cp-refs').addEventListener('mousedown', (e) => { const li = e.target.closest('[data-si]'); if (li) { e.preventDefault(); pickSlash(+li.dataset.si); } });
$('#chat-text').addEventListener('keydown', (e) => {
  if (slash?.items.length) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { slash.on = (slash.on + (e.key === 'ArrowDown' ? 1 : -1) + slash.items.length) % slash.items.length; drawSlash(); e.preventDefault(); return; }
    if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') { e.preventDefault(); pickSlash(slash.on); return; }
    if (e.key === 'Escape') { $('#cp-refs .slash')?.remove(); slash = null; e.stopPropagation(); return; }
  }
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) { e.preventDefault(); forceNext = !!chat.stop; $('#chat-form').requestSubmit(); return; }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('#chat-form').requestSubmit(); }
});
$('#cp-skills').addEventListener('click', (e) => {
  const name = e.target.closest('[data-skill]')?.dataset.skill;
  if (!name) return;
  const ta = $('#chat-text');
  ta.value = `/${name} ${ta.value.replace(/^\/[\w-]*\s*/, '')}`.trimEnd() + ' ';
  ta.focus();
});

// Restart: this chat's Copilot stops; the next message starts it again on the same conversation.
$('#cp-restart').onclick = async () => {
  if (chat.stop && !confirm(`${agentNow()} is working in this chat. Stop it and restart?`)) return;
  const id = chat.session;
  if (chat.stop) chat.stop();
  await post('/api/chat/close', { chat: id, restart: true }).catch(() => {});
  addMsg('cp', `<div class="tool"><span>${icon('refresh', 13)}</span>${agentNow()} restarted. Your next message continues this conversation.</div>`);
  drawInfo(true);
};
// Close: stop it and leave the chat; it stays in History.
$('#cp-close').onclick = async () => {
  if (chat.stop && !confirm(`${agentNow()} is working in this chat. Stop it and close the chat?`)) return;
  const id = chat.session;
  if (chat.stop) chat.stop();
  await post('/api/chat/close', { chat: id }).catch(() => {});
  recentChats = recentChats.filter((r) => r.id !== id); saveRecent();
  cpLinks.live = (cpLinks.live || []).filter((x) => x.id !== id);
  newChat();
  location.hash = '';
  setTimeout(loadLinks, 1500); // once its Copilot has exited
};

// ---------------------------------------------------------------- the side pane's tabs

// A tab shows when its part has something in it; the one you picked is kept per device.
let cpTab = (() => { try { return localStorage.getItem('clearsky.cp.tab') || 'about'; } catch { return 'about'; } })();
function syncTabs() {
  const panes = [...document.querySelectorAll('.cp-pane')];
  const has = (p) => [...p.children].some((c) => !c.hidden);
  const set = (el, hide) => { if (el.hidden !== hide) el.hidden = hide; }; // only real changes, so the observer below settles
  for (const b of document.querySelectorAll('#cp-tabs [data-pane]')) set(b, !has(panes.find((p) => p.dataset.pane === b.dataset.pane)));
  const shown = [...document.querySelectorAll('#cp-tabs [data-pane]:not([hidden])')].map((b) => b.dataset.pane);
  const cur = shown.includes(cpTab) ? cpTab : shown[0];
  for (const p of panes) set(p, p.dataset.pane !== cur);
  for (const b of document.querySelectorAll('#cp-tabs [data-pane]')) b.setAttribute('aria-selected', String(b.dataset.pane === cur));
  // Outputs says how many there are.
  const n = document.querySelectorAll('#cp-out li').length, ob = $('#cp-tabs [data-pane="out"]');
  const label = `Outputs${n ? ` <b>${n}</b>` : ''}`;
  if (ob.innerHTML !== label) ob.innerHTML = label;
}
$('#cp-tabs').onclick = (e) => {
  const b = e.target.closest('[data-pane]');
  if (!b) return;
  cpTab = b.dataset.pane;
  try { localStorage.setItem('clearsky.cp.tab', cpTab); } catch {}
  syncTabs();
};
let tabsQueued = false;
const tabsWatch = new MutationObserver(() => { if (!tabsQueued) { tabsQueued = true; queueMicrotask(() => { tabsQueued = false; syncTabs(); }); } });
for (const p of document.querySelectorAll('.cp-pane')) tabsWatch.observe(p, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden'] });
syncTabs();

// The side pane in the main column: its tabs take the whole width, and Conversation (or Esc)
// goes back. On a narrow screen, where there is no side pane, Details in the header does the same.
function cpWide(on) {
  const w = $('.cpw');
  if (w.classList.contains('wide') === on) return;
  w.classList.toggle('wide', on);
  const b = $('#cp-wide');
  b.innerHTML = icon(on ? 'collapse' : 'expand', 14);
  b.title = on ? 'Back beside the conversation (Alt+D)' : 'Show in the main column (Alt+D)';
  b.setAttribute('aria-label', on ? 'Back beside the conversation' : 'Show in the main column');
  b.setAttribute('aria-pressed', String(on));
  $('#cp-details').setAttribute('aria-pressed', String(on));
  if (on) $('.cp-side').scrollTop = 0;
  else $('#chat-text').focus({ preventScroll: true });
}
const cpIsWide = () => $('.cpw').classList.contains('wide');
$('#cp-wide').onclick = () => cpWide(!cpIsWide());
$('#cp-conv').onclick = () => cpWide(false);
$('#cp-details').onclick = () => cpWide(!cpIsWide());
document.addEventListener('keydown', (e) => {
  if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyD' && !$('#chat').hidden) { e.preventDefault(); cpWide(!cpIsWide()); }
});

// A "Copy line" button: copies its text (the credits line, say), ready to paste.
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-copy-text]');
  if (!b) return;
  try { await navigator.clipboard.writeText(b.dataset.copyText); b.textContent = 'Copied'; } catch { b.textContent = 'Select and copy'; }
  setTimeout(() => { b.textContent = 'Copy line'; }, 1500);
});

// Copy icons: on a code block (its code), a table (as a table for Sheets, Jira or Docs, with
// tab-separated text for plain pastes) and a whole answer (its Markdown, and formatted).
async function copyRich(html, text) {
  try {
    if (window.ClipboardItem && html) await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([html], { type: 'text/html' }), 'text/plain': new Blob([text], { type: 'text/plain' }) })]);
    else await navigator.clipboard.writeText(text);
    return true;
  } catch { try { await navigator.clipboard.writeText(text); return true; } catch { return false; } }
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-copy-block], [data-copy-answer]');
  if (!b) return;
  e.preventDefault();
  let ok;
  if (b.dataset.copyAnswer != null) {
    const msg = b.closest('.msg');
    const text = (msg?.segs || []).filter((g) => g.type === 'text').map((g) => g.text).join('\n\n').trim();
    const html = [...(msg?.querySelectorAll(':scope > .txt') || [])].map((x) => x.innerHTML).join('');
    ok = await copyRich(html.replace(/<button[^>]*class="b-copy[^"]*"[^>]*>[\s\S]*?<\/button>/g, ''), text);
  } else {
    const box = b.parentElement, table = box.querySelector('table');
    if (table) {
      const tsv = [...table.rows].map((r) => [...r.cells].map((c) => c.innerText.replace(/\s+/g, ' ').trim()).join('\t')).join('\n');
      ok = await copyRich(table.outerHTML, tsv);
    } else ok = await copyRich(null, box.querySelector('code')?.textContent || '');
  }
  b.innerHTML = icon(ok ? 'check' : 'copy', 13);
  b.title = ok ? 'Copied' : 'Select and copy';
  setTimeout(() => { b.innerHTML = icon('copy', 13); b.title = 'Copy'; }, 1500);
});

// Add a folder to the chat on screen, or take one off (its side panel).
document.addEventListener('submit', async (e) => {
  const f = e.target.closest('[data-folder-form]');
  if (!f) return;
  e.preventDefault();
  const input = f.elements.f, path = input.value.trim();
  if (!path) return input.focus();
  try {
    await post('/api/chat/folders', { chat: chat.session, add: path });
    input.value = '';
    $('#chat-sub').textContent = `Added ${path}: it applies from your next message.`;
  } catch (err) { input.setCustomValidity(err.message); input.reportValidity(); setTimeout(() => input.setCustomValidity(''), 4000); return; }
  drawInfo(true);
});
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-folder-off]');
  if (!b) return;
  try { await post('/api/chat/folders', { chat: chat.session, remove: b.dataset.folderOff }); } catch {}
  drawInfo(true);
});

// A card's field changed (a new ticket's project or fix version): keep it, and draw the card again
// (another project has other versions, or none).
$('#chat-log').addEventListener('change', (e) => {
  const s = e.target.closest('[data-perm-field]');
  if (!s) return;
  const card = s.closest('.perm'), seg = s.closest('.msg')?.segs?.find((g) => g.type === 'permission' && g.id === s.dataset.permOf);
  if (!seg || !card) return;
  const v = permValues(seg);
  v[s.dataset.permField] = s.value;
  for (const f of seg.fields) if (f.by === s.dataset.permField && !permChoices(seg, f).some((o) => o.value === v[f.name])) v[f.name] = f.value ?? null;
  card.outerHTML = renderAnswer([seg]);
});

// ---------------------------------------------------------------- rewind
// /rewind: put this chat's files back to how they were before
// one of your messages. Clearsky saves the folder before each message you send (lib/checkpoints.mjs);
// git's commits and branches aren't touched, and the agent is told with your next message.
async function openRewind() {
  if (!chat.session || !chat.turns) { $('#chat-sub').textContent = 'Nothing to rewind yet: send a message first.'; return; }
  $('#chat-log .rewind:not(.done)')?.closest('.msg')?.remove();
  const el = addMsg('cp', '<div class="rewind"><div class="rewind-t">Rewind</div><p class="rewind-n">Looking for checkpoints…</p></div>');
  let d;
  try { d = await getJson(`/api/chat/checkpoints?chat=${encodeURIComponent(chat.session)}`); } catch (e) { el.querySelector('.rewind-n').textContent = e.message; return; }
  el.querySelector('.rewind').outerHTML = rewindCard(d);
  logToBottom();
}
function rewindCard(d) {
  const list = d.checkpoints || [];
  const files = (n) => (n == null ? '' : n === 0 ? 'no changes since' : `${n} file${n === 1 ? '' : 's'} changed since`);
  return `<div class="rewind"><div class="rewind-t">${icon('history', 14)}Rewind<small>Puts the files back as they were before that message. Commits, branches and pushes stay as they are.</small></div>
    ${d.busy ? `<p class="rewind-n">${esc(agentNow())} is working. Stop it first, then rewind.</p>` : ''}
    ${list.length ? `<ul>${list.map((c) => `<li class="k-${esc(c.kind)}"><div><b>${esc(c.kind === 'rewind' ? c.text : `“${c.text || '(no text)'}”`)}</b>
      <small>${stamp(Date.parse(c.at))}${esc([c.kind === 'rewind' ? 'undoes that rewind' : 'before this message', files(c.files), tilde(c.root)].filter(Boolean).join(' · '))}</small></div>
      <span class="rewind-b">${c.files === 0 ? '' : `<button type="button" data-rewind="${esc(c.id)}"${d.busy ? ' disabled' : ''}>Put files back</button>`}${c.kind === 'message' ? `<button type="button" data-rewind="${esc(c.id)}" data-edit="${esc(c.text)}"${d.busy ? ' disabled' : ''} title="Put the files back and the message in the box, to change and send again">…and edit message</button>` : ''}</span></li>`).join('')}</ul>`
      : '<p class="rewind-n">No checkpoints for this chat yet. Clearsky saves one before each message you send in a git repo.</p>'}
    <div class="rewind-x"><button type="button" data-rewind-close>Close</button></div></div>`;
}
$('#chat-log').addEventListener('click', async (e) => {
  if (e.target.closest('[data-rewind-close]')) { e.target.closest('.msg')?.remove(); return; }
  const b = e.target.closest('[data-rewind]');
  if (!b) return;
  const card = b.closest('.rewind');
  card.querySelectorAll('button').forEach((x) => { x.disabled = true; });
  try {
    const r = await post('/api/chat/rewind', { chat: chat.session, id: b.dataset.rewind });
    const n = r.changed.length;
    card.classList.add('done');
    card.innerHTML = `<div class="rewind-t">${icon('history', 14)}Rewound<small>${esc(tilde(r.root))}</small></div>
      <p class="rewind-n">${n ? `Put back ${n} file${n === 1 ? '' : 's'}: ${esc(r.changed.slice(0, 8).join(', '))}${n > 8 ? ', …' : ''}.` : 'The files were already like that.'} ${esc(agentNow())} hears of it with your next message.</p>
      <div class="rewind-x"><button type="button" data-rewind="${esc(r.undo)}">Undo</button></div>`;
    if (b.dataset.edit != null) { const ta = $('#chat-text'); ta.value = b.dataset.edit; ta.focus(); ta.dispatchEvent(new Event('input')); }
    setTimeout(drawOutputs, 300);
  } catch (err) {
    card.querySelectorAll('button').forEach((x) => { x.disabled = false; });
    let m = card.querySelector('.rewind-e');
    if (!m) { m = Object.assign(document.createElement('p'), { className: 'rewind-n rewind-e' }); card.append(m); }
    m.textContent = err.message;
  }
});
$('#chat-rewind').onclick = () => openRewind();
