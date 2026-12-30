// The chat engine: an agent started in or outside the sandbox, its turns, what it may run through
// Clearsky's doors, background jobs that wake it, and the watchdog that nudges a chat that stopped early.
import { readFileSync, writeFileSync, statSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { delimiter } from 'node:path';
import { randomBytes } from 'node:crypto';
import * as localState from '../state.mjs';
import * as copilot from '../copilot.mjs';
import { AcpAgent, chatEvent, historyCollector } from '../acp.mjs';
import * as agentModels from '../agent-models.mjs';
import * as checkpoints from '../checkpoints.mjs';
import { hooksConfig, hookFiles, runHook, failText, tail as hookTail } from '../hooks.mjs';
import { moveOf, movedBackText } from '../tasks.mjs';
import { chatKind } from './tasks.mjs';
import { sessionUsage } from '../copilot-events.mjs';
import { sandboxedCommand, sandboxEnded, sandboxProxyLogin, sandboxNetwork, githubLogin, DEFAULT_DOMAINS, parseDomains } from '../sandbox.mjs';
import { HostDoor, ruleMatches, vmChats, stepLines, commandNotes } from '../host-door.mjs';
import { closeCards } from '../chat-cards.mjs';
import { vmSupport, VM_DOMAINS } from '../vm.mjs';
import { Jobs, jobReport, jobView, shellLine, tailOf } from '../jobs.mjs';
import { Watchdog, watchdogSettings, nudgeText, REASONS as NUDGE_REASONS, AUTO_MARK } from '../watchdog.mjs';
import { logWrite, readWrites } from '../agent-log.mjs';
import { redact } from '../redact.mjs';
import * as memory from '../memory.mjs';
import { disclosureLine, disclosureFields, creditSplit } from '../disclosure.mjs';
import { reviewRequired, needsReview, readyFor, HOLD_REASON, reviewRounds, saidDone, changeId, roundFor, limitOf, nextStep, grantRound, afterRestart, findingsMessage, limitMessage, goalTicket } from '../review-loop.mjs';
import { findingItems, parseReviewArgs, changeOf, reviewPrompt, writeBaseFiles, branchRules, writeBranchFiles, reviewDecision, renderVerdict, MAX_CORRECTIONS, reviewStages, projectRules, runReview, USAGE as REVIEW_USAGE } from '../review.mjs';
import { buildKind } from '../map.mjs';
import { serveBroker, brokerSocket } from '../broker.mjs';
import { npmSandbox } from '../npm.mjs';
import { mavenSandbox, hostSettingsXml, sandboxCa, plainMaven, withSandboxProxy, sandboxRepoArgs, PROXY_TOKEN_ENV } from '../maven.mjs';
import { githubFilter, REGISTRY_HOSTS, GITHUB_LOG_HOSTS } from '../github-gate.mjs';
import { makeContext } from '../sources.mjs';
import { logEvent } from '../event-log.mjs';
import { reviewGate } from '../review-gate.mjs';
import * as chatScope from '../chat-scope.mjs';
import { untilde } from '../util.mjs';
import { AGENTS } from '../agents.mjs';
import { appDir, stateFile, agentLogFile, scopesFile, agentFilesFile, vpn, config, backend, saveSettings, tracker } from './config.mjs';
import { ghModule, jiraModule, ticketGoal } from './services.mjs';
import { sessionAgent, chatAgent, chatCwd, agentInfo, agentTmp, agentEnv, copilotHome, acpChats, SANDBOX_GIT, chatFolders, sandboxOpts, ghToken, chatRef, gitRepos, gitReposLater, tildeHome, chatByKey, forgetSessions, isDir, assistedAllow, agentFolders } from './chat-env.mjs';
import { keepHistory, historyStamp } from './chat-sessions.mjs';
import { doorsByName, UPDATE_INTRO, sandboxHintFor, MSG_MARK, typedPart } from './chat-hints.mjs';
import { hostAsk, githubAsk, askingChats, githubLook, githubTold, githubScope, brokerWhere, brokerAsk, askInChat } from './chat-gate.mjs';
import { vmRun, sandboxRun, runJob, resumeVmJob, bindVm, loginRegistries, parkVm, takeParkedVm } from './chat-builds.mjs';
import { ticketCreateStep } from '../new-ticket.mjs';
import { markUnattended } from './unattended.mjs';

// ---------------------------------------------------------------- starting and stopping an agent

// Slash commands Copilot last offered (its built-ins and your skills).
export let agentCommands = null;
export const hintOwed = new Set(); // resumed chats whose first message was a command: the hint goes with the next one

// An agent left idle for 20 minutes is closed; the chat is resumed by its next message. Its VM
// stays up for it (with its containers): it stops on its own only when idle and empty (lib/vm.mjs).
setInterval(() => {
  // Not one with a background job running (its VM runs it) or a nudge due (lib/watchdog.mjs).
  for (const [id, c] of acpChats) if (!c.busy && !c.waiting.size && Date.now() - c.lastUsed > 20 * 6e4 && !jobs.running(id).length && !watchdog.view(id).due) { c.agent.close(); parkVm(id, c); acpChats.delete(id); }
}, 60_000).unref();

// Stop a turn on purpose. Closing the page or switching chats leaves it running.
export function stopAgent(chat) {
  const c = acpChats.get(chat);
  if (c) {
    c.userStopped = true; // no nudge for a turn you stopped
    watchdog.cancel(chat);
    autoInbox.delete(chat);
    c.agent.cancel();
    for (const r of c.waiting.values()) r({ outcome: 'cancelled' });
    c.waiting.clear(); c.pending.clear();
  }
  return !!c;
}

let broker = null;
// Files twg may read for a chat (a --description-file…), besides its own folders: Copilot's
// scratch folder, and the chat's own Copilot session files, where Copilot often writes text first.
function brokerReads(key) {
  const c = chatByKey(key);
  const own = c?.agentName === 'copilot' && c.agent.sessionId ? [join(copilotHome(), 'session-state', c.agent.sessionId, 'files')] : [];
  return [agentTmp(), ...own];
}

// Start Copilot, inside the sandbox (srt, run by Clearsky itself) when the mode or Settings →
// Copilot says so.
// `permission` and `model` are the chat's (Claude Code takes them as a session mode and an
// environment variable); `dirs`, the folders it may use besides its own (Copilot takes flags).
// `agent`: which one ("copilot", "claude"; the default one if left out). `bin` null: its own.
async function startAgent(bin, args, cwd, { sandbox = process.env.AGENT_SANDBOX === 'srt', folders = [], permission = 'ask', model = null, dirs = [], agent: name = null } = {}) {
  const b = backend(name);
  bin ||= b.find();
  if (!bin) throw new Error(`${b.product} isn't installed here (${b.install.command})`);
  const how = { label: b.label, mode: b.sessionMode(permission), dirs, acp: false };
  const own = () => ({ ...agentEnv(b), ...b.env({ model }) });
  if (!sandbox) return new AcpAgent(bin, b.acp(args), { env: own(), ...how });
  // In Clearsky's container there is no srt: the agent sees only what's mounted, but nothing else
  // fences it, so it isn't counted as sandboxed (its steps ask; containerPermission in chat-env.mjs).
  if (process.env.CLEARSKY_IN_CONTAINER === '1') return new AcpAgent(bin, b.acp(args), { env: own(), ...how });
  // The chats' VMs share the sandbox's proxy, so its hosts include what they need (Docker Hub…),
  // and the agent's own service (Claude Code's; Copilot's is in the defaults).
  const domains = [...new Set([...(process.env.AGENT_DOMAINS ? parseDomains(process.env.AGENT_DOMAINS) : DEFAULT_DOMAINS), ...b.hosts, ...(vmSupport().ok ? VM_DOMAINS : [])])];
  const keep = join(dirname(stateFile), 'sandbox');
  // Logins stay out here; srt adds them on the way out. srt reads them from Clearsky's own
  // environment, and the sandbox gets stand-ins: Maven's (lib/maven.mjs) and your gh login.
  let maven = null;
  // The chat's folders' poms name the repositories that settings.xml has only logins for.
  try { maven = mavenSandbox({ home: homedir(), out: join(dirname(brokerSocket()), 'maven'), keep, dirs: [cwd, ...folders] }); } catch (e) {
    console.error(`clearsky: Maven logins for the sandbox: ${e.message}`);
    // Without the logins, Maven still runs from your local repository with a copy minus secrets.
    try { const xml = hostSettingsXml({ home: homedir(), dirs: [cwd, ...folders] }); if (xml != null) maven = plainMaven(xml, join(dirname(brokerSocket()), 'maven')); } catch { /* no settings */ }
  }
  // No settings.xml of yours: Maven still needs one, to find srt's proxy (below).
  if (!maven) try { maven = plainMaven('<settings>\n</settings>\n', join(dirname(brokerSocket()), 'maven')); } catch { /* can't write it */ }
  if (maven) Object.assign(process.env, maven.env);
  if (maven?.unmatched?.length) console.error(`clearsky: Maven logins with no repository host found (in settings.xml or the poms under ${cwd}): ${maven.unmatched.join(', ')}`);
  // npm's: a copy of your ~/.npmrc (registries, scopes) with the logins as variables (lib/npm.mjs).
  let npm = null;
  try { npm = npmSandbox({ home: homedir(), out: join(dirname(brokerSocket()), 'npm') }); } catch (e) { console.error(`clearsky: npm logins for the sandbox: ${e.message}`); }
  if (npm) Object.assign(process.env, npm.env);
  if (npm?.hidden) console.error(`clearsky: ~/.npmrc has ${npm.hidden} line${npm.hidden > 1 ? 's' : ''} with a login npm can't read (several settings on one line?): left out of the chat's copy, so that login isn't used`);
  if (npm?.skipped?.length) console.error(`clearsky: npm logins left out (a variable they name isn't set): ${npm.skipped.join(', ')}`);
  const env = { ...own(), ...b.sandboxEnv() };
  const n = Number(env.GIT_CONFIG_COUNT) || 0;
  // A token from Settings → Agent if you made one, else your gh login.
  const token = process.env.AGENT_SANDBOX_TOKEN || ghToken();
  const github = token ? githubLogin(token, process.env, n + SANDBOX_GIT.length) : null;
  [...SANDBOX_GIT, ...(github ? [github.git] : [])].forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${n + i}`] = k; env[`GIT_CONFIG_VALUE_${n + i}`] = v; });
  env.GIT_CONFIG_COUNT = String(n + SANDBOX_GIT.length + (github ? 1 : 0));
  if (maven) {
    // Downloads go to Clearsky's Maven folder, your repository is read after it (sandboxOpts makes the folder writable).
    const repo = sandboxRepoArgs({ home: homedir() });
    env.MAVEN_ARGS = `${env.MAVEN_ARGS ? `${env.MAVEN_ARGS} ` : ''}--settings ${maven.settings}${repo ? ` ${repo}` : ''}`;
    if (maven.javaOptions) env.MAVEN_OPTS = `${env.MAVEN_OPTS ? `${env.MAVEN_OPTS} ` : ''}${maven.javaOptions}`;
  }
  if (npm) env.NPM_CONFIG_USERCONFIG = npm.npmrc;
  // The real values never go in: srt sets the stand-ins.
  for (const c of [...(github?.credentials || []), ...(maven?.credentials || []), ...(npm?.credentials || [])]) delete env[c.name];
  // Under WSL: no way to Windows programs from inside (the interop socket is hidden too, lib/wsl.mjs).
  delete env.WSL_INTEROP;
  // The doors srt's network can't be (lib/broker.mjs): twg and `outside` reach Clearsky, which
  // asks you in this chat. The key tells Clearsky which chat a request comes from.
  const key = randomBytes(16).toString('hex');
  if (process.platform === 'linux') {
    broker ||= serveBroker({ bins: { twg: config.jira.twg, twgSite: config.jira.site }, gate: ({ argv }) => reviewGate(argv, (k) => ghModule.ticketPrs(k, { fresh: true }), (k) => jiraModule.transitions(k)), allow: assistedAllow, ask: brokerAsk, where: brokerWhere, vm: vmSupport().ok ? vmRun : null, doors: pluginDoor, review: reviewRun, usage: usageRun, jobs: jobsDoor, reads: brokerReads, notes: brokerNotes, log: console.log });
    Object.assign(env, { CLEARSKY_BROKER_SOCKET: brokerSocket(), CLEARSKY_BROKER_KEY: key });
    env.PATH = `${join(appDir, 'scripts', 'sandbox-bin')}${delimiter}${env.PATH}`;
  }
  // srt hands the sandbox TMPDIR=/tmp/claude unless told otherwise, so $TMPDIR in a chat wasn't
  // the scratch folder Clearsky reads twg's text files from (lib/broker.mjs): its Markdown went
  // to Jira as it was. The same folder inside and out.
  process.env.CLAUDE_CODE_TMPDIR = agentTmp();
  // Copilot's built-in GitHub tools would change GitHub past the gate: off (b.sandboxArgs).
  const s = await sandboxedCommand(bin, b.acp([...args, ...b.sandboxArgs]), { ...sandboxOpts(cwd, folders), state: b.state, protect: b.protect, run: dirname(brokerSocket()), domains, maven, npm, github, ca: sandboxCa(keep),
    // Read only, so the proxy reads them: CI logs (with GitHub on), Docker Hub (with the VM).
    inspect: [...(github ? GITHUB_LOG_HOSTS : []), ...(vmSupport().ok ? REGISTRY_HOSTS : [])] },
    sandboxGate());
  // Maven reaches the net only through srt's proxy, with its login (lib/maven.mjs): otherwise a
  // download gets the proxy's 407, and the host door never asks about the host.
  const proxy = maven && await sandboxProxyLogin();
  if (proxy) {
    try {
      writeFileSync(maven.settings, withSandboxProxy(readFileSync(maven.settings, 'utf8'), { ...proxy, token: !!proxy.token }), { mode: 0o600 });
      if (proxy.token) env[PROXY_TOKEN_ENV] = proxy.token;
    } catch (e) { console.error(`clearsky: Maven's proxy for the sandbox: ${e.message}`); }
  }
  const agent = new AcpAgent(s.bin, s.args, { env, ...how });
  agent.child.once('exit', sandboxEnded);
  // A background job (`bg <command>`) runs in a sandbox of its own with the same fence: folders,
  // hosts, logins added on the way out, and the GitHub gate.
  agent.inSandbox = async (argv, dir) => ({ env, ...await sandboxedCommand(argv[0], argv.slice(1), { ...sandboxOpts(dir, folders), state: b.state, protect: b.protect, run: dirname(brokerSocket()), domains, maven, npm, github, ca: sandboxCa(keep),
    inspect: [...(github ? GITHUB_LOG_HOSTS : []), ...(vmSupport().ok ? REGISTRY_HOSTS : [])] },
  sandboxGate()) });
  return Object.assign(agent, { sandboxed: true, brokerKey: key, maven, npm,
    github: github ? `${process.env.AGENT_SANDBOX_TOKEN ? 'your sandbox token' : 'your gh login'}, added on the way out; changes ask you` : 'not signed in (gh auth login)',
    hosts: [...new Set([...domains, ...(maven?.hosts || []), ...(npm?.hosts || []), ...(github?.read || [])])] });
}

