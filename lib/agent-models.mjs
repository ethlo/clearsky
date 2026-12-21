// The models an agent offers, as the agent itself lists them, for Settings → Agent and the chat
// box's model picker. Both agents say which models they have when a session starts (ACP: the
// `models` of session/new and session/load, or a `configOptions` entry for the model), so every
// chat that starts keeps the list current, and Settings can ask for it on purpose: a short-lived
// agent that starts a session and stops again, without a prompt (an empty session isn't kept in
// either agent's history).
//
// The lists are kept in ~/.cache/clearsky/agent-models.json, per agent. Until an agent has said,
// Copilot's models are the ones you've used (its config.json) and Claude Code's its aliases.

import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';

export const cacheFile = (env = process.env) => env.CLEARSKY_MODELS_CACHE || join(homedir(), '.cache', 'clearsky', 'agent-models.json');
// Older than this, Settings asks the agent again (in the background) when it is opened.
export const STALE_MS = 24 * 36e5;

const str = (v) => (typeof v === 'string' ? v.trim() : '');
const row = (id, name, description) => (str(id) ? { id: str(id), name: str(name) || str(id), ...(str(description) ? { description: str(description) } : {}) } : null);

// A session/new (or session/load) result → [{ id, name, description? }], [] when it names none.
// Two shapes: `models: { availableModels: [{ modelId, name, description }], currentModelId }`,
// and the newer config options, `configOptions: [{ id: 'model' | category: 'model', options }]`
// where options may come in groups (`{ group, name, options: [...] }`).
export function modelsFrom(result) {
  const out = [];
  const add = (r) => { if (r && !out.some((x) => x.id === r.id)) out.push(r); };
  for (const m of result?.models?.availableModels || []) add(row(m?.modelId, m?.name, m?.description));
  const opt = (result?.configOptions || []).find((o) => o?.category === 'model' || o?.id === 'model');
  const flat = (list) => (Array.isArray(list) ? list : []).flatMap((o) => (Array.isArray(o?.options) ? flat(o.options) : [o]));
  for (const o of flat(opt?.options)) add(row(o?.value, o?.name, o?.description));
  return out;
}
// The model the session started with, if it says.
export const currentFrom = (result) => str(result?.models?.currentModelId) || str((result?.configOptions || []).find((o) => o?.category === 'model' || o?.id === 'model')?.currentValue) || null;

function readCache(file) {
  try { const j = JSON.parse(readFileSync(file, 'utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; }
}

// What the agent last said: { models, current, at } or null.
export function known(agent, { file = cacheFile() } = {}) {
  const e = readCache(file)[agent];
  return e && Array.isArray(e.models) && e.models.length ? e : null;
}

// Keep what an agent said when a session started. Nothing listed: the list stays as it was.
export function remember(agent, result, { file = cacheFile(), now = Date.now(), version = null } = {}) {
  const models = modelsFrom(result);
  if (!models.length) return false;
  const all = readCache(file);
  all[agent] = { models, current: currentFrom(result), at: now, ...(version ? { version } : {}) };
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`);
    renameSync(tmp, file);
  } catch { /* a list we couldn't keep is asked for again next time */ }
  return true;
}

// Ask an agent for its models: `start()` gives a not-yet-started AcpAgent (lib/acp.mjs). It starts
// a session in `cwd`, closes it again, and stops. → the list, or throws with the agent's reason.
export async function probe(agent, start, cwd, { file = cacheFile(), timeoutMs = 45_000 } = {}) {
  const a = await start();
  const timer = setTimeout(() => a.close(), timeoutMs);
  try {
    const init = await a.initialize();
    const result = await a.request('session/new', { cwd, mcpServers: [] });
    if (result?.sessionId && init?.agentCapabilities?.sessionCapabilities?.close) await a.request('session/close', { sessionId: result.sessionId }).catch(() => {});
    if (!remember(agent, result, { file, version: init?.agentInfo?.version || null })) throw new Error(`${a.label} didn't list its models`);
    return known(agent, { file });
  } finally { clearTimeout(timer); a.close(); }
}
