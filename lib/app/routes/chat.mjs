// Routes for chats: starting and stopping a turn, answering its questions, its folders, files,
// jobs and VM, the list of chats, memory and hand-offs.
import { namedTickets as namedTicketsIn } from '../../review-loop.mjs';
import { writeFileSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import * as localState from '../../state.mjs';
import * as copilot from '../../copilot.mjs';
import { sessionUsage } from '../../copilot-events.mjs';
import { branchesFor } from '../../branches.mjs';
import { vmSupport, vmsLoad, validHostname, loopbackName } from '../../vm.mjs';
import { openAs } from '../../browser.mjs';
import { spawn } from 'node:child_process';
import { pruneMirror } from '../../registry-mirror.mjs';
import { jobView, tailOf } from '../../jobs.mjs';
import { logWrite, readWrites } from '../../agent-log.mjs';
import { checkFolder } from '../../chat-folders.mjs';
import { checkFileRef, findFiles, fileRefLine } from '../../file-refs.mjs';
import * as memory from '../../memory.mjs';
import * as checkpoints from '../../checkpoints.mjs';
import { allCreditRecords, creditTotals, costRates, costOf, liveRate } from '../../credit-usage.mjs';
import { disclosureLine } from '../../disclosure.mjs';
import { buildMap } from '../../map.mjs';
import { isDemo } from '../../demo.mjs';
import { NEW_TASK_HINT, cleanNewTask, newTaskPrompt, WORKTREE_ADVICE, WORKTREE_MADE } from '../../new-task.mjs';
import { untilde } from '../../util.mjs';
import { chatWorktree, worktreesOn } from '../../worktrees.mjs';
import { AGENTS, modelAllowed } from '../../agents.mjs';
import { readHandoffs, saveHandoffs, addHandoff, updateHandoff } from '../../handoff.mjs';
import { srtInstalled } from '../../doctor.mjs';
import { stateFile, agentLogFile, agentFilesFile, list, backend, tracker, config } from '../config.mjs';
import { jiraModule } from '../services.mjs';
import { sessionAgent, chatCwd, agentInfo, agentTmp, acpChats, folderNotes, chatFolders, chatReadRoots, chatRepos, tildeHome, sessionsCache, forgetSessions, codeDirs, findCheckout, worktreeFor, prBranch, isDir, agentFolders, defaultPermission, containerPermission } from '../chat-env.mjs';
import { CONTEXT_INTRO, UPDATE_INTRO, PR_HINT, trackerHints, CHOICES_HINT, memoryHint, foldersHint, sandboxHintFor, MSG_MARK, REFS_INTRO, referenceText, validRefs, dashboardContext } from '../chat-hints.mjs';
import { vmsOverview, IMAGE_CACHE_DIR, imageCacheView, chatVm, parkVm } from '../chat-builds.mjs';
import { moveTask, probeModels, agentCommands, hintOwed, stopAgent, jobs, watchdog, readFx, chatCredits, acpTurn, attachChat, conversationStamp, conversationNow, conversationCurrent, keepConversation } from '../chat.mjs';
import { agentSessions, ticketPr, itemSessionName, chatLinks, refKey, chatHistory, cachedHistories, chatRows } from '../chat-sessions.mjs';
import { tasksFor, taskDetail, chatKind, moveTicket, knownStatuses, statusFlow, columnsFor } from '../tasks.mjs';
import { STAGES, MOVES, STAGE_IDS } from '../../tasks.mjs';
import { openCards } from '../../chat-cards.mjs';
import { safeName, isStaged, keepAttachment, chatFile, chatDoc, fileDiff, chatOutputs, changeDiff } from '../chat-outputs.mjs';
import { handoffFile, handoffs } from '../handoffs.mjs';
import { scheduleFile, schedules } from '../schedules.mjs';
import { readSchedules, saveSchedules, cleanSchedule, addSchedule, updateSchedule, nextRun, whenText, countsFrom } from '../../schedules.mjs';
import { runs } from '../ledger.mjs';
import { checksOffered, needsApproval, waitsForApproval, approve } from '../watches.mjs';
import { cleanWatch } from '../../watches.mjs';
import { pausedAt, setPaused, stopUnattended } from '../unattended.mjs';
import { newSecret } from '../../webhooks.mjs';
import { accessConfig } from '../../access.mjs';
import { readJson, sendFile, json, NEXT } from '../http.mjs';

// Changes: POST only, and the server has checked the page's token before it asks here.
export async function post({ req, res, url }) {
  // End a chat's Copilot. Its conversation stays; the next message resumes it in a new one. Its
  // VM stays up for it (containers and all). `restart` (the chat's Restart, Send now): its
  // background jobs go on too; else (Close) they're stopped.
  if (url.pathname === '/api/chat/close') {
    const { chat, restart } = await readJson(req);
    const c = acpChats.get(String(chat || ''));
    if (c) { stopAgent(String(chat)); if (!restart) jobs.stopChat(String(chat)); watchdog.forget(String(chat)); c.agent.close(); parkVm(String(chat), c); acpChats.delete(String(chat)); }
    return json(res, 200, { closed: !!c });
  }
  // Settings → Agent: ask an installed agent which models it has (it starts a session, no prompt).
  if (url.pathname === '/api/chat/models') {
    const { agent } = await readJson(req);
    if (!AGENTS[agent] || !AGENTS[agent].find()) return json(res, 400, { error: 'that agent isn’t installed here' });
    try { return json(res, 200, await probeModels(agent)); } catch (e) { return json(res, 502, { error: e.message }); }
  }
  // The VMs view's Purge: the image cache emptied (a pull running now still finishes).
  if (url.pathname === '/api/vms/image-cache/purge') {
    if (isDemo()) return json(res, 200, { removed: 0, freed: 0 });
    const r = pruneMirror(IMAGE_CACHE_DIR, { all: true });
    return json(res, 200, { ...r, imageCache: imageCacheView(true) });
  }
  if (url.pathname === '/api/vm/stop') {
    const { chat } = await readJson(req);
    const vm = chatVm(String(chat || ''));
    if (vm && (vm.state !== 'off' || vm.queue?.().position)) { vm.event('Stopped from Clearsky'); vm.stop(); }
    return json(res, 200, { stopped: !!vm });
  }
  // A port a server listens on in a chat's VM, opened on this machine (127.0.0.1 only), or closed.
  if (url.pathname === '/api/vm/open' || url.pathname === '/api/vm/close') {
    const { chat, port, host } = await readJson(req);
    const vm = chatVm(String(chat || ''));
    const n = Number(port);
    if (!vm || !Number.isInteger(n) || n < 1 || n > 65535) return json(res, 400, { error: 'no such VM or port' });
    if (url.pathname === '/api/vm/close') return json(res, 200, { closed: vm.close(n) });
    const name = host ? String(host).trim() : 'localhost';
    if (!validHostname(name)) return json(res, 400, { error: 'not a host name' });
    let u;
    try { u = await vm.open(n, { host: name }); } catch (e) { return json(res, 409, { error: e.message }); }
    // Under a name only this machine knows: a browser window that maps it, else the hosts line.
    if (loopbackName(name)) return json(res, 200, { url: u });
    if (process.env.CLEARSKY_IN_CONTAINER !== '1' && openAs(u, name, { dir: join(homedir(), '.config', 'clearsky', 'vm-browser'), spawn })) return json(res, 200, { url: u, opened: true });
    return json(res, 200, { url: u, hostsLine: `127.0.0.1 ${name}` });
  }
  // A background job stopped from the chat's side panel.
  if (url.pathname === '/api/chat/jobs/stop') {
    const { chat, id } = await readJson(req);
    return json(res, 200, { stopped: jobs.stop(String(id || ''), String(chat || '')) });
  }
  // The watchdog paused (or on again) for one chat.
  if (url.pathname === '/api/chat/watchdog') {
    const { chat, paused } = await readJson(req);
    if (!/^[\w-]{8,64}$/.test(String(chat || ''))) return json(res, 400, { error: 'bad chat' });
    watchdog.pause(String(chat), paused === true);
    return json(res, 200, { watchdog: watchdog.view(String(chat)) });
  }
  // The order of the Tasks board's status columns, as you dragged them.
  if (url.pathname === '/api/tasks/columns') {
    const { order } = await readJson(req);
    if (!Array.isArray(order)) return json(res, 400, { error: 'order must be a list of status names' });
    localState.setBoardColumns(stateFile, order);
    return json(res, 200, { order: localState.boardColumns(stateFile) });
  }
  // Move a task on the board (lib/tasks.mjs MOVES): from the stage the page saw, to another.
  const moveId = url.pathname.match(/^\/api\/tasks\/([\w-]{8,64})\/move$/)?.[1];
  if (moveId) {
    const { from, to, note, skipCheck, phase, status } = await readJson(req);
    // A drop on a column, or a status from the card's menu: the ticket moves (lib/app/tasks.mjs).
    if (phase || status) {
      if (isDemo()) { const r = await (await import('../../../scripts/demo/data.mjs')).moveTicket(moveId, { phase, status }); return r.ok ? json(res, 200, r) : json(res, r.code || 400, { error: r.error }); }
      const info = await agentInfo();
      const row = chatRows(info.available ? await agentSessions(info.bin) : []).find((x) => x.id === moveId);
      const [task] = row ? tasksFor([row], { origins: taskOrigins() }) : [];
      if (!task) return json(res, 404, { error: 'no such task' });
      try {
        const r = await moveTicket(task, { phase: phase ? String(phase) : null, status: status ? String(status).slice(0, 80) : null });
        return r.ok ? json(res, 200, r) : json(res, r.code || 400, { error: r.error });
      } catch (e) { return json(res, 502, { error: e.message }); }
    }
    if (!STAGE_IDS.includes(from) || !(to in MOVES || STAGE_IDS.includes(to))) return json(res, 400, { error: 'from and to must be stages' });
    if (isDemo()) { const r = await (await import('../../../scripts/demo/data.mjs')).move(moveId, { from, to }); return r.ok ? json(res, 200, r) : json(res, r.code || 400, { error: r.error }); }
    const r = await moveTask(moveId, { from, to, note, skipCheck: !!skipCheck });
    return r.ok ? json(res, 200, r) : json(res, r.code || 400, { error: r.error, ...(r.needsOpen && { needsOpen: true }) });
  }
  // Make a chat a task (into the review loop and onto the Tasks board) or a talk.
  if (url.pathname === '/api/chat/kind') {
    const { chat, kind } = await readJson(req);
    if (!/^[\w-]{8,64}$/.test(String(chat || '')) || !['task', 'talk'].includes(kind)) return json(res, 400, { error: 'chat and kind (task or talk) are needed' });
    localState.setChatKind(stateFile, String(chat), kind);
    return json(res, 200, { kind: chatKind(String(chat)) });
  }
  if (url.pathname === '/api/chat/stop') {
    const { chat } = await readJson(req);
    return json(res, 200, { stopped: stopAgent(String(chat || '')) });
  }
  // Your own name for a Copilot session; it wins over the title Copilot gave it.
  // A folder added to (or taken off) one chat, from its side panel. Its Copilot starts again
  // with it on the next message, resuming the same session.
  if (url.pathname === '/api/chat/folders') {
    const { chat: id, add, remove } = await readJson(req);
    if (!/^[\w-]{8,64}$/.test(String(id || ''))) return json(res, 400, { error: 'bad chat' });
    let list = localState.sessionFolders(stateFile)[id] || [];
    if (add) {
      const r = checkFolder(add, homedir());
      if (r.error) return json(res, 400, { error: r.error });
      if (!list.includes(r.path)) {
        list = [...list, r.path];
        folderNotes.set(id, `I added ${r.path.replace(homedir(), '~')} to this chat: you can read and change files there now, and review, vm and outside work there too.`);
      }
    }
    if (remove) list = list.filter((f) => f !== untilde(remove));
    localState.setSessionFolders(stateFile, id, list);
    return json(res, 200, { folders: list.map((f) => f.replace(homedir(), '~')) });
  }
  if (url.pathname === '/api/chat/rename') {
    const { id, title } = await readJson(req);
    if (!/^[\w-]{8,64}$/.test(String(id || '')) || typeof title !== 'string' || !title.trim()) return json(res, 400, { error: 'bad session or title' });
    localState.setSessionName(stateFile, id, title.trim().split('\n')[0]);
    forgetSessions();
    return json(res, 200, { ok: true });
  }
  // Rewind: put a chat's files back to how they were before one of your messages.
  if (url.pathname === '/api/chat/rewind') {
    const { chat, id } = await readJson(req);
    if (!/^[\w-]{8,64}$/.test(String(chat || '')) || !/^[0-9a-f]{12}$/.test(String(id || ''))) return json(res, 400, { error: 'bad chat or checkpoint' });
    if (acpChats.get(chat)?.busy) return json(res, 409, { error: 'The chat is working. Stop it first, then rewind.' });
    try { return json(res, 200, await checkpoints.rewind(chat, id)); } catch (e) { return json(res, 400, { error: e.message.split('\n')[0] }); }
  }
  if (url.pathname === '/api/chat/permission') {
    const { chat, id, option, values } = await readJson(req);
    const waiting = acpChats.get(chat)?.waiting;
    const resolve = waiting?.get(id);
    if (!resolve) return json(res, 404, { error: 'that question has already been answered or expired' });
    waiting.delete(id);
    // What you picked in a card's fields (a new ticket's project and fix version): short strings only.
    const picked = values && typeof values === 'object' && !Array.isArray(values)
      ? Object.fromEntries(Object.entries(values).filter(([k, v]) => /^\w{1,32}$/.test(k) && typeof v === 'string' && v.length <= 200).slice(0, 8)) : undefined;
    resolve(option ? { outcome: 'selected', optionId: String(option), ...(picked ? { values: picked } : {}) } : { outcome: 'cancelled' });
    return json(res, 200, { ok: true });
  }
  // A file you drop on the chat: kept where the chat can read it, named in your next message.
  if (url.pathname === '/api/chat/attach') {
    const name = safeName(url.searchParams.get('name') || 'file');
    const chunks = []; let size = 0;
    for await (const ch of req) { size += ch.length; if (size > 25 * 1024 * 1024) return json(res, 413, { error: 'at most 25 MB' }); chunks.push(ch); }
    const dir = join(agentTmp(), 'attachments', randomBytes(6).toString('hex'));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, name);
    writeFileSync(path, Buffer.concat(chunks), { mode: 0o600 });
    return json(res, 200, { path, name, size });
  }
  if (url.pathname === '/api/chat') {
    const body = await readJson(req);
    const info = await agentInfo();
    if (!info.available) return json(res, 400, { error: 'GitHub Copilot CLI not found; install it or set COPILOT_BIN' });
    // Files you attached (uploaded first to /api/chat/attach): named at the end of the message.
    const attached = (Array.isArray(body.attachments) ? body.attachments : []).map(String).filter((pth) => isStaged(pth)).slice(0, 10);
    // Files on disk you pointed at with @: only their paths go in, Copilot reads them itself.
    const pointRoots = chatReadRoots(body.session, body.cwd && isDir(body.cwd) ? body.cwd : null);
    const pointed = [];
    for (const f of (Array.isArray(body.files) ? body.files : []).slice(0, 20)) {
      const r = checkFileRef(f, { roots: pointRoots, home: homedir(), cwd: body.cwd });
      if (r.error) return json(res, 400, { error: r.error });
      if (!pointed.some((x) => x.path === r.path)) pointed.push(r);
    }
    const tail = [attached.length && `Files I attached: ${attached.join(', ')}`, fileRefLine(pointed, homedir())].filter(Boolean).join('\n');
    // A new task from another chat's card (lib/new-task.mjs): its hand-off, and how to start.
    const task = !body.resume && cleanNewTask(body.newTask);
    const typed = String(body.message || '').slice(0, 20_000);
    let message = `${task ? newTaskPrompt(task, typed, { skills: (info.skills || []).map((x) => x.name) }) : typed}${tail ? `\n\n${tail}` : ''}`;
    if (!message.trim()) return json(res, 400, { error: 'empty message' });
    if (!copilot.validModel(body.model)) return json(res, 400, { error: 'bad model name' });
    if (!modelAllowed(body.model)) return json(res, 400, { error: `${body.model} isn't one of the models offered in chats (Settings → Agent)` });
    if (!body.session || !/^[\w-]{8,64}$/.test(body.session)) return json(res, 400, { error: 'bad session' });
    const refs = validRefs(body.refs);
    // A new chat about a PR runs in your clone of that repository, when there is one.
    // A chat about a PR or GitHub issue runs in your clone of its repo; one about a ticket, in
    // the clone of the PR that carries its key (in the PR's title or branch), if there is one.
    const repoRef = !body.resume && !body.cwd && (refs.find((r) => r.kind === 'pr' || r.kind === 'gh') || ticketPr(refs.find((r) => r.kind === 'issue')));
    let clone = repoRef ? findCheckout(repoRef.repo) : null;
    let checkout = clone && (worktreeFor(clone, prBranch(repoRef)) || clone);
    // A ticket with no PR yet: the clone (and worktree) of a branch that carries its key.
    let ticketBranch = null, taskClone = null;
    const ticket = !checkout && !body.resume && !body.cwd && refs.find((r) => r.kind === 'issue');
    if (ticket) {
      const found = (await branchesFor([ticket.key], codeDirs()).catch(() => ({})))[ticket.key] || [];
      const b = found.find((x) => x.local) || found[0];
      if (b) { checkout = worktreeFor(b.clone, b.branch) || b.clone; ticketBranch = b; }
    }
    // A new task names its repository: its clone, when the ticket gave none.
    if (!checkout && task?.repo && !body.cwd) checkout = taskClone = findCheckout(task.repo);
    // A worktree of its own (lib/worktrees.mjs) instead of your clone, unless the clone is on that
    // very branch or a worktree for it is already there (then the chats on that PR share it).
    let treeNote = null;
    if (checkout && !body.resume && !body.cwd && worktreesOn()) {
      const want = repoRef && clone && checkout === clone ? { clone, branch: prBranch(repoRef) }
        : ticketBranch && checkout === ticketBranch.clone ? { clone: ticketBranch.clone, branch: ticketBranch.branch }
        : task?.repo && checkout === taskClone ? { clone: taskClone, name: task.ref?.key || (task.ref?.number ? `${task.ref.kind}-${task.ref.number}` : task.title) || 'task' } : null;
      if (want && (want.branch || want.name)) {
        const w = await chatWorktree(want);
        if (w.dir) checkout = w.dir;
        if (w.made) {
          treeNote = `In a worktree of its own: ${tildeHome(w.dir)}${want.branch ? ` (${want.branch})` : ' (at the default branch)'}`;
          if (!want.branch) message = message.replace(WORKTREE_ADVICE, WORKTREE_MADE);
        } else if (!w.dir) treeNote = `No worktree of its own (${w.why}), so it works in your clone`;
      }
    }
    // A PR or ticket chat with no clone found starts in your first folder (Settings → Agent).
    const cwd = checkout || (body.cwd && isDir(body.cwd) ? body.cwd : (refs.length && !body.resume && agentFolders().map((d) => untilde(d)).find(isDir)) || chatCwd());
    let refText = '';
    if (refs.length) {
      const parts = await Promise.all(refs.map((r) => referenceText(r).catch((e) => `## ${r.key || `${r.repo}#${r.number}`}\n(couldn't load: ${e.message})`)));
      refText = `${REFS_INTRO}\n\n${parts.join('\n\n')}`;
    }
    const list = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map((x) => String(x).trim()).filter(Boolean);
    if (body.permission === 'assisted') body.permission = 'sandboxed'; // Assisted is gone: the sandbox does its job
    // No mode given: the default (Settings → Agent, else Sandboxed where it can run). One it doesn't know: Ask.
    if (!body.permission) body.permission = defaultPermission();
    body.permission = containerPermission(body.permission);
    const options = { model: body.model, effort: body.effort, permission: copilot.PERMISSIONS[body.permission] ? body.permission : 'ask',
      allow: list(body.allow), deny: list(body.deny) };
    // The first turn carries the dashboard so Copilot knows what you're looking at.
    const sandboxHint = sandboxHintFor(body.permission);
    const folders = foldersHint();
    // A Copilot command (/compact, say) only works as the whole message: nothing goes in front.
    // The sandbox hint a resumed chat is owed then goes with the next message instead.
    const command = /^\/(compact|clear|context|usage|model)\b/.test(message.trim());
    const owed = body.resume && sandboxHint && (!acpChats.has(body.session) || hintOwed.has(body.session));
    if (command) { if (owed) hintOwed.add(body.session); } else hintOwed.delete(body.session);
    // Folders you added to this chat since its last message: say so once.
    const note = !command && folderNotes.get(body.session);
    if (note) folderNotes.delete(body.session);
    const update = !command && (owed || note) && `${UPDATE_INTRO}${owed ? sandboxHint : ''}${note ? `\n\n${note}` : ''}`;
    const prefix = command ? '' : [update, !body.resume && `${CONTEXT_INTRO}\n\n${dashboardContext()}\n\n${CHOICES_HINT}\n\n${NEW_TASK_HINT}\n\n${memoryHint()}\n\n${PR_HINT}\n\n${trackerHints()}${folders && `\n\n${folders}`}${sandboxHint}`, refText].filter(Boolean).join('\n\n---\n\n');
    const prompt = prefix ? `${prefix}${MSG_MARK}${message}` : message;
    // Answers stream back as one JSON event per line: text, tool, permission, done, error.
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    let sessionId = body.session;
    const emit = (e) => {
      e.at ??= Date.now(); // when it happened, shown on each line in the chat
      if (e.type === 'session') { sessionId = e.id; linkRefs(); }
      if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(e)}\n`);
    };
    // A new chat about one item is named after it. (Copilot 1.0.105 ignores /rename over ACP, so the name lives here.)
    const named1 = !body.resume && refs.length === 1 ? itemSessionName(refs[0]) : null;
    // A new task is named after its card when Jira doesn't know the ticket yet (or it has none).
    const itemName = task?.title && !named1?.includes(' · ') ? [named1, task.title !== named1 && task.title].filter(Boolean).join(' · ').slice(0, 100) : named1;
    // Tickets you name in what you type (ABC-12, or owner/name#12 on GitHub), for a review's goal.
    const namedTickets = namedTicketsIn(message);
    // Remember which PRs and tickets this session is about, for the links on the page.
    const kept = new Set();
    const linkRefs = () => {
      for (const pth of attached) if (!kept.has(`${sessionId}|${pth}`)) { kept.add(`${sessionId}|${pth}`); keepAttachment(sessionId, pth); }
      for (const f of pointed) if (!f.dir && !kept.has(`${sessionId}|${f.path}`)) { kept.add(`${sessionId}|${f.path}`); logWrite(agentFilesFile, { where: 'file', what: f.path, kind: 'pointed', chats: [{ id: sessionId }], decided: 'done' }); }
      if (refs.length) localState.addSessionRefs(stateFile, sessionId, refs.map(refKey));
      if (namedTickets.length) localState.addChatTickets(stateFile, sessionId, namedTickets);
      if (prefix && !body.resume) localState.setSessionTitle(stateFile, sessionId, message.trim().split('\n')[0]);
      if (itemName) localState.setSessionName(stateFile, sessionId, itemName);
    };
    res.on('close', linkRefs);
    if (cwd !== (body.cwd || chatCwd())) emit({ type: 'cwd', cwd });
    if (treeNote) emit({ type: 'note', text: treeNote });
    if (itemName) emit({ type: 'title', title: itemName });
    forgetSessions();
    try {
      const named = [...String(message).matchAll(/\b([A-Z][A-Z0-9_]+)-\d+\b/g)].map((m) => ({ kind: 'issue', key: m[0] }));
      watchdog.userMessage(body.session); // a message from you: a new task, so a fresh count of nudges
      await acpTurn({ chat: body.session, options, prompt, resumeId: body.resume ? body.session : null, cwd, emit, res, bin: info.bin, scope: [...refs, ...named], agent: AGENTS[body.agent] ? body.agent : null, images: attached, unattended: body.unattended === true });
    } catch (e) { emit({ type: 'error', message: e.message }); }
    return res.end();
  }
  // Copilot's memory (lib/memory.mjs): the whole file from Settings, or notes from a card's Save.
  if (url.pathname === '/api/chat/memory') {
    const body = await readJson(req, 64 * 1024);
    const file = memory.memoryFile();
    const r = typeof body.text === 'string' ? memory.writeMemory(file, body.text)
      : (() => { const a = memory.addNotes(memory.readMemory(file), { lines: Array.isArray(body.lines) ? body.lines.map(String) : [], repo: body.repo });
        return a.error || !a.added ? a : { ...memory.writeMemory(file, a.text), added: a.added }; })();
    if (r.error) return json(res, 400, { error: r.error });
    return json(res, 200, { text: r.text, added: r.added ?? null, max: memory.MAX_BYTES });
  }
  // Scheduled chats: add, change, pause, run now, remove.
  if (url.pathname === '/api/schedules') {
    const body = await readJson(req, 64 * 1024);
    // Pause all: nothing runs on its own, and the chats they have working stop (lib/app/unattended.mjs).
    if (body.action === 'pause-all' || body.action === 'resume-all') {
      const paused = setPaused(body.action === 'pause-all');
      const stopped = paused ? stopUnattended(stopAgent) : 0;
      return json(res, 200, { schedules: readSchedules(scheduleFile()).map(withNext), paused, stopped });
    }
    let list = readSchedules(scheduleFile());
    if (body.action === 'add' || body.action === 'edit') {
      // A watch: a check first (lib/watches.mjs); with "just tell me" it needs no prompt.
      const w = cleanWatch(body.schedule?.watch, checksOffered());
      if (w.error) return json(res, 400, { error: w.error });
      const c = cleanSchedule(body.schedule, { isDir, promptOptional: w.watch?.then === 'notify' });
      if (c.error) return json(res, 400, { error: c.error });
      const f = { ...c, watch: w.watch };
      const had = list.find((x) => x.id === body.id);
      // "On webhook" needs its webhook (lib/webhooks.mjs): made here when there is none yet.
      if (f.when.webhook && !(body.action === 'edit' && had?.hook)) f.hook = { secret: newSecret() };
      if (body.action === 'add') { const r = addSchedule(list, f); if (r.error) return json(res, 400, { error: r.error }); list = r.list; }
      else if (!had) return json(res, 404, { error: 'no such schedule' });
      else list = updateSchedule(list, body.id, f);
    } else {
      const s = list.find((x) => x.id === body.id);
      if (!s) return json(res, 404, { error: 'no such schedule' });
      if (body.action === 'pause' || body.action === 'resume') list = updateSchedule(list, s.id, { paused: body.action === 'pause', ...(body.action === 'resume' ? { resumedAt: new Date().toISOString() } : {}) });
      else if (body.action === 'remove') list = list.filter((x) => x.id !== s.id);
      // Its webhook: on (or a new secret, which stops the old one), or off.
      else if (body.action === 'hook-on' || body.action === 'hook-new') list = updateSchedule(list, s.id, { hook: { secret: newSecret() } });
      else if (body.action === 'hook-off') { if (s.when?.webhook) return json(res, 400, { error: 'It runs only on its webhook: change When first.' }); list = updateSchedule(list, s.id, { hook: null }); }
      else if (body.action === 'approve') { if (!s.watch) return json(res, 400, { error: 'only a watch has a check to approve' }); list = updateSchedule(list, s.id, approve(s)); }
      else if (body.action === 'run') { if (schedules.running.has(s.id)) return json(res, 409, { error: 'It is running already.' }); setTimeout(() => schedules.run?.(s), 50); }
      else return json(res, 400, { error: 'unknown action' });
    }
    if (body.action !== 'run') saveSchedules(scheduleFile(), list);
    return json(res, 200, { schedules: list.map(withNext), paused: pausedAt() });
  }
  // Hand-offs: add one (now, or from a time such as your next meeting), start one now, cancel.
  if (url.pathname === '/api/handoffs') {
    const body = await readJson(req);
    let list = readHandoffs(handoffFile());
    if (body.action === 'add') {
      const r = addHandoff(list, body.ref, { after: body.after });
      saveHandoffs(handoffFile(), r.list);
      setTimeout(() => handoffs.check?.(), 100);
      return json(res, 200, { handoff: r.handoff, already: r.already, handoffs: r.list });
    }
    const h = list.find((x) => x.id === body.id);
    if (!h) return json(res, 404, { error: 'no such hand-off' });
    if (body.action === 'start' && h.status === 'queued') list = updateHandoff(list, h.id, { after: null });
    else if (body.action === 'retry' && ['failed', 'stopped', 'blocked', 'cancelled'].includes(h.status)) list = updateHandoff(list, h.id, { status: 'queued', after: null, note: '' });
    else if (body.action === 'cancel' && h.status === 'queued') list = updateHandoff(list, h.id, { status: 'cancelled' });
    else if (body.action === 'forget' && !['working', 'needs-you'].includes(h.status)) list = list.filter((x) => x.id !== h.id);
    else return json(res, 400, { error: `can't ${body.action} a hand-off that is ${h.status}` });
    saveHandoffs(handoffFile(), list);
    setTimeout(() => handoffs.check?.(), 100);
    return json(res, 200, { handoffs: list });
  }
  return NEXT;
}

// Where webhooks reach Clearsky: this machine, and the names a tunnel gives it (lib/access.mjs).
const hookBases = () => [`http://127.0.0.1:${config.port}`, ...accessConfig().hosts.map((h) => `https://${h}`)];

// A schedule as the page shows it: when it runs next, and "when" as you typed it.
// Its last runs come from the run ledger.
const withNext = (s) => {
  const recent = runs().recent(s.id, 10);
  const n = s.paused ? null : nextRun(s.when, Math.max(Date.now(), countsFrom(s, recent[0]?.at) || 0));
  return { ...s, runs: recent, whenText: whenText(s.when), next: n ? new Date(n).toISOString() : null, ...(s.watch && { needsApproval: waitsForApproval(s), approvalNeeded: needsApproval(s) }) };
};

// Reads.
// Which chats started by themselves: a schedule's runs and hand-offs.
function taskOrigins() {
  const out = {};
  for (const id of Object.keys(runs().sessions(['schedule', 'watch-chat']))) out[id] = 'schedule'; // a watch's chat is a scheduled run too
  for (const h of readHandoffs(handoffFile())) if (h.session) out[h.session] = 'handoff';
  return out;
}

export async function get({ req, res, url }) {
  if (url.pathname === '/api/handoffs') return json(res, 200, { handoffs: readHandoffs(handoffFile()), sandbox: isDemo() || await srtInstalled() });
  if (url.pathname === '/api/chat') return json(res, 200, { ...await agentInfo(url.searchParams.has('refresh')), commands: agentCommands });
  // A chat's whole change, for its Review pane: in its own folder (live), or the folder the page
  // has for it when that lies in your code folders.
  if (url.pathname === '/api/chat/change') {
    const id = url.searchParams.get('chat') || '', c = acpChats.get(id);
    const asked = url.searchParams.get('cwd') || '';
    const inside = (d) => [...codeDirs(), ...agentFolders().map((f) => untilde(f))].some((r) => d === r || d.startsWith(`${r.replace(/\/$/, '')}/`));
    const cwd = c?.cwd || (isDir(asked) && !asked.split('/').includes('..') && inside(asked) ? asked : null);
    if (!cwd) return json(res, 400, { error: 'This chat has no folder in your code folders.' });
    return json(res, 200, { cwd, ...await changeDiff(cwd, c) });
  }
  // A chat's rewind points (lib/checkpoints.mjs), newest first.
  if (url.pathname === '/api/chat/checkpoints') {
    const id = url.searchParams.get('chat') || '';
    return json(res, 200, { checkpoints: await checkpoints.list(id), busy: !!acpChats.get(id)?.busy });
  }
  if (url.pathname === '/api/schedules') return json(res, 200, { schedules: readSchedules(scheduleFile()).map(withNext), running: [...schedules.running], sandbox: isDemo() || await srtInstalled(), checks: checksOffered(), paused: pausedAt(), hookBases: hookBases() });
  // Files and folders for the @ picker: names under the chat's folders, or a path's entries.
  if (url.pathname === '/api/chat/files') {
    const id = url.searchParams.get('chat') || '';
    const cwd = url.searchParams.get('cwd') || '';
    const dir = cwd && isDir(cwd) ? cwd : null;
    return json(res, 200, { files: findFiles(url.searchParams.get('q') || '', { roots: chatReadRoots(id, dir), home: homedir(), cwd: dir || acpChats.get(id)?.cwd || chatCwd() }) });
  }
  // A chat's background jobs, newest first, and the end of one's output.
  if (url.pathname === '/api/chat/jobs') {
    const id = url.searchParams.get('chat') || '';
    if (isDemo()) return json(res, 200, (await import('../../../scripts/demo/data.mjs')).jobs(id));
    return json(res, 200, { jobs: jobs.list(id).slice(0, 20).map((j) => jobView(j, { tilde: tildeHome })), watchdog: watchdog.view(id) });
  }
  if (url.pathname === '/api/chat/job-log') {
    const j = jobs.get(url.searchParams.get('id') || '');
    if (!j || j.chat !== url.searchParams.get('chat')) return json(res, 404, { error: 'no such job' });
    return json(res, 200, { log: tailOf(j.log, 400, 256 * 1024) });
  }
  // What one chat runs with, for the panel beside it.
  if (url.pathname === '/api/chat/details') {
    const id = url.searchParams.get('id') || '';
    const c = acpChats.get(id);
    const tilde = (p) => (p.startsWith(homedir()) ? `~${p.slice(homedir().length)}` : p);
    return json(res, 200, {
      running: !!c && !c.agent.closed, busy: !!c?.busy, sandboxed: c ? !!c.agent.sandboxed : null, hosts: c?.agent.hosts || null, github: c?.agent.github || null,
      cwd: c?.cwd ? tilde(c.cwd) : null,
      folders: agentFolders().map(tilde), read: list(process.env.AGENT_READ).map(tilde), chatFolders: chatFolders(id).map(tilde),
      sandbox: process.env.AGENT_SANDBOX === 'srt',
      usage: /^[\w-]{8,64}$/.test(id) ? sessionUsage(join(homedir(), '.copilot'), id) : null,
      // What it cost so far, split like the line at the end of a PR (lib/disclosure.mjs).
      credits: /^[\w-]{8,64}$/.test(id) ? (() => { const sp = chatCredits(id, c?.model); return sp.total != null ? { ...sp, line: disclosureLine(sp), cost: costOf(sp.total, costRates(process.env, readFx())) } : null; })() : null,
      // When it last did anything (its log's time), and what it's about: for "start fresh".
      lastAt: /^[\w-]{8,64}$/.test(id) ? (() => { try { return statSync(join(homedir(), '.copilot', 'session-state', id, 'events.jsonl')).mtimeMs; } catch { return null; } })() : null,
      refs: localState.sessionRefs(stateFile)[id] || [],
    });
  }
  // AI credits across all chats (today, this week, this month, all time; by day, week and
  // chat), with what they cost in dollars and your currency (lib/credit-usage.mjs).
  if (url.pathname === '/api/chat/usage') {
    const home = join(homedir(), '.copilot');
    const t = creditTotals(allCreditRecords(home));
    const env = process.env;
    const live = env.CLEARSKY_FX_LIVE === 'on' ? await liveRate(String(env.CLEARSKY_CURRENCY || '').trim().toUpperCase(), join(homedir(), '.cache', 'clearsky', 'fx.json')) : null;
    const rates = costRates(env, live);
    // Chat names, if Copilot's list is at hand (never waits long for it).
    let names = {};
    try {
      const info = await agentInfo();
      if (info.available) names = Object.fromEntries((await Promise.race([agentSessions(info.bin, false), new Promise((r) => setTimeout(() => r([]), 3000))])).map((x) => [x.id, x.title]));
    } catch { /* ids only */ }
    const cost = (n) => costOf(n, rates);
    return json(res, 200, {
      ...t, agent: backend().name, rates, liveFailed: rates.live && !!rates.currency && rates.rateFrom !== 'live',
      cost: { total: cost(t.total), today: cost(t.today), week: cost(t.week), month: cost(t.month) },
      days: t.days.map((d) => ({ ...d, cost: cost(d.credits) })), weeks: t.weeks.map((w) => ({ ...w, cost: cost(w.credits) })),
      chats: t.chats.map((c) => ({ ...c, title: names[c.id] || null, cost: cost(c.credits) })),
    });
  }
  // What Copilot changed as you on GitHub and Jira (all chats, or one).
  // A chat's outputs: files it made, files you attached, and what it changed elsewhere, linked.
  if (url.pathname === '/api/chat/outputs') {
    const id = url.searchParams.get('chat') || '';
    if (!/^[\w-]{8,64}$/.test(id)) return json(res, 400, { error: 'bad chat' });
    return json(res, 200, await chatOutputs(id));
  }
  if (url.pathname === '/api/chat/file') {
    const id = url.searchParams.get('chat') || '', pth = url.searchParams.get('path') || '';
    // One of the chat's own files, or a Markdown file (and its pictures) in the chat's folders.
    const file = /^[\w-]{8,64}$/.test(id) && (chatFile(id, pth) || chatDoc(id, pth));
    if (!file) return json(res, 404, { error: 'not one of this chat\'s files' });
    const real = file.path || pth;
    if (url.searchParams.has('diff')) return json(res, 200, await fileDiff(real, acpChats.get(id)));
    res.setHeader('X-File-Path', encodeURIComponent(real));
    return sendFile(res, file);
  }
  if (url.pathname === '/api/chat/memory') {
    const file = memory.memoryFile();
    return json(res, 200, { path: file.replace(homedir(), '~'), text: memory.readMemory(file), max: memory.MAX_BYTES });
  }
  // The map of what chats did where (lib/map.mjs): one chat's, or the recent ones'.
  if (url.pathname === '/api/chat/map') {
    const chatId = url.searchParams.get('chat') || null;
    const writes = readWrites(agentLogFile, { chat: chatId, limit: 3000 });
    const names = localState.sessionNames(stateFile), titles = new Map((sessionsCache?.data || []).map((x) => [x.id, x.title]));
    const refs = localState.sessionRefs(stateFile);
    const scope = (id) => {
      const c = acpChats.get(id), r = refs[id] || [];
      return {
        repos: [...new Set([...(c ? chatRepos(c) : []), ...r.map((k) => k.match(/^(?:pr|gh):([\w.-]+\/[\w.-]+)#/)?.[1]?.toLowerCase()).filter(Boolean)])],
        tickets: [...new Set([...(c?.tickets || []), ...r.filter((k) => k.startsWith('issue:')).map((k) => k.slice(6))])],
      };
    };
    let chats = buildMap(writes, { scope });
    if (chatId && !chats.length) {
      const sc = scope(chatId), n = (kind) => (key) => ({ kind, key, first: null, acts: [], prs: [], branches: [], scope: true });
      const nodes = [...sc.repos.map(n('repo')), ...sc.tickets.map(n('ticket'))];
      if (nodes.length) chats = [{ id: chatId, first: null, at: null, shared: 0, nodes }];
    }
    for (const ch of chats) Object.assign(ch, { title: names[ch.id] || titles.get(ch.id) || null, live: acpChats.has(ch.id) });
    return json(res, 200, { chats: chats.slice(0, 40), jira: jiraModule.site || null });
  }
  if (url.pathname === '/api/agent-log') return json(res, 200, { writes: readWrites(agentLogFile, { chat: url.searchParams.get('chat') || null, limit: Math.min(Number(url.searchParams.get('limit')) || 300, 2000) }) });
  // A chat's VM, for its view: what runs in it, what it can reach, and what happened.
  if (url.pathname === '/api/vm') {
    const vm = chatVm(url.searchParams.get('id') || '');
    const support = vmSupport();
    if (!vm) return json(res, 200, { vm: null, support });
    await vm.refresh();
    const v = vm.view();
    const tilde = (p) => (p.startsWith(homedir()) ? `~${p.slice(homedir().length)}` : p);
    return json(res, 200, { vm: { ...v, cwd: tilde(v.cwd), shares: v.shares.map(tilde) }, support });
  }
  // All chats' VMs (the VMs view): who has a place, who waits in line, and what runs in each.
  if (url.pathname === '/api/vms') {
    if (isDemo()) { const d = (await import('../../../scripts/demo/data.mjs')).vms(); return json(res, 200, { ...d, load: vmsLoad(d.vms), support: { ok: true } }); }
    { const d = await vmsOverview({ look: !url.searchParams.has('quick') }); return json(res, 200, { ...d, load: vmsLoad(d.vms), support: vmSupport() }); }
  }
  if (url.pathname === '/api/chat/sessions') {
    const info = await agentInfo();
    if (!info.available) return json(res, 400, { error: 'GitHub Copilot CLI not found' });
    // How full each chat's context is (from its log, cached by the file's size and time).
    const full = (x) => { const u = /^[\w-]{8,64}$/.test(x.id) ? sessionUsage(join(homedir(), '.copilot'), x.id) : null; return u?.context != null && u.limit ? { context: u.context, limit: u.limit } : {}; };
    const hot = new Set(cachedHistories());
    return json(res, 200, { cwd: chatCwd(), sessions: (await agentSessions(info.bin, url.searchParams.has('refresh'))).map((x) => ({ ...x, ...full(x), cached: hot.has(x.id) })) });
  }
  // Every chat as a task on the pipeline (lib/tasks.mjs), and one task with its rounds.
  // The moves Jira allows a ticket now, for the board's ⋯ menu (twg),
  // else null and the menu lists the statuses seen on tickets.
  if (url.pathname === '/api/tasks/transitions') {
    const key = String(url.searchParams.get('key') || '').toUpperCase();
    if (!/^[A-Z][A-Z0-9_]{0,49}-\d{1,9}$/.test(key)) return json(res, 400, { error: 'key must be a ticket key, like ABC-12' });
    const fn = isDemo() || tracker() !== 'jira' ? null : jiraModule.transitions;
    if (!fn) return json(res, 200, { transitions: null });
    try { return json(res, 200, { transitions: (await fn(key)) || null }); }
    catch (e) { return json(res, 200, { transitions: null, error: e.message }); }
  }
  if (url.pathname === '/api/tasks') {
    if (isDemo()) return json(res, 200, await (await import('../../../scripts/demo/data.mjs')).tasks({ order: localState.boardColumns(stateFile) }));
    const info = await agentInfo();
    // Chats from the last two weeks, and any that are open now.
    const rows = chatRows(info.available ? await agentSessions(info.bin) : []).filter((x) => x.status !== 'closed' || Date.now() - (Date.parse(x.updatedAt) || 0) < 14 * 864e5);
    // Recent talks too, so the board can offer to make one a task.
    const talks = rows.filter((x) => chatKind(x.id) === 'talk' && (x.status !== 'closed' || Date.now() - (Date.parse(x.updatedAt) || 0) < 7 * 864e5))
      .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)).slice(0, 15)
      .map(({ id, title, updatedAt, status, cwd }) => ({ id, title: title || 'Untitled chat', updatedAt, status: status || 'closed', cwd: cwd || null }));
    const tasks = tasksFor(rows, { origins: taskOrigins() }), statuses = knownStatuses();
    // The columns are the tracker's: Jira's statuses of the projects on the board, else the phases.
    const { columns, columnOf } = columnsFor({ tracker: tracker(), tasks, statuses, order: localState.boardColumns(stateFile), flow: statusFlow() });
    return json(res, 200, { tasks: tasks.map((t) => ({ ...t, column: columnOf[t.id] })), talks, stages: STAGES, moves: MOVES, columns, statuses, tracker: tracker() });
  }
  const taskId = url.pathname.match(/^\/api\/tasks\/([\w-]{8,64})$/)?.[1];
  if (taskId) {
    if (isDemo()) { const d = await (await import('../../../scripts/demo/data.mjs')).task(taskId); return d ? json(res, 200, d) : json(res, 404, { error: 'no such task' }); }
    const info = await agentInfo();
    const row = chatRows(info.available ? await agentSessions(info.bin) : []).find((x) => x.id === taskId);
    if (!row) return json(res, 404, { error: 'no such task' });
    return json(res, 200, taskDetail(row, { origins: taskOrigins() }));
  }
  if (url.pathname === '/api/chat/links') {
    const info = await agentInfo();
    if (!info.available) return json(res, 200, { links: {}, live: [] });
    return json(res, 200, await chatLinks(info.bin));
  }
  const histId = url.pathname.match(/^\/api\/chat\/sessions\/([\w-]{8,64})$/)?.[1];
  if (histId) {
    const info = await agentInfo();
    if (!info.available) return json(res, 400, { error: 'GitHub Copilot CLI not found' });
    const cwd = isDir(url.searchParams.get('cwd')) ? url.searchParams.get('cwd') : chatCwd();
    const c = acpChats.get(histId);
    const busy = !!c?.busy;
    // A chat that only exists in this server so far may not be readable from disk yet.
    const t0 = Date.now();
    // A chat running here: its conversation as Clearsky keeps it, with no agent started to read it.
    // Used elsewhere meanwhile (its log changed with no turn here): read again, and kept from that.
    const current = conversationCurrent(c);
    const h = current ? { messages: conversationNow(c), stamp: conversationStamp(c), read: false } : await chatHistory(info.bin, histId, cwd, { busy }).catch((e) => { if (c || busy) return { messages: [], stamp: null, read: true }; throw e; });
    // How long it took, and whether the agent had to replay the session (the browser's network tab shows it).
    if (c?.history && !current && h.stamp && !c.busy) { keepConversation(c, structuredClone(h.messages)); c.logStamp = h.stamp; }
    res.setHeader('Server-Timing', `${h.read ? 'agent' : 'cached'};dur=${Date.now() - t0}`);
    const about = { id: histId, agent: c?.agentName || sessionAgent(histId) || backend().name, cwd, home: homedir(), here: !!c, busy, stamp: h.stamp, title: localState.sessionNames(stateFile)[histId] || null,
      // Questions open in a chat that isn't working (a host card for its VM's app): no turn shows them.
      cards: openCards(c) };
    // The page already shows this very conversation: just say so, and what's live about it.
    if (h.stamp && url.searchParams.get('have') === h.stamp) return json(res, 200, { ...about, same: true });
    return json(res, 200, { ...about, messages: h.messages });
  }
  const attach = url.pathname.match(/^\/api\/chat\/sessions\/([\w-]{8,64})\/live$/)?.[1];
  if (attach) return attachChat(attach, req, res);
  return NEXT;
}