// The PR door (lib/review-loop.mjs): a PR opened, or marked ready, from a chat whose change has
// no ready review waits for your OK. The proxy can't tell which chat sent it: any chat on that
// repo with a ready verdict for its current change lets it through.
async function reviewHold({ repo, branches = [], opening }) {
  if (!needsReview(opening, reviewRequired())) return null;
  const chats = askingChats(repo, branches);
  if (!chats.length) return null;
  for (const c of chats) {
    if (!c.agent?.inSandbox || c.agent.closed) continue;
    const run = sandboxRun(c);
    const root = String((await run('git', ['-C', c.cwd, 'rev-parse', '--show-toplevel'], { timeout: 10_000 }).catch(() => ({ stdout: '' }))).stdout).trim();
    if (root && readyFor(localState.chatReviews(stateFile)[c.id], await changeId(run, root), { checkFailed: c.check?.state === 'failed' })) return null;
  }
  return HOLD_REASON;
}

// srt's proxy asks Clearsky about two things: hosts not on its list (the host door, which asks
// you before Copilot reaches a new host) and requests it reads (data sent to such a host, and
// GitHub changes).
function sandboxGate() {
  const github = githubFilter(githubAsk, { told: githubTold, look: githubLook, scope: githubScope, hold: reviewHold });
  const listed = (host) => sandboxNetwork().allowed.some((r) => ruleMatches(r.replace(/:\d+$/, ''), host, 443));
  return { ask: (p) => hostDoor.decide(p), filterRequest: async (req) => (await hostDoor.check(req, { listed })) || github(req) };
}
// The host door (lib/host-door.mjs): a host not on the sandbox's list waits at the proxy for your
// answer in the working chat. Always allowed ones are Settings → Agent → Hosts allowed from a chat.
const hostDoor = new HostDoor({
  // A chat whose VM asked for this host, working or not (a server in a VM, the app or its dev
  // server, asks when you use it), and that chat alone: shared with the other working chats, the
  // card marked none of them as needing you and a sign-in's POSTs waited unseen. Else the chats at work.
  chats: ({ host, port } = {}) => {
    const vm = vmChats([...acpChats.values()], host, port);
    return vm.length ? vm : askingChats(null);
  },
  // A card in a chat that isn't working goes when the request gives up (nothing else takes it
  // down there); then what waited for the chat to be free (a job's result) goes in.
  ask: (card, chats, o) => hostAsk(card, chats, { ...o, idleMs: hostDoor.holdMs, gone: (c) => setImmediate(() => pumpChat(c.id)) }),
  always: () => parseDomains(process.env.AGENT_READ_HOSTS),
  addAlways: (rule) => {
    const hosts = parseDomains(process.env.AGENT_READ_HOSTS);
    if (hosts.includes(rule)) return;
    saveSettings({ AGENT_READ_HOSTS: [...hosts, rule].join(', ') });
  },
  readable: () => sandboxNetwork().readsHttps,
  // You answered after the request gave up (or long enough that it may have): the chat goes on.
  // A chat at work hears it in the output of its next Clearsky command (`vm`, a door), in its turn:
  // a message after the turn comes too late when it already went another way.
  late: (chats, rule) => {
    for (const c of chats) {
      const text = `Clearsky: ${rule} is allowed now. If a request there failed while you waited, try it again and go on.`;
      if (!acpChats.get(c.id)?.busy) { tellChat(c.id, text); continue; }
      if (!doorNotes.has(c.id)) doorNotes.set(c.id, new Map());
      doorNotes.get(c.id).set(rule, text);
    }
  },
  // Who reaches the host, per chat (the proxy can't say which chat it was): something in the
  // chat's VM that just asked its proxy for it (the app, a dev server, a container), else the
  // agent's step that names it.
  steps: (chats, host, port) => chats.flatMap((c) => {
    const label = backend(c.agentName).label;
    const lines = c.vm?.askedFor?.(host, port) ? [`From a program in this chat's VM (the app, a server or a container), not ${label}'s step`]
      : stepLines([...(c.steps?.values() || [])], host, label);
    return chats.length > 1 && lines.length ? [`In the chat in ${tildeHome(c.cwd)}:`, ...lines] : lines;
  }),
  seen: (chats, line, how = 'read') => { for (const c of chats) c.emit({ type: 'note', text: `Network: ${line} (${how})` }); },
  sendAlways: () => parseDomains(process.env.AGENT_SEND_HOSTS),
  addSendAlways: (rule) => {
    const hosts = parseDomains(process.env.AGENT_SEND_HOSTS);
    if (!hosts.includes(rule)) saveSettings({ AGENT_SEND_HOSTS: [...hosts, rule].join(', ') });
  },
  // An allowed host this machine can't reach (lib/host-door.mjs tlsProblem): you see why, and a
  // chat at work hears it in its next Clearsky command, so it stops looking for the fault in the app.
  warn: (chats, line) => {
    for (const c of chats) {
      c.emit({ type: 'note', text: `Network: ${line}` });
      if (!acpChats.get(c.id)?.busy) continue;
      if (!doorNotes.has(c.id)) doorNotes.set(c.id, new Map());
      doorNotes.get(c.id).set(`${line.split(':')[0]} unreachable`, `Clearsky: ${line}`);
    }
  },
  // A registry your Docker or Podman is logged in to: the VM gets its images through your Docker
  // (lib/app/chat-builds.mjs), so its own pull there is turned away at once instead of asking.
  refuse: (host, port) => port === 443 && vmSupport().ok && loginRegistries().has(host),
});

