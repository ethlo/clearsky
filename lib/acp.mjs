// A minimal Agent Client Protocol client: JSON-RPC 2.0, one message per line over the
// agent's stdin/stdout. Every chat runs this way, with Copilot or Claude Code (lib/agents.mjs):
// when the agent asks before a tool call, the answer comes from buttons in the chat panel.

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { redact } from './redact.mjs';

// Copilot runs in a process group of its own, so closing a chat ends all of it: in the sandbox
// the child is a shell around srt around Copilot, and SIGTERM to the shell alone left Copilot
// running (still "open" in the menu). Clearsky ending takes them along too.
const GROUPS = process.platform !== 'win32';
const running = new Set();
const killAll = (child) => { try { if (GROUPS) process.kill(-child.pid, 'SIGTERM'); else child.kill('SIGTERM'); } catch { /* gone */ } };
process.on('exit', () => { for (const c of running) killAll(c); });

export class AcpAgent {
  // `acp: false` when args already end in --acp (a sandbox wraps the whole command, or the agent
  // is an ACP server anyway). `label` names the agent in errors. `mode`: an ACP session mode to
  // set once a session starts; `dirs`: more folders it may use, if the agent takes them.
  constructor(bin, args, { env, onExit, acp = true, label = 'Copilot', mode = null, dirs = [] } = {}) {
    this.label = label;
    this.mode = mode;
    this.dirs = dirs;
    this.child = spawn(bin, acp ? [...args, '--acp'] : args, { env, stdio: ['pipe', 'pipe', 'pipe'], detached: GROUPS });
    running.add(this.child);
    this.child.on('exit', () => running.delete(this.child));
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = '';
    this.onUpdate = () => {};
    this.onPermission = async () => ({ outcome: 'cancelled' });
    this.closed = false;
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; } // not protocol output
      this.#handle(msg);
    });
    this.child.stderr.on('data', (d) => { this.stderr = (this.stderr + d).slice(-4000); });
    const fail = (why) => {
      this.closed = true;
      for (const { reject } of this.pending.values()) reject(new Error(why));
      this.pending.clear();
      onExit?.();
    };
    this.child.on('error', (e) => fail(e.message));
    this.child.on('close', (code) => fail(`${this.label} stopped (exit ${code})${this.stderr ? `: ${this.stderr.trim().split('\n').slice(-3).join(' ')}` : ''}`));
  }

  #send(msg) {
    if (!this.closed) this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error(`${this.label} is not running`));
      this.pending.set(id, { resolve, reject });
      this.#send({ id, method, params });
    });
  }

  #handle(msg) {
    if (msg.id != null && !msg.method) { // a reply to one of our requests
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) p?.reject(new Error(msg.error.message || `${this.label} error`));
      else p?.resolve(msg.result);
      return;
    }
    if (msg.method === 'session/update') {
      const u = msg.params?.update || {};
      if (u.sessionUpdate === 'available_commands_update') {
        this.commands = (u.availableCommands || []).map((c) => ({ name: c.name, description: c.description || '', hint: c.input?.hint || '' }));
      }
      return this.onUpdate(u);
    }
    if (msg.method === 'session/request_permission' && msg.id != null) {
      Promise.resolve(this.onPermission(msg.params || {}))
        .then((outcome) => this.#send({ id: msg.id, result: { outcome } }))
        .catch(() => this.#send({ id: msg.id, result: { outcome: { outcome: 'cancelled' } } }));
      return;
    }
    // We don't offer file or terminal access to the agent; it uses its own tools.
    if (msg.id != null) this.#send({ id: msg.id, error: { code: -32601, message: `${msg.method} is not supported` } });
  }

  async initialize() {
    this.init ||= await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    return this.init;
  }

  async start(cwd, resumeId) {
    const init = await this.initialize();
    const extra = this.dirs.length && init?.agentCapabilities?.sessionCapabilities?.additionalDirectories ? { additionalDirectories: this.dirs } : {};
    let loaded = false;
    // The conversation the agent replays while loading is kept (this.replayed): Clearsky then
    // keeps it current from the chat's own turns, without asking an agent to replay it again.
    this.replayed = [];
    if (resumeId && init?.agentCapabilities?.loadSession) {
      const was = this.onUpdate, replayed = [];
      this.onUpdate = historyCollector(replayed);
      try {
        this.opened = await this.request('session/load', { sessionId: resumeId, cwd, mcpServers: [], ...extra });
        this.sessionId = resumeId;
        this.replayed = replayed;
        loaded = true;
      } catch { /* start fresh below */ } finally { this.onUpdate = was; }
    }
    // `opened`: what the agent answered, with the models it offers (lib/agent-models.mjs).
    if (!loaded) this.sessionId = (this.opened = await this.request('session/new', { cwd, mcpServers: [], ...extra })).sessionId;
    // Claude Code takes the chat's mode as an ACP session mode (Copilot as flags, with no mode here).
    if (this.mode) await this.request('session/set_mode', { sessionId: this.sessionId, modeId: this.mode });
    return this.sessionId;
  }

  // Every session of this agent on this machine, wherever it was started (CLI, IDE, Clearsky).
  async listSessions({ cwd, max = 500 } = {}) {
    const init = await this.initialize();
    if (!init?.agentCapabilities?.sessionCapabilities?.list) throw new Error(`this ${this.label} version can’t list sessions; update it`);
    const all = [];
    let cursor;
    do {
      const r = await this.request('session/list', { ...(cwd ? { cwd } : {}), ...(cursor ? { cursor } : {}) });
      all.push(...(r?.sessions || []));
      cursor = r?.nextCursor;
    } while (cursor && all.length < max);
    return all;
  }

  // Load a session and collect the conversation Copilot replays while loading it.
  async history(sessionId, cwd) {
    const init = await this.initialize();
    if (!init?.agentCapabilities?.loadSession) throw new Error(`this ${this.label} version can’t reopen sessions; update it`);
    const messages = [];
    this.onUpdate = historyCollector(messages);
    await this.request('session/load', { sessionId, cwd, mcpServers: [] });
    this.onUpdate = () => {};
    return messages;
  }

  // The message, and images you pasted or attached as ACP image blocks when the agent takes them
  // (both Copilot and Claude Code say so in initialize). One that doesn't still gets their paths
  // in the text and can open them with its own tools.
  prompt(text, images = []) {
    const blocks = this.takesImages() ? images.map(imageBlock).filter(Boolean) : [];
    return this.request('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text }, ...blocks] });
  }

  takesImages() { return !!this.init?.agentCapabilities?.promptCapabilities?.image; }

  cancel() {
    this.#send({ method: 'session/cancel', params: { sessionId: this.sessionId } });
  }

  close() {
    this.closed = true;
    this.child.stdin.end();
    killAll(this.child);
  }
}

// Turn an ACP session update into the small events the chat panel understands.
// An image file as an ACP image block, or null: not an image the models read, or too big to send
// (the agents' own limit is about 5 MB of image; a bigger one goes by its path only).
export const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
export const IMAGE_MAX = 5 * 1024 * 1024;
export function imageBlock(path) {
  const mimeType = IMAGE_MIME[extname(String(path)).toLowerCase()];
  if (!mimeType) return null;
  try {
    if (statSync(path).size > IMAGE_MAX) return null;
    return { type: 'image', mimeType, data: readFileSync(path).toString('base64') };
  } catch { return null; }
}

// Builds a conversation (messages of { role: 'me', text } and { role: 'cp', segs }) from session
// updates: the agent's replay of a session, or a chat's own turns as they happen. `live`: the
// steps get their start and end times now (a replay has none; Copilot's log has them).
export function historyCollector(messages, { live = false } = {}) {
  return (u) => {
    const last = messages.at(-1);
    if (u.sessionUpdate === 'user_message_chunk') {
      const text = u.content?.type === 'text' ? u.content.text : '';
      if (last?.role === 'me') last.text += text; else messages.push({ role: 'me', text });
      return;
    }
    const e = chatEvent(u);
    if (!e || ((e.type === 'text' || e.type === 'thought') && !e.text)) return;
    const segs = last?.role === 'cp' ? last.segs : (messages.push({ role: 'cp', segs: [] }), messages.at(-1).segs);
    const prev = segs.at(-1);
    if (e.type === 'text' || e.type === 'thought') { if (prev?.type === e.type) prev.text += e.text; else segs.push(e); return; }
    if (e.type === 'image') { segs.push(e); return; }
    // One plan per answer, kept where it first showed up and brought up to date.
    if (e.type === 'plan') { const p = segs.find((g) => g.type === 'plan'); if (p) p.entries = e.entries; else segs.push(e); return; }
    const t = segs.find((g) => g.type === 'tool' && g.id === e.id);
    if (t) Object.assign(t, Object.fromEntries(Object.entries(e).filter(([, v]) => v != null))); else segs.push(e);
    if (live) {
      const g = t || segs.at(-1);
      g.start ??= Date.now();
      if (['completed', 'failed'].includes(g.status)) g.end ??= Date.now();
    }
  };
}

// One agent update as a line of the chat. Besides its words, plan and steps, the chat shows what
// a terminal would: each step's input (the command, the file) and output (its last few kB, with
// known secrets taken out), the agent's thinking (folded), and pictures or links it answers with.
// Before, a step was only its title, and thinking, pictures and links were dropped.
export function chatEvent(u) {
  const c = u.content;
  switch (u.sessionUpdate) {
    case 'agent_message_chunk':
      if (c?.type === 'image' && typeof c.data === 'string' && c.data.length <= SHOWN_IMAGE_MAX && /^image\/(png|jpeg|gif|webp)$/.test(c.mimeType || '')) return { type: 'image', mime: c.mimeType, data: c.data };
      return { type: 'text', text: contentText(c) };
    case 'agent_thought_chunk': return { type: 'thought', text: contentText(c) };
    case 'tool_call':
    case 'tool_call_update':
      return { type: 'tool', id: u.toolCallId, title: u.title || undefined, kind: u.kind || undefined, status: u.status || undefined,
        input: toolInput(u.rawInput), output: toolOutput(u) };
    // The agent's to-do list (Claude Code's todos, Copilot's plan). Each update is the whole list.
    case 'plan': return { type: 'plan', entries: planEntries(u.entries) };
    default: return null;
  }
}
const SHOWN_IMAGE_MAX = 2_000_000; // base64 characters: a picture the agent shows, kept with the chat
const OUTPUT_MAX = 4000;
const clean = (s, max) => { const t = String(s); return redact(t.length > max ? `…${t.slice(-max)}` : t).text; };
// Text of a content block: text itself, a link as a Markdown link, an embedded text resource.
function contentText(c) {
  if (c?.type === 'text') return c.text || '';
  if (c?.type === 'resource_link' && c.uri) return `[${c.title || c.name || c.uri}](${c.uri})`;
  if (c?.type === 'resource' && typeof c.resource?.text === 'string') return c.resource.text;
  return '';
}
// What a step works on, in a line: its command, file, address or search.
export function toolInput(raw) {
  if (raw == null) return undefined;
  if (typeof raw !== 'object') return clean(raw, 2000);
  const v = raw.command ?? raw.cmd ?? raw.path ?? raw.file_path ?? raw.url ?? raw.query ?? raw.pattern;
  const text = v != null ? (Array.isArray(v) ? v.join(' ') : String(v)) : JSON.stringify(raw);
  return text && text !== '{}' ? clean(text, 2000) : undefined;
}
// What a step gave back: its text output, its file edits as -/+ lines, else its raw output.
export function toolOutput(u) {
  const parts = [];
  for (const x of Array.isArray(u.content) ? u.content : []) {
    if (x?.type === 'content') { const t = contentText(x.content); if (t) parts.push(t); }
    else if (x?.type === 'diff' && x.path) {
      const lines = (t, mark) => (t ? String(t).split('\n').map((l) => `${mark} ${l}`) : []);
      parts.push([x.path, ...lines(x.oldText, '-'), ...lines(x.newText, '+')].join('\n'));
    }
  }
  const raw = u.rawOutput;
  if (!parts.length && raw != null) {
    const t = typeof raw === 'string' ? raw : raw.output ?? raw.stdout ?? raw.content ?? raw.text ?? raw.detailedContent;
    parts.push(typeof t === 'string' ? t : JSON.stringify(raw));
  }
  const text = parts.join('\n').trim();
  return text ? clean(text, OUTPUT_MAX) : undefined;
}

const PLAN_STATUS = new Set(['pending', 'in_progress', 'completed']);
export function planEntries(entries) {
  return (Array.isArray(entries) ? entries : []).slice(0, 50).map((x) => ({
    content: String(x?.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 300),
    status: PLAN_STATUS.has(x?.status) ? x.status : 'pending',
  })).filter((x) => x.content);
}

// How far a plan is, for the chat's row in Work: "step 3 of 7" and what it is on now.
export function planProgress(entries) {
  if (!entries?.length) return null;
  const done = entries.filter((x) => x.status === 'completed').length;
  const now = entries.find((x) => x.status === 'in_progress') || entries.find((x) => x.status === 'pending');
  return { done, total: entries.length, now: done < entries.length ? now?.content || null : null };
}