const doorNotes = new Map(); // chat id → Map(rule → text): hosts allowed while the chat worked, not told yet
// What a chat's Clearsky command (lib/broker.mjs) adds to its output (lib/host-door.mjs).
export async function brokerNotes(key, { code, vm } = {}) {
  const c = chatByKey(key);
  return c ? commandNotes({ door: hostDoor, id: c.id, untold: doorNotes, code, vm }) : '';
}

// ---------------------------------------------------------------- background jobs and the watchdog
// Chats stopped on long tasks: a turn that waits on a 20-minute build or a CI run runs into its
// limits, or Copilot gives up on the wait. So a long command runs as a background job
// (lib/jobs.mjs, `bg <command>`), the chat ends its turn, and Clearsky wakes it with the result.
// And a chat that stops before its task is done gets a nudge to go on (lib/watchdog.mjs).
export const jobs = new Jobs({ file: join(dirname(stateFile), 'jobs.json'), logDir: () => join(agentTmp(), 'jobs'), run: runJob, resume: resumeVmJob, onEnd: jobEnded });
export function jobEnded(job) {
  console.log(`clearsky: background job ${job.where} -> ${job.state}${job.code != null ? ` (exit ${job.code})` : ''}`);
  const c = acpChats.get(job.chat);
  c?.emit({ type: 'note', text: `Job ${job.id} ${job.state === 'done' ? 'finished' : job.state}: ${shellLine(job.argv).slice(0, 120)}` });
  tellChat(job.chat, `${AUTO_MARK}${jobReport(job, jobs.tail(job.id, 40, 16 * 1024), { tilde: tildeHome })}`, { ...job.ctx, onSent: () => jobs.told(job.id) });
}
// The `bg` and `jobs` doors (lib/broker.mjs, scripts/sandbox-bin/bg and jobs).
function jobsDoor({ key, tool, where, argv, cwd, java }) {
  const c = chatByKey(key);
  if (!c) return { code: 1, stdout: '', stderr: 'Clearsky: this chat is closed.\n' };
  if (tool === 'bg') {
    const job = jobs.start({ chat: c.id, where, argv, cwd, ctx: { options: c.options, cwd: c.cwd } });
    if (java?.startsWith('/usr/lib/jvm/')) job.java = java;
    c.emit({ type: 'note', text: `Job ${job.id} started ${where === 'sandbox' ? 'in the sandbox' : where === 'vm' ? 'in the VM' : 'outside the sandbox'}: ${shellLine(argv).slice(0, 120)}` });
    return { code: 0, stderr: '', stdout: `Started background job ${job.id}. Its output goes to ${tildeHome(job.log)}.\n`
      + 'End your turn now (say what you are waiting for): Clearsky wakes you in this chat with the result when it ends. '
      + `Meanwhile \`jobs log ${job.id}\` shows its output so far; don't wait for it with sleep.\n` };
  }
  const [cmd = 'list', id, n] = argv;
  if (cmd === 'list' || cmd === 'ls') {
    const mine = jobs.list(c.id).slice(0, 15);
    return { code: 0, stderr: '', stdout: mine.length ? `${mine.map((j) => { const v = jobView(j); return `${j.id}  ${v.state}${j.code != null ? ` (exit ${j.code})` : ''}  ${j.where}  ${Math.round(v.ms / 1000)}s  ${v.command}`; }).join('\n')}\n` : 'No background jobs in this chat.\n' };
  }
  const job = id && jobs.get(id);
  if (!job || job.chat !== c.id) return { code: 1, stdout: '', stderr: `Clearsky: no job ${id || ''} in this chat (\`jobs\` lists them).\n` };
  if (cmd === 'log') return { code: 0, stderr: '', stdout: `${tailOf(job.log, Math.min(Math.max(Number(n) || 60, 1), 2000), 512 * 1024)}\n` };
  if (cmd === 'stop') return jobs.stop(job.id) ? { code: 0, stderr: '', stdout: `Stopping ${job.id}.\n` } : { code: 1, stdout: '', stderr: `Clearsky: ${job.id} isn't running.\n` };
  return { code: 2, stdout: '', stderr: 'usage: jobs [list] | jobs log <id> [lines] | jobs stop <id>\n' };
}

// Messages Clearsky sends a chat on its own (a job's result, a nudge): one turn at a time, after
// the chat's own; a chat whose Copilot closed meanwhile is resumed, as your next message would.
const autoInbox = new Map(); // chat → [{ text, ctx }]
const autoBusy = new Set();
function tellChat(id, text, ctx = {}) {
  autoInbox.set(id, [...(autoInbox.get(id) || []), { text, ctx }]);
  setImmediate(() => pumpChat(id));
}
async function pumpChat(id) {
  const c = acpChats.get(id);
  if (autoBusy.has(id) || c?.busy || c?.waiting.size || startingChats.has(id)) return; // its turn's end comes back here
  const q = autoInbox.get(id);
  if (!q?.length) return;
  autoInbox.delete(id);
  const ctx = Object.assign({}, ...q.map((x) => x.ctx));
  const options = c?.options || ctx.options, cwd = c?.cwd || ctx.cwd;
  if (!options || !cwd || !isDir(cwd)) { console.log('clearsky: a chat to wake has no mode or folder any more; left for its next message'); return; }
  autoBusy.add(id);
  try {
    const info = await agentInfo();
    if (!info.available) throw new Error('Copilot CLI not found');
    // A chat that goes on in a new Copilot gets the sandbox's rules again, as for your message.
    const hint = sandboxHintFor(options.permission);
    const owed = hint && (!c || c.agent.closed || hintOwed.has(id));
    hintOwed.delete(id);
    const message = q.map((x) => x.text).join('\n\n');
    const prompt = owed ? `${UPDATE_INTRO}${hint}${MSG_MARK}${message}` : message;
    forgetSessions();
    // Nobody watches yet: an open page sees the chat working and follows it (attachChat).
    await acpTurn({ chat: id, options, prompt, resumeId: id, cwd, emit: () => {}, res: { on() {} }, bin: info.bin, auto: true });
    for (const x of q) x.ctx.onSent?.();
  } catch (e) {
    console.log(`clearsky: waking a chat didn't work: ${e.message}`);
  } finally { autoBusy.delete(id); }
  setImmediate(() => pumpChat(id));
}

// Run your hooks in the chat's sandbox after a turn that changed files. True: the check failed
// and the chat was asked to fix it.
async function endHooks(c, cfg, paths) {
  if (!c.agent?.inSandbox || c.agent.closed) { c.emit({ type: 'note', text: 'Hooks: not run, they run only in the sandbox.' }); return false; }
  const run = sandboxRun(c), files = hookFiles(paths, c.cwd, existsSync);
  if (cfg.afterEdit && files.length) {
    const r = await runHook(run, cfg.afterEdit, files);
    c.emit({ type: 'note', text: `Hook after edits: ${r.code ? `failed (exit ${r.code}): ${hookTail(r.out, 3, 300)}` : `done on ${files.length} file${files.length === 1 ? '' : 's'}`}` });
  }
  if (!cfg.beforeDone) return false;
  c.check = { state: 'running', at: Date.now() };
  const r = await runHook(run, cfg.beforeDone, files);
  c.check = { state: r.code ? 'failed' : 'passed', at: Date.now() };
  logWrite(agentLogFile, { where: 'check', what: cfg.beforeDone.slice(0, 200), target: c.cwd.replace(homedir(), '~'), repo: [...(gitRepos(c.cwd) || [])][0] || null, chats: [chatRef(c)], decided: r.code ? 'failed' : 'passed', code: r.code || 0 });
  if (!r.code) { c.emit({ type: 'note', text: `Hook before done: passed (${cfg.beforeDone.slice(0, 80)})` }); return false; }
  c.hookTries = (c.hookTries || 0) + 1;
  if (c.hookTries > cfg.retries) { c.emit({ type: 'note', text: `Hook before done: still failing (exit ${r.code}) after ${cfg.retries} tries; over to you.` }); return false; }
  c.emit({ type: 'note', text: `Hook before done: failed (exit ${r.code}); asking ${backend(c.agentName).label} to fix it (${c.hookTries} of ${cfg.retries}).` });
  tellChat(c.id, `${AUTO_MARK}${failText(cfg.beforeDone, r, { tries: c.hookTries, retries: cfg.retries })}`);
  return true;
}

// The review loop at a turn's end (lib/review-loop.mjs): a chat that said it's done, or that
// changed its code after a "fix first", gets the next review round now, in this turn's time.
// True: the chat was sent findings or told to stop (afterTurn sees that waiting).
async function autoReview(c, { done }) {
  if (!c.agent?.inSandbox || c.agent.closed || !reviewRounds()) return false;
  // A talk you chose stays out of the loop. Any other chat that says it's done with a change in its
  // repo is work, however it was started (a blank chat asked to build something): it becomes a task.
  const kind = chatKind(c.id);
  if (kind !== 'task') {
    if (!done) return false;
    if (localState.chatKinds(stateFile)[c.id] === 'talk') {
      if (!c.talkNoted) { c.talkNoted = true; c.emit({ type: 'note', text: 'Review: not started, you made this chat a talk. Make it a task (chat header) to have its work reviewed.' }); }
      return false;
    }
    const run = sandboxRun(c);
    const root = String((await run('git', ['-C', c.cwd, 'rev-parse', '--show-toplevel'], { timeout: 10_000 }).catch(() => ({ stdout: '' }))).stdout).trim();
    if (!root || !(await changeOf(root, null, { run, maxChars: 1 }).then(() => true, () => false))) return false; // a question, nothing to review
    localState.setChatKind(stateFile, c.id, 'task');
    c.emit({ type: 'note', text: 'Review: this chat changed code and says it\'s done, so it is now a task and its change gets reviewed. Make it a talk (chat header) to leave it out.' });
  }
  const was = localState.chatReviews(stateFile)[c.id];
  if (!done && (!was || was.verdict === 'ready')) return false; // nothing to follow up: no git work for this turn
  const run = sandboxRun(c);
  const root = String((await run('git', ['-C', c.cwd, 'rev-parse', '--show-toplevel'], { timeout: 10_000 }).catch(() => ({ stdout: '' }))).stdout).trim();
  if (!root) return false;
  const id = await changeId(run, root);
  const rec = afterRestart(localState.chatReviews(stateFile)[c.id]);
  const step = nextStep(rec, { id, done, rounds: reviewRounds() });
  if (!step) return false;
  if (step === 'limit') {
    localState.setChatReview(stateFile, c.id, { ...rec, limitAt: id });
    c.emit({ type: 'note', text: `Review: still fix first after ${rec.round} rounds, the limit; over to you. A message of yours allows one more round.` });
    tellChat(c.id, `${AUTO_MARK}${limitMessage({ round: rec.round })}`);
    return true;
  }
  return runRound(c, root, rec, { auto: true });
}

// One review round now, on the chat's change as it is; on "fix first" the chat gets the findings.
// True: the chat was sent findings.
async function runRound(c, root, rec, { auto = true } = {}) {
  // The goal: what the chat's last review was for, else the ticket it was started on or the first
  // one you named in it (a blank chat about a ticket), else what you typed to start it. The typed
  // goal goes along, for when the ticket can't be read.
  const ticket = rec?.ticket || goalTicket({ refs: localState.sessionRefs(stateFile)[c.id], named: localState.chatTickets(stateFile)[c.id], tracker: tracker() });
  const goal = rec?.goal || String(localState.sessionTitles(stateFile)[c.id] || '').trim().slice(0, 600) || null;
  const o = parseReviewArgs([...(ticket ? ['--ticket', ticket] : []), ...(goal ? ['--goal', goal] : []), ...(rec?.base ? ['--base', rec.base] : [])]);
  if (o.error) { c.emit({ type: 'note', text: `Review: not started (${o.error}).` }); return false; }
  c.emit({ type: 'note', text: `Review: a fresh reviewer is reading the change (it sees only the goal and the code). This takes a few minutes; your next message waits for it.` });
  const r = await reviewChange(c, { cwd: root, o, what: `review (${auto ? 'automatic' : 'you moved it to Review'})${ticket ? ` --ticket ${ticket}` : ''}`, auto }, () => {}, () => {});
  if (r.code || !r.v?.ok) { c.emit({ type: 'note', text: `Review round ${r.round || '?'}: didn't finish${r.why ? ` (${String(r.why).slice(0, 200)})` : ''}. It runs again when the chat next says it's done.` }); return false; }
  if (r.v.verdict === 'ready') { const n = r.v.dropped?.length || 0; c.emit({ type: 'note', text: `Review round ${r.round}: ready${n ? ` (${n} finding${n === 1 ? '' : 's'} disproved by the checker)` : ''}.` }); return false; }
  c.emit({ type: 'note', text: `Review round ${r.round} of ${r.limit}: fix first (${r.v.findings.length} finding${r.v.findings.length === 1 ? '' : 's'}); sent to the chat.` });
  tellChat(c.id, `${AUTO_MARK}${findingsMessage(r.rendered, { round: r.round, limit: r.limit })}`);
  return true;
}

// A move on the board (lib/tasks.mjs MOVES), from the stage the page saw. Returns { ok, text } or
// { code, error }. Each move goes to the agent log, so the task's timeline shows it.
export async function moveTask(id, { from, to, note = '', skipCheck = false }) {
  const m = moveOf(from, to);
  if (!m.ok) return { code: 400, error: m.why };
  const c = acpChats.get(id);
  if (!c || c.agent.closed) return { code: 409, needsOpen: true, error: 'this chat isn\'t running in Clearsky right now: open it and send it a message first, then move it' };
  note = String(note || '').trim().slice(0, 1000);
  const log = (extra = {}) => logWrite(agentLogFile, { where: 'move', what: `moved from ${from} to ${to}`, from, to, note: note || null, target: c.cwd.replace(homedir(), '~'), repo: [...(gitRepos(c.cwd) || [])][0] || null, chats: [chatRef(c)], decided: 'done', ...extra });
  const rec = afterRestart(localState.chatReviews(stateFile)[id]);
  const idle = () => !c.busy && !c.waiting.size;
  if (m.does === 'stop') { stopAgent(id); log(); c.emit({ type: 'note', text: 'You stopped this chat from the board.' }); return { ok: true, text: 'Stopped.' }; }
  if (m.does === 'tell') {
    // A ready verdict, or your override, no longer counts: the next PR needs a new review.
    if (rec?.verdict === 'ready') localState.setChatReview(stateFile, id, { ...rec, verdict: null, status: 'moved', forced: false, skipCheck: false, limitAt: undefined });
    log();
    c.emit({ type: 'note', text: `You moved this back to Working${note ? `: ${note}` : ''}.` });
    tellChat(id, `${AUTO_MARK}${movedBackText(note)}`);
    return { ok: true, text: 'Sent back to Working: the chat has your note.' };
  }
  if (m.does === 'findings') {
    if (!rec?.rendered) return { code: 409, error: 'there are no findings from the last review to send again' };
    log();
    tellChat(id, `${AUTO_MARK}${findingsMessage(rec.rendered, { round: rec.round, limit: limitOf(rec, reviewRounds()) })}`);
    return { ok: true, text: 'The last findings went to the chat again.' };
  }
  // The rest look at the chat's change, in its sandbox, while it isn't in a turn.
  if (!c.agent?.inSandbox) return { code: 409, error: 'checks, reviews and overrides run only for chats in the sandbox' };
  if (!idle()) return { code: 409, error: 'the chat is in a turn: wait for it to end, then move it' };
  const run = sandboxRun(c);
  const root = String((await run('git', ['-C', c.cwd, 'rev-parse', '--show-toplevel'], { timeout: 10_000 }).catch(() => ({ stdout: '' }))).stdout).trim();
  if (!root) return { code: 409, error: 'the chat\'s folder isn\'t a git repository' };
  const cid = await changeId(run, root);
  if (!cid) return { code: 409, error: 'couldn\'t work out the chat\'s change' };
  if (m.does === 'force') {
    localState.setChatReview(stateFile, id, { ...(rec || {}), round: rec?.round || 1, changeId: cid, status: 'done', verdict: 'ready', forced: true, skipCheck: !!skipCheck, limitAt: undefined, at: Date.now() });
    log({ change: cid, skipCheck: !!skipCheck });
    c.emit({ type: 'note', text: `You marked this change ready without the reviewers${skipCheck ? ' and without the before-done check' : ''}. Any further edit drops that.` });
    return { ok: true, text: `Ready for this change${skipCheck ? ', reviewers and check skipped' : ', reviewers skipped'}.` };
  }
  // check and review run in the background, as part of a "turn" the page can watch.
  const work = async () => {
    c.busy = true; c.hooking = true;
    try {
      if (m.does === 'check') {
        const cfg = hooksConfig();
        if (!cfg.beforeDone) { c.emit({ type: 'note', text: 'Checks: no before-done check is set (Settings → Agent).' }); return; }
        await endHooks(c, { ...cfg, afterEdit: null }, []);
      } else {
        // From Needs you at the limit, a drop on Review is one more round.
        const r0 = rec?.limitAt ? grantRound(rec) : rec;
        if (r0 !== rec) localState.setChatReview(stateFile, id, r0);
        c.emit({ type: 'note', text: 'Review: you moved this to Review; a fresh reviewer is reading the change.' });
        await runRound(c, root, r0, { auto: false });
      }
    } catch (e) { c.emit({ type: 'note', text: `${m.does === 'check' ? 'Checks' : 'Review'}: ${e.message}` }); }
    finally { c.hooking = false; c.busy = false; setImmediate(() => pumpChat(id)); }
  };
  if (m.does === 'check' && !hooksConfig().beforeDone) return { code: 409, error: 'no before-done check is set: Settings → Agent → Hooks' };
  log({ change: cid });
  work();
  return { ok: true, text: m.does === 'check' ? 'The before-done check is running.' : 'A review round is running.' };
}

export const watchdog = new Watchdog();
// A turn ended: Clearsky's own messages go first; then a chat with a job running waits for it;
// else the watchdog looks at how the turn ended.
function afterTurn(c, { stopReason, error, command }) {
  const id = c.id;
  if (autoInbox.get(id)?.length) { setImmediate(() => pumpChat(id)); return; }
  if (command || jobs.running(id).length) return;
  const reason = watchdog.turnEnded(id, { stopReason, error: error?.message || null, text: c.turnText, stuck: c.stuck, stopped: c.userStopped });
  const w = watchdog.view(id);
  if (reason) c.emit({ type: 'note', text: `Watchdog: ${NUDGE_REASONS[reason]}. Nudging it to go on ${reason === 'stuck' ? 'now' : `in ${w.minutes} min`} unless you write first (${w.nudges + 1} of ${w.max}).` });
  else if (w.gaveUp) c.emit({ type: 'note', text: `Watchdog: still not finished after ${w.max} nudges; over to you.` });
}
// Every 15 seconds: a turn with nothing running and no word for long is stopped (and so nudged);
// due nudges go out to chats that are free.
setInterval(() => {
  const cfg = watchdogSettings();
  if (!cfg.nudges) return;
  for (const c of acpChats.values()) {
    if (c.busy && !c.hooking && !c.stuck && !c.waiting.size && !c.running.size && Date.now() - (c.lastEvent || Date.now()) > cfg.stuckMinutes * 6e4) {
      console.log('clearsky: watchdog: a turn had no word and nothing running, stopping it');
      c.stuck = true;
      c.agent.cancel();
    }
  }
  const free = (id) => { const c = acpChats.get(id); return !!c && !c.agent.closed && !c.busy && !c.waiting.size && !jobs.running(id).length && !autoInbox.get(id)?.length; };
  for (const { id, reason, n, max } of watchdog.due(free)) {
    logEvent(`watchdog nudged a chat (${reason}, ${n} of ${max})`, { echo: false });
    tellChat(id, nudgeText(reason, n, max));
  }
}, 15_000).unref();

// ---------------------------------------------------------------- doors: plugins, review, usage

function pluginDoor(name) {
  const found = doorsByName().get(name);
  return found ? (req) => doorRun(found, req) : null;
}
async function doorRun({ p, door }, { key, name, argv }) {
  const c = chatByKey(key);
  if (!c) return { code: 1, stdout: '', stderr: 'Clearsky: this chat is closed.\n' };
  const line = [name, ...argv].map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');
  const log = (decided, extra = {}) => logWrite(agentLogFile, { where: name, door: p.name, what: line, chats: [chatRef(c)], decided, ...extra });
  if (p.enabled && !p.enabled(process.env)) { log('not set up'); return { code: 1, stdout: '', stderr: `Clearsky: ${p.label} isn't set up yet (Settings → Plugins → ${p.label}).\n` }; }
  const ctx = {
    env: makeContext(p).env, chat: { mode: c.mode },
    ask: ({ title, detail = line, advice } = {}) => askInChat(c, { title: String(title || `${name} as you`), detail, ...(advice && { advice }) }),
    vpn: () => vpn.check(),
  };
  try {
    const r = (await door.run(argv, ctx)) || {};
    const { text, removed } = redact(String(r.stdout ?? ''));
    const max = 200_000, cut = text.length > max;
    log(r.decided || (r.code ? 'failed' : 'ran'), { target: r.target || null, removed });
    return { code: Number.isInteger(r.code) ? r.code : 0, stdout: text ? `${cut ? text.slice(-max) : text}${text.endsWith('\n') ? '' : '\n'}` : '',
      stderr: `${r.stderr || ''}${removed ? `(Clearsky removed ${removed} secret${removed > 1 ? 's' : ''} from this output)\n` : ''}${cut ? '(output cut to its last 200k characters: narrow the query)\n' : ''}` };
  } catch (e) {
    log('failed');
    return { code: 1, stdout: '', stderr: `${name}: ${e.message}\n` };
  }
}
// `review …` from a chat (lib/review.mjs): a proper review by a fresh Copilot, in its own
// sandbox, that gets only the goal and the code. Clearsky works out the diff and reads the
// ticket itself, so nothing of the asking chat (its history, its reasoning) goes along. The
// reviewer may read files in the repo and nothing else: no shell, no edits, no web, no MCPs.
async function reviewRun({ key, argv, cwd, signal }, out, err) {
  const c = chatByKey(key);
  if (!c) { err('Clearsky: this chat is closed.\n'); return 1; }
  const o = parseReviewArgs(argv);
  if (o.help) { out(`${REVIEW_USAGE}\n`); return 0; }
  if (o.error) { err(`review: ${o.error}\n\n${REVIEW_USAGE}\n`); return 2; }
  return (await reviewChange(c, { cwd, o, what: ['review', ...argv].join(' '), signal }, out, err)).code;
}

// One review round of the chat's change (from the door, or by itself at a turn's end: `auto`),
// kept in the chat's review record (lib/review-loop.mjs). Returns { code, v, round, limit, rendered }.
async function reviewChange(c, { cwd, o, what, signal = null, auto = false }, out, err) {
  // git reads the chat's repo inside the chat's sandbox: the repo's settings are the chat's to
  // write, and a diff runs the programs they name (lib/safe-git.mjs).
  const run = sandboxRun(c);
  const root = String((await run('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeout: 10_000 }).catch(() => ({ stdout: '' }))).stdout).trim();
  if (!root) { err('review: not in a git repository\n'); return { code: 1 }; }
  // The round: the change id ties the verdict to exactly the code it judged.
  const id = await changeId(run, root);
  const prev = afterRestart(localState.chatReviews(stateFile)[c.id]);
  const rounds = reviewRounds(), round = roundFor(prev, id), limit = limitOf(prev, rounds);
  if (rounds && round > limit) {
    err(`review: this change has had ${limit} review round${limit === 1 ? '' : 's'}, the limit. Stop changing the code and tell the user what the reviewer still finds; they decide what happens next.\n`);
    return { code: 1, round, limit };
  }
  const log = (decided, extra = {}) => logWrite(agentLogFile, { where: 'review', what, target: root.replace(homedir(), '~'), repo: [...(gitRepos(root) || [])][0] || null, chats: [chatRef(c)], decided, round, change: id, auto, ...extra });
  let change, ticket = null;
  try { change = await changeOf(root, o.base, { run }); } catch (e) { err(`review: ${e.message}\n`); return { code: 1, round, limit }; }
  if (o.ticket) {
    try { ticket = await ticketGoal(o.ticket); } catch (e) {
      if (!o.goal) { err(`review: couldn't read ${o.ticket} (${e.message}); use --goal instead\n`); return { code: 1, round, limit }; }
      err(`Clearsky: couldn't read ${o.ticket} (${e.message}); the reviewers get the goal as typed instead.\n`);
    }
  }
  const keep = (rec) => localState.setChatReview(stateFile, c.id, { round, changeId: id, base: o.base || null, ticket: o.ticket || null, goal: o.goal || null, extra: prev?.extra || 0, at: Date.now(), ...rec });
  // The reviewer runs in the same agent as the chat that asks.
  const rb = backend(c?.agentName);
  if (!rb.find()) { err(`review: ${rb.product} isn't found\n`); return { code: 1, round, limit }; }
  const stages = reviewStages();
  const plan = stages[0].plan;
  const rules = await projectRules(root, change.base, { run }).catch(() => null);
  err(`Clearsky: ${plan.length > 1 ? `${plan.length} fresh reviewers are` : 'a fresh reviewer is'} reading ${change.branch || 'the change'} against ${change.base}${ticket ? ` for ${ticket.key}` : ''} (they see only the goal and the code${rules ? ', and the project\'s review rules' : ''}). This takes a few minutes.\n`);
  // The changed files as they were before, in a folder the reviewers' sandboxes can read.
  const baseDir = join(agentTmp(), 'review', randomBytes(6).toString('hex'));
  const baseFiles = await writeBaseFiles(root, change, baseDir, { run }).catch(() => []);
  // Other branches the project's rules name (release branches that use shared code), copied read only.
  const named = branchRules(rules);
  const branches = named.branches.length
    ? { ...(await writeBranchFiles(root, named, `${baseDir}-branches`, { run }).catch((e) => ({ copies: [], missing: named.branches.map((b) => ({ branch: b, why: e.message })) }))), paths: named.paths }
    : null;
  if (branches) err(`Clearsky: the reviewers also read ${branches.copies.length ? branches.copies.map((x) => x.branch).join(', ') : 'no other branch'}${branches.missing.length ? ` (not copied: ${branches.missing.map((x) => `${x.branch}, ${x.why}`).join('; ')})` : ''}.\n`);
  const roots = [root, ...(baseFiles.length ? [baseDir] : []), ...(branches?.copies.length ? [`${baseDir}-branches`] : [])];
  keep({ status: 'running', verdict: null });
  try {
    const name = (role) => `Review${role === 'all' ? '' : ` (${role === 'disprove' ? 'checker' : role})`}: ${change.branch || 'change'} against ${change.base}`;
    const { v, results, checks, stages: ran } = await runReview({
      stages,
      ctx: { goal: o.goal, ticket, change, notes: o.notes, baseDir, baseFiles, branches, rules },
      ask: (prompt, a) => oneReviewer(c, { rb, ...a, root, roots, baseDir, baseFiles, signal, err, prompt, name: name(a.role) }),
      progress: (text) => err(`Clearsky: ${text}\n`),
    });
    const verdict = v.ok ? (v.verdict === 'ready' ? 'ready' : 'fix first') : null;
    const agents = [...results, ...checks];
    const sum = (k) => agents.reduce((n, r) => n + (r[k] || 0), 0);
    const sessions = agents.map((r) => r.session).filter(Boolean);
    log(v.ok ? 'reviewed' : 'failed', { verdict, findings: v.ok ? v.findings.length : null, dropped: v.ok ? v.dropped?.length || 0 : null, unchecked: !!v.unchecked,
      reviewers: results.map((r) => ({ role: r.role, model: r.model || null, verdict: r.v?.ok ? r.v.verdict : null })),
      items: v.ok ? findingItems(v.findings) : null, disproved: v.ok ? findingItems(v.dropped || [], true) : null,
      disprove: checks.length ? checks.map((x) => ({ model: x.model || null, ok: !!x.v?.ok })) : null, full: ran > 1 || stages[0].plan.some((p) => p.role === 'contracts'), rules: !!rules, branches: branches?.copies.map((x) => x.branch) || null,
      corrections: sum('corrections'), steps: sum('steps'), allowed: sum('allowed'), denied: sum('denied'), session: sessions[0] || null, sessions });
    console.log(`clearsky: review ${verdict || 'no verdict'}, ${results.length} reviewer${results.length === 1 ? '' : 's'}${checks.length ? `, ${v.dropped?.length || 0} disproved` : ''}, ${sum('steps')} steps, ${sum('corrections')} corrections`);
    if (!v.ok) {
      const stuck = results.find((r) => !r.v?.ok);
      const why = stuck?.refused?.length
        ? `A reviewer kept asking for things outside what it may read (${[...new Set(stuck.refused)].slice(0, 3).join('; ')}).`
        : `An answer couldn't be read after ${stuck?.corrections || 0} ${stuck?.corrections === 1 ? 'try' : 'tries'} to correct it: ${v.error}.`;
      keep({ status: 'failed', verdict: null });
      out(`The review didn't finish. ${why} This is not a verdict: run review again; if it happens again, tell the user.\n`);
      return { code: 1, v, round, limit, why };
    }
    const rendered = renderVerdict(v);
    // The findings are kept for a "fix first", so a move to Fix on the board can send them again.
    keep({ status: 'done', verdict: v.verdict, findings: v.findings.length, ...(v.verdict === 'fix_first' && { rendered: rendered.slice(0, 6000) }) });
    out(`Review round ${round}${rounds ? ` of ${limit}` : ''}.\n\n${rendered}\n`);
    if (change.cut) err('(the diff was long, so the reviewers read the rest from the repo)\n');
    return { code: 0, v, round, limit, rendered };
  } catch (e) {
    log('failed', {});
    keep({ status: 'failed', verdict: null });
    err(`review: ${signal?.aborted ? 'stopped' : e.message}\n`);
    return { code: 1, round, limit, why: e.message };
  } finally {
    for (const d of [baseDir, `${baseDir}-branches`]) try { rmSync(d, { recursive: true, force: true }); } catch { /* gone */ }
  }
}

// One fresh agent of a review (a reviewer, or the one that tries to disprove the findings), read
// only in the repo (and the base copies): its prompt, refusals said in the asking chat and worked
// around at most twice, then up to MAX_CORRECTIONS asks for a readable answer, which `parse`
// checks and `correct` asks for again. Returns { role, model, v, session, steps, allowed, denied,
// corrections, refused }.
async function oneReviewer(c, { rb, role, model, root, roots, baseDir, baseFiles, prompt, name, signal, err, parse, correct }) {
  const who = role === 'all' ? 'the reviewer' : role === 'disprove' ? 'the checker' : `the ${role} ${['contracts', 'claims'].includes(role) ? 'hunter' : 'reviewer'}`;
  const args = rb.args({ permission: 'read', model, deny: ['url'] });
  const agent = await startAgent(null, args, root, { sandbox: true, permission: 'read', model, agent: rb.name });
  const r = { role, model, v: null, session: null, steps: 0, allowed: 0, denied: 0, corrections: 0, refused: [] };
  // Copilot ends its whole turn ("Operation cancelled by user") when a tool call is refused, so
  // each refusal is said in the asking chat, and the reviewer is told to carry on without it.
  agent.onPermission = async (p) => {
    const once = (p.options || []).find((x) => x.kind === 'allow_once');
    const no = (p.options || []).find((x) => x.kind === 'reject_once');
    const d = reviewDecision(p, roots);
    const ok = once && d.ok;
    r[ok ? 'allowed' : 'denied']++;
    if (!ok) { r.refused.push(d.what); err(`Clearsky: ${who} asked to ${d.what}; it may only read this repo, so that was refused.\n`); }
    return ok ? { outcome: 'selected', optionId: once.optionId } : no ? { outcome: 'selected', optionId: no.optionId } : { outcome: 'cancelled' };
  };
  let text = '';
  agent.onUpdate = (u) => {
    if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') text += u.content.text;
    if (u.sessionUpdate === 'tool_call') { r.steps++; if (r.steps % 10 === 0) err(`Clearsky: ${who} has read ${r.steps} things so far…\n`); }
  };
  const stop = () => agent.close();
  signal?.addEventListener('abort', stop);
  const timer = setTimeout(stop, 20 * 6e4);
  // The answer so far, checked (lib/review.mjs parseVerdict, parseChecks): only a well-formed block counts.
  const checked = () => parse(text);
  try {
    r.session = await agent.start(root);
    localState.setSessionName(stateFile, r.session, name);
    forgetSessions();
    await agent.prompt(prompt);
    for (let round = 0; round < 2 && !checked().ok && r.refused.length && !agent.closed && !signal?.aborted; round++) {
      const seen = r.refused.length;
      text += '\n';
      await agent.prompt(`That was refused: you asked to ${r.refused.at(-1)}. You may only read and search files in ${roots.join(' and ')}; no commands, no git, no other folders.${baseFiles.length ? ` The changed files as they were before are in ${baseDir}.` : ''} Carry on from what you can read, and finish with the block you were asked for.`);
      if (r.refused.length === seen) break;
    }
    for (let v = checked(); !v.ok && r.corrections < MAX_CORRECTIONS && !agent.closed && !signal?.aborted; v = checked()) {
      r.corrections++;
      text += '\n';
      await agent.prompt(correct(v.error));
    }
    r.v = checked();
  } catch (e) {
    r.v = { ok: false, error: signal?.aborted ? 'stopped' : e.message };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    agent.close();
  }
  return r;
}

// The last looked-up dollar rate (Settings → Agent, live rate), without asking again.
export function readFx() {
  if (process.env.CLEARSKY_FX_LIVE !== 'on') return null;
  try { return JSON.parse(readFileSync(join(homedir(), '.cache', 'clearsky', 'fx.json'), 'utf8')); } catch { return null; }
}

// What a chat's work cost, split the way a ticket records it: the chat itself (implementation)
// and the reviewers it ran with `review` (code review), each from its own session log.
export function chatCredits(id, model = null) {
  const home = join(homedir(), '.copilot');
  const ok = (x) => /^[\w-]{8,64}$/.test(x || '');
  const reviews = readWrites(agentLogFile, { chat: id, limit: 3000 }).filter((e) => e.where === 'review').flatMap((e) => (Array.isArray(e.sessions) ? e.sessions : [e.session])).filter(ok);
  return creditSplit([
    { kind: 'implementation', usage: ok(id) ? sessionUsage(home, id) : null, model },
    ...[...new Set(reviews)].map((r) => ({ kind: 'code review', usage: sessionUsage(home, r), model: process.env.AGENT_REVIEW_MODEL?.split(',').map((m) => m.trim()).filter(Boolean).join(', ') || null })),
  ]);
}

// `usage` from a chat: the line for the end of its PR description (lib/disclosure.mjs), from
// the chats' own session logs; `usage --fields` gives it as Jira field values too. Only when
// you switched it on in Settings → Agent.
function usageRun({ key, argv = [] }) {
  const c = chatByKey(key);
  if (!c) return { code: 1, stdout: '', stderr: 'Clearsky: this chat is closed.\n' };
  if (c.agentName !== 'copilot') return { code: 1, stdout: '', stderr: `Clearsky: usage is only counted for Copilot chats so far, not ${backend(c.agentName).label}; leave the line out.\n` };
  if (process.env.AGENT_DISCLOSE !== 'on') return { code: 1, stdout: '', stderr: 'Clearsky: saying what did the work is off (Settings → Agent); leave the line out.\n' };
  const split = chatCredits(c.id, c.model);
  return { code: 0, stdout: `${argv.includes('--fields') ? disclosureFields(split) : disclosureLine(split)}\n`, stderr: '' };
}

// ---------------------------------------------------------------- short-lived agents

// One prompt and its answer, changing nothing: the stand-up summary with Claude Code (Copilot
// has `-p` for that).
export async function oneShot(bin, prompt, { model, timeoutMs = 120_000 } = {}) {
  const b = backend();
  const agent = await startAgent(bin, b.args({ permission: 'read', model }), chatCwd(), { permission: 'read', model, agent: b.name });
  let text = '';
  agent.onUpdate = (u) => { if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') text += u.content.text; };
  const timer = setTimeout(() => agent.close(), timeoutMs);
  try { await agent.start(chatCwd()); await agent.prompt(prompt); } finally { clearTimeout(timer); agent.close(); }
  if (!text.trim()) throw new Error(`${b.label} gave no answer`);
  return text.trim();
}

// Ask an agent which models it has (Settings → Agent): a session started and closed, no prompt.
const probing = new Map();
export function probeModels(name) {
  const b = backend(name);
  if (!probing.has(b.name)) {
    probing.set(b.name, agentModels.probe(b.name, () => startAgent(null, b.args({ permission: 'read' }), chatCwd(), { permission: 'read', agent: b.name }), chatCwd())
      .finally(() => probing.delete(b.name)));
  }
  return probing.get(b.name);
}

// A short-lived agent process (`name`, the default one if null), for listing or reading sessions.
export async function withAgent(name, fn) {
  const agent = await startAgent(null, [], chatCwd(), { agent: name });
  const timer = setTimeout(() => agent.close(), 30_000);
  try { return await fn(agent); } finally { clearTimeout(timer); agent.close(); }
}

// ---------------------------------------------------------------- a turn

function toolDetail(call = {}) {
  const input = call.rawInput;
  if (!input || typeof input !== 'object') return '';
  const text = input.command || input.path || input.url || JSON.stringify(input);
  return String(text).slice(0, 400);
}

// Files a chat creates or edits, for its Outputs: the paths only, when the step went through.
function noteFiles(c, u) {
  if (u.sessionUpdate === 'tool_call' && ['edit', 'delete', 'move'].includes(u.kind)) {
    const paths = [...(u.locations || []).map((l) => l?.path), u.rawInput?.path, u.rawInput?.file_path].filter((x) => typeof x === 'string' && x.startsWith('/'));
    if (paths.length) (c.fileCalls ||= new Map()).set(u.toolCallId, { paths: [...new Set(paths)], kind: u.kind });
    return;
  }
  const f = c.fileCalls?.get(u.toolCallId);
  if (!f || u.sessionUpdate !== 'tool_call_update') return;
  if (Array.isArray(u.locations)) for (const l of u.locations) if (typeof l?.path === 'string' && l.path.startsWith('/') && !f.paths.includes(l.path)) f.paths.push(l.path);
  if (!['completed', 'failed'].includes(u.status)) return;
  c.fileCalls.delete(u.toolCallId);
  if (u.status !== 'completed') return;
  if (f.kind !== 'delete') for (const path of f.paths) (c.turnFiles ||= new Set()).add(path);
  for (const path of f.paths.slice(0, 20)) logWrite(agentFilesFile, { where: 'file', what: path, kind: f.kind === 'delete' ? 'deleted' : 'wrote', chats: [chatRef(c)], decided: 'done' });
}

// Builds and test runs in a chat, for its map (lib/map.mjs): the command, how it ended and how
// long it took, logged like the agent's writes. Nothing else about the step is kept.
function noteBuild(c, u) {
  const cmd = u.rawInput?.command;
  if (u.sessionUpdate === 'tool_call' && u.kind === 'execute' && typeof cmd === 'string') {
    const kind = buildKind(cmd);
    if (kind) (c.builds ||= new Map()).set(u.toolCallId, { cmd: redact(cmd.replace(/\s+/g, ' ').trim().slice(0, 200)).text, kind, at: Date.now() });
    return;
  }
  const b = c.builds?.get(u.toolCallId);
  if (!b || u.sessionUpdate !== 'tool_call_update' || !['completed', 'failed'].includes(u.status)) return;
  c.builds.delete(u.toolCallId);
  logWrite(agentLogFile, { where: 'build', what: b.cmd, kind: b.kind, target: c.cwd.replace(homedir(), '~'), repo: [...(gitRepos(c.cwd) || [])][0] || null,
    chats: [chatRef(c)], decided: u.status === 'completed' ? 'passed' : 'failed', ms: Date.now() - b.at });
}

const startingChats = new Map(); // chat → while its Copilot starts
export async function acpTurn({ chat, options, prompt, resumeId, cwd, emit, res, bin, scope = [], auto = false, agent: agentPick = null, images = [], unattended = false }) {
  // One turn at a time in a chat: a message that comes while Clearsky's own turn runs (a job's
  // result, a nudge), or while the chat's Copilot starts, waits for it.
  for (;;) {
    const b = acpChats.get(chat);
    if (b?.busy) { await followTurn(b, emit, res); continue; }
    if (startingChats.has(chat)) { await startingChats.get(chat); continue; }
    break;
  }
  // Changing the folders in Settings starts the chat's Copilot again (resuming it) on its next turn.
  // Changing a chat's own folders (its side panel) does the same.
  const extra = chatFolders(chat);
  const dirs = [...agentFolders(), ...extra, agentTmp(), memory.memoryDir()].map((f) => untilde(f)).filter(isDir);
  // The chat's agent: the one it runs in already, else your pick for a new chat, else the rules.
  const name = acpChats.get(chat)?.agentName || (resumeId && sessionAgent(resumeId)) || (AGENTS[agentPick] ? agentPick : null)
    || chatAgent(chat, { cwd, repos: scope.filter((x) => x.repo).map((x) => x.repo) });
  const b = backend(name);
  const args = b.args({ ...options, folders: dirs });
  // Sandboxed mode always runs in srt; the others when Settings → Agent → Sandbox says so.
  const sandbox = !!copilot.PERMISSIONS[options.permission]?.sandbox || process.env.AGENT_SANDBOX === 'srt';
  const sig = JSON.stringify([b.name, args, dirs, options.permission, options.model, sandbox, process.env.AGENT_DOMAINS, process.env.AGENT_FOLDERS]);
  let c = acpChats.get(chat);
  // A new Copilot for the same chat keeps its VM, and the repos and Jira projects it works on.
  let keep = {};
  if (c && (c.sig !== sig || c.agent.closed)) { resumeId = c.agent.sessionId; keep = { vm: c.vm, repos: c.repos, jira: c.jira, tickets: c.tickets }; c.agent.close(); acpChats.delete(chat); c = null; }
  let started = null;
  if (!c) startingChats.set(chat, new Promise((d) => { started = d; }));
  try { if (!c) {
    const agent = await startAgent(b.name === backend().name ? bin : null, args, cwd, { sandbox, folders: extra, permission: options.permission, model: options.model, dirs, agent: b.name });
    c = { agent, agentName: b.name, sig, cwd, vm: keep.vm || takeParkedVm(chat) || null, repos: keep.repos || new Set(), jira: keep.jira || new Set(), tickets: keep.tickets || new Set(), waiting: new Map(), pending: new Map(), approved: new Set(), running: new Set(), steps: new Map(), shared: new Set(), lastUsed: Date.now() };
    liveOutput(c);
    bindVm(c);
    const id = await agent.start(cwd, resumeId);
    c.id = id;
    // The models it offers, for Settings and the model pickers.
    agentModels.remember(b.name, agent.opened, { version: agent.init?.agentInfo?.version || null });
    // Its conversation: what the agent replayed while loading it (or nothing, a new chat), kept
    // current from here on, so opening it never asks another agent to replay it. Unknown when
    // the agent couldn't load the chat it was asked to resume.
    if (!resumeId || id === resumeId) { keepConversation(c, agent.replayed || []); noteLogStamp(c); }
    // Its repos are the ones its folder has now, before its first turn; a chat seen before keeps its list.
    c.scope = chatScope.scopeOf(scopesFile, id) || chatScope.saveScope(scopesFile, id, await chatScope.scopeSnapshot(cwd, gitReposLater));
    for (const r of c.scope['+'] || []) c.repos.add(r);
    acpChats.set(id, c);
    localState.setSessionAgent(stateFile, id, b.name);
    // A new chat gets Copilot's own session id; the panel keeps using that from now on.
    if (id !== chat) emit({ type: 'session', id });
    emit({ type: 'agent', name: b.name });
  } } finally { if (started) { startingChats.delete(chat); started(); } }
  c.lastUsed = Date.now();
  // Started by a schedule or a watch: nobody watches it (lib/app/unattended.mjs) until a message of yours.
  if (!auto) markUnattended(c, unattended);
  c.mode = options.permission;
  c.model = options.model || null;
  c.options = options; // for Clearsky's own turns in this chat (a job's result, a nudge)
  // What this chat is about (the items it was started with, the tickets you named): its writes
  // to those go through without asking.
  for (const x of scope) {
    if (x.kind === 'issue') { c.jira.add(x.key.split('-')[0]); c.tickets.add(x.key); }
    else if (x.repo) c.repos.add(x.repo.toLowerCase());
  }
  const { agent } = c;
  // Events go to whichever page is watching this chat; none while you look at another one.
  c.watchers.add(emit);
  if (agent.commands) { agentCommands = agent.commands; emit({ type: 'commands', commands: agent.commands }); }
  agent.onUpdate = (u) => {
    if (u.sessionUpdate === 'available_commands_update') { agentCommands = agent.commands; c.emit({ type: 'commands', commands: agent.commands }); return; }
    // A step you allowed has finished: its GitHub changes ask again (see githubAsk).
    if (u.sessionUpdate === 'tool_call_update' && ['completed', 'failed'].includes(u.status)) { c.approved.delete(u.toolCallId); c.running.delete(u.toolCallId); c.steps.delete(u.toolCallId); }
    else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      c.running.add(u.toolCallId);
      // What the step is, for the host door's card (lib/host-door.mjs, stepLines).
      const was = c.steps.get(u.toolCallId) || {};
      c.steps.set(u.toolCallId, { title: u.title ?? was.title, kind: u.kind ?? was.kind, input: u.rawInput ?? was.input });
    }
    noteBuild(c, u);
    noteFiles(c, u);
    if (c.history) { c.collect(u); c.historyN++; }
    // For the watchdog: when it last did anything, and what it said after its last step.
    c.lastEvent = Date.now();
    if (u.sessionUpdate === 'tool_call') c.turnText = '';
    else if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') c.turnText += u.content.text;
    const e = chatEvent(u);
    if (e?.type === 'plan') c.plan = e.entries;
    // A /compact turn's own words wait for its end: "Nothing to compact" isn't shown as said.
    if (e?.type === 'text' && c.heldText) { c.heldText.push(e.text); return; }
    if (e && ((e.type !== 'text' && e.type !== 'thought') || e.text)) c.emit(e);
  };
  const autoAllow = copilot.PERMISSIONS[options.permission]?.autoAllow || [];
  agent.onPermission = (p) => new Promise((done) => {
    // One log line per question, without its content: the mode, the kind of step, the input's
    // field names and how it was answered, to see why something did or didn't ask.
    const resolve = (answer) => {
      console.log(`clearsky: permission mode=${options.permission || 'ask'} kind=${p.toolCall?.kind || '?'} input=${Object.keys(p.toolCall?.rawInput || {}).join('+') || '-'} -> ${answer.rule || 'you'}`);
      done(answer.rule ? { outcome: answer.outcome, optionId: answer.optionId } : answer);
    };
    const once = (p.options || []).find((o) => o.kind === 'allow_once');
    if (once && (autoAllow.includes('*') || autoAllow.includes(p.toolCall?.kind))) return resolve({ outcome: 'selected', optionId: once.optionId, rule: 'mode' });
    // Sandboxed: srt is the fence, so every step inside it runs. What leaves it (a push, a GitHub
    // or Jira change, `outside`) goes through Clearsky's doors, which ask you (lib/broker.mjs).
    if (once && options.permission === 'sandboxed' && c.agent.sandboxed) return resolve({ outcome: 'selected', optionId: once.optionId, rule: 'sandboxed' });
    // A new Jira ticket: Clearsky's ticket card asks for it (project, fix version, Create or Deny),
    // so the agent's own question about the same step would make you answer twice.
    if (once && c.agent.sandboxed && typeof p.toolCall?.rawInput?.command === 'string' && ticketCreateStep(p.toolCall.rawInput.command, tracker())) return resolve({ outcome: 'selected', optionId: once.optionId, rule: 'ticket-card' });
    const id = randomBytes(6).toString('hex');
    const ev = { type: 'permission', id, title: p.toolCall?.title || 'Copilot wants to use a tool', kind: p.toolCall?.kind,
      detail: toolDetail(p.toolCall), options: (p.options || []).map((o) => ({ id: o.optionId, name: o.name, kind: o.kind })) };
    c.waiting.set(id, (answer) => {
      c.pending.delete(id);
      const opt = (p.options || []).find((o) => o.optionId === answer.optionId);
      if (/^allow/.test(opt?.kind || '') && p.toolCall?.toolCallId) c.approved.add(p.toolCall.toolCallId);
      resolve(answer);
    });
    c.pending.set(id, ev);
    c.emit(ev);
  });
  // Switching chats or reloading the page leaves the turn running; Stop ends it.
  res.on('close', () => c.watchers.delete(emit));
  c.busy = true;
  c.turnNo = (c.turnNo || 0) + 1; // a page on this chat sees a turn it didn't start (lib/app/chat-sessions.mjs)
  c.turnLog = []; // what this turn has shown so far, for a page that comes back to it
  c.turnFiles = new Set(); // files this turn changed, for your hooks
  if (!auto) c.hookTries = 0; // a message of yours: the check may ask for fixes again
  if (!auto) { // a message of yours after the review limit allows one more round
    const more = grantRound(localState.chatReviews(stateFile)[c.id]);
    if (more) localState.setChatReview(stateFile, c.id, more);
  }
  c.plan = null; // a turn's plan is its own; one from an earlier turn isn't shown as this one's
  let turnOver;
  c.turnDone = new Promise((d) => { turnOver = d; });
  Object.assign(c, { turnText: '', lastEvent: Date.now(), userStopped: false, stuck: false, auto });
  watchdog.cancel(c.id);
  // /compact: Copilot's answer to it isn't a reliable end (sometimes it never comes), so the
  // compaction's own record in the session's log ends the turn.
  const compact = /^\s*\/compact\b/.test(prompt) ? watchCompaction(c, chat) : null;
  // Rewind: the folder as it was before each of your messages (not Clearsky's own turns), and
  // after a rewind, the agent hears of it with your next message.
  if (!compact && !auto) {
    await checkpoints.snapshot(c.id, c.cwd || cwd, typedPart(prompt)).catch((e) => console.log(`clearsky: checkpoint: ${e.message.split('\n')[0]}`));
    const note = checkpoints.takeNote(c.id);
    if (note) prompt = `${note}${MSG_MARK}${prompt}`;
  }
  c.heldText = compact ? [] : null;
  if (c.history) { c.turnAt = c.history.length; c.history.push({ role: 'me', text: typedPart(prompt) }); c.historyN++; }
  let r = null, error = null;
  try { r = await (compact ? Promise.race([agent.prompt(prompt), compact]) : agent.prompt(prompt, images)); } catch (e) { error = e; }
  finally {
    compact?.turnOver();
    // Copilot's "Failed to run /compact: Error: Nothing to compact." (as an error or as its
    // answer) isn't a failure: the chat is already as short as it gets. A quiet note instead.
    if (compact) {
      const said = c.heldText.join('');
      c.heldText = null;
      if (NOTHING_TO_COMPACT.test(error?.message || '') || NOTHING_TO_COMPACT.test(said)) {
        error = null;
        compact.stop();
        c.emit({ type: 'note', text: 'Nothing to compact: this chat is already as short as Copilot can make it.' });
      } else if (said) c.emit({ type: 'text', text: said });
    }
    c.approved.clear(); c.running.clear(); c.steps.clear(); closeCards(c); hostDoor.turnEnded(c.id);
  }
  // Your hooks (lib/hooks.mjs), still as part of the turn so the page shows them: after a turn
  // that changed files; a failed check sends the chat its output (afterTurn sees that waiting).
  const isCommand = /^\s*\//.test(typedPart(prompt));
  const hooks = !isCommand && !error && r?.stopReason === 'end_turn' && c.turnFiles?.size ? hooksConfig() : null;
  let fixing = false;
  if (hooks) {
    c.hooking = true; // the turn stays busy (your next message waits) and the watchdog leaves it be
    fixing = await endHooks(c, hooks, [...c.turnFiles]).catch((e) => { c.emit({ type: 'note', text: `Hooks: ${e.message}` }); return false; });
    c.hooking = false;
  }
  // Then the review loop (lib/review-loop.mjs), once the check passes: a turn that said it's done,
  // or changed the code after a "fix first", gets the next round.
  if (!fixing && !isCommand && !error && r?.stopReason === 'end_turn') {
    c.hooking = true;
    await autoReview(c, { done: saidDone(c.turnText) }).catch((e) => c.emit({ type: 'note', text: `Review: ${e.message}` }));
    c.hooking = false;
  }
  c.busy = false; turnOver();
  // Its conversation, as kept from its turns, is the one to show after a restart too: kept under
  // its log's stamp once the agent has written it out (a later write means one replay, no harm).
  if (c.history) { const { id, cwd: at, history } = c; setTimeout(() => { if (!c.busy && c.history === history) { keepHistory(id, at, history); c.logStamp = logStampOf(id); } }, 3000).unref?.(); }
  // A host allowed in this turn that no command of it told about: the chat hears it now.
  const untold = doorNotes.get(c.id);
  doorNotes.delete(c.id);
  if (untold?.size) tellChat(c.id, [...untold.values()].join('\n'));
  afterTurn(c, { stopReason: r?.stopReason, error, command: isCommand });
  endTurnFeed(c, emit, { stopReason: r?.stopReason, error });
  if (error) throw error;
}
// The turn's end for every page watching it. One that failed ends there too: the page that sent
// the message hears the error from its own request; the others (one that came back to the chat)
// would otherwise wait for an end that never came, "Still working", with your next message
// queued behind it.
export function endTurnFeed(c, emit, { stopReason, error = null }) {
  if (error) {
    c.watchers.delete(emit);
    for (const w of [...c.watchers]) {
      try { w({ type: 'error', message: error.message, at: Date.now() }); w({ type: 'done', stopReason: 'error', turnNo: c.turnNo, at: Date.now() }); } catch { /* that page is gone */ }
    }
  } else c.emit({ type: 'done', stopReason, turnNo: c.turnNo });
  c.watchers.delete(emit);
  c.turnLog = null;
}

// Waits for Copilot's session.compaction_complete (after this point in its log) and says how much it
// removed. If Copilot is still "answering" the /compact turn then, that turn is ended: the
// compaction is done. Gives up after three minutes. `turnOver()` says the turn ended by itself.
const NOTHING_TO_COMPACT = /nothing to compact/i;
function watchCompaction(c, id) {
  const file = join(copilotHome(), 'session-state', c.agent.sessionId || id, 'events.jsonl');
  let from = 0, over = false;
  try { from = statSync(file).size; } catch {}
  const k = (n) => `${Math.round((n || 0) / 1000)}k`;
  const started = Date.now();
  let timer;
  const p = new Promise((done) => {
    timer = setInterval(() => {
      let text = '';
      try { const buf = readFileSync(file); text = buf.subarray(Math.min(from, buf.length)).toString('utf8'); } catch {}
      const line = text.split('\n').find((l) => l.includes('"session.compaction_complete"'));
      if (!line && Date.now() - started < 180_000) return;
      clearInterval(timer);
      let d = {};
      try { d = JSON.parse(line).data || {}; } catch {}
      // After a turn that ended by itself, the note goes to the chat's next turn or nowhere.
      c.emit({ type: 'note', text: !line ? 'Compact: no word from Copilot after 3 minutes'
        : NOTHING_TO_COMPACT.test(d.error || '') ? 'Nothing to compact: this chat is already as short as Copilot can make it.'
        : d.success === false ? `Compact didn't work${d.error ? `: ${d.error}` : ''}`
        : `Compacted: ${k(d.preCompactionTokens)} → ${k(d.postCompactionTokens)} tokens` });
      if (over) return;
      setTimeout(() => { if (!over) { c.agent.cancel(); done({ stopReason: 'end_turn' }); } }, 2000);
    }, 1000);
  });
  p.turnOver = () => { over = true; };
  p.stop = () => { over = true; clearInterval(timer); };
  return p;
}

// Watch a chat that is still running (after switching back to it): its open questions, then
// what it does from now on, until the turn ends.
export function attachChat(chat, req, res) {
  const c = acpChats.get(chat);
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  const send = (e) => { e.at ??= Date.now(); if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(e)}\n`); };
  if (!c?.busy) { send({ type: 'done', turnNo: c?.turnNo }); return res.end(); }
  replayTurn(c, send);
  const emit = (e) => { send(e); if (e.type === 'done') res.end(); };
  c.watchers.add(emit);
  res.on('close', () => c.watchers.delete(emit));
}

// A chat's conversation as Clearsky keeps it while the chat runs here (see the history route).
export function keepConversation(c, messages) {
  for (const m of messages) if (m.role === 'me') m.text = typedPart(m.text);
  c.history = messages;
  c.collect = historyCollector(messages, { live: true });
  c.historyN = 0;
  c.historyOf = randomBytes(4).toString('hex'); // this agent's copy: a new one starts over
}
// The stamp of the chat's log on disk as of its own last write (a few seconds after starting or a
// turn). The log changing at any other time means the session was used elsewhere too (the terminal
// while this chat was open): then this copy is out of date and the chat is read again.
function noteLogStamp(c) {
  const history = c.history;
  setTimeout(() => { if (!c.busy && c.history === history && c.id) c.logStamp = logStampOf(c.id); }, 3000).unref?.();
}
// Only a real log file counts (not the time in the agent's session list, which moves by itself).
const logStampOf = (id) => { const s = historyStamp(id); return s && !s.startsWith('at-') ? s : null; };
export function conversationCurrent(c) {
  if (!c?.history) return false;
  if (c.busy || !c.logStamp) return true; // during a turn its own updates are the news
  const now = logStampOf(c.id);
  return !now || now === c.logStamp;
}

// Its stamp, which changes with every update (the page asks with the one it has).
export const conversationStamp = (c) => (c?.history ? `live-${c.historyOf}-${c.historyN}` : null);
// What to show of it: during a turn, up to that turn, which the page follows live (attachChat
// replays it), so it isn't shown twice.
// The turn's own message (yours, or Clearsky's) is part of that: the live feed only replays what
// the agent did, so leaving it out made your message (and the images in it) vanish until the turn ended.
export const conversationNow = (c) => (c.busy && c.turnAt != null ? c.history.slice(0, c.turnAt + 1) : c.history);

// A chat's events go to every page watching it: the one that sent the message, and any that came
// back to it meanwhile (attachChat, or a message that waits for the turn: followTurn). What a
// turn has shown so far is kept, so one that comes back mid-turn sees it from the start, not only
// what comes after.
const TURN_LOG_MAX = 2000;
export function liveOutput(c) {
  c.watchers = new Set();
  c.turnLog = null;
  c.emit = (e) => {
    const log = c.turnLog;
    if (log && !['done', 'permission'].includes(e.type)) {
      const last = log.at(-1);
      if ((e.type === 'text' || e.type === 'thought') && last?.type === e.type) log[log.length - 1] = { ...last, text: last.text + e.text };
      // A step's updates: the latest stands for it (its output grows with each one).
      else if (e.type === 'tool' && log.some((x) => x.type === 'tool' && x.id === e.id)) { const i = log.findLastIndex((x) => x.type === 'tool' && x.id === e.id); log[i] = { ...log[i], ...Object.fromEntries(Object.entries(e).filter(([, v]) => v != null)) }; }
      else if (log.length < TURN_LOG_MAX) log.push({ ...e, at: e.at ?? Date.now() });
    }
    for (const w of [...c.watchers]) { try { w(e); } catch (err) { console.log(`clearsky: a chat watcher failed: ${err.message}`); } }
  };
  return c;
}
// The turn so far, then its questions still open (answered ones aren't asked again).
export function replayTurn(c, send) {
  for (const e of c.turnLog || []) send(e);
  if (!(c.turnLog || []).some((e) => e.type === 'plan') && c.plan?.length) send({ type: 'plan', entries: c.plan });
  for (const ev of c.pending.values()) send(ev);
}
// Your message came while the chat is still on a turn (one Clearsky started, or one you left):
// show that turn here as it goes, and send the message when it ends. Before, the page only said
// "Thinking" until then, with no sign of what the chat was doing.
export async function followTurn(c, emit, res) {
  emit({ type: 'note', text: `${backend(c.agentName).label} is still on its last turn; your message goes in when that ends.` });
  const tee = (e) => { if (e.type !== 'done' && e.type !== 'error') emit(e); };
  replayTurn(c, tee);
  c.watchers.add(tee);
  const off = () => c.watchers.delete(tee);
  res.on?.('close', off);
  try { await c.turnDone; } finally { off(); }
  emit({ type: 'note', text: 'That turn ended; now your message.' });
}
