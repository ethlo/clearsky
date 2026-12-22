// The coding agent behind Clearsky's chats: GitHub Copilot CLI or Claude Code (CLEARSKY_AGENT,
// Settings → Agent → Agent, or a team pack). Both speak the Agent Client Protocol (lib/acp.mjs),
// so a chat, its Allow/Deny cards, history and the sandbox work the same with either; what
// differs is here: how to find and start the agent, how Clearsky's modes map onto it, where it
// keeps its state and skills, and which hosts it needs.
//
//   copilot  `copilot --acp`, with Copilot's own flags for modes, model and effort.
//   claude   Claude Code through its ACP adapter, `claude-agent-acp`
//            (npm i -g @agentclientprotocol/claude-agent-acp), with Claude Code's own login.
//            Modes are ACP session modes; the model goes in ANTHROPIC_MODEL.
//
// Left empty, it is Copilot when the Copilot CLI is installed, else Claude Code when its adapter is.
// Usage and credits (lib/credit-usage.mjs) and Copilot's session log (lib/copilot-events.mjs)
// stay Copilot-only for now: with Claude Code those pages say so instead of guessing.

import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { homedir } from 'node:os';
import * as copilot from './copilot.mjs';
import { untilde } from './util.mjs';
import { known } from './agent-models.mjs';

const onPath = (name, path = process.env.PATH || '') => {
  for (const dir of path.split(delimiter)) if (dir && existsSync(join(dir, name))) return join(dir, name);
  return null;
};
// `name` on PATH, else the newest one installed under nvm (npm -g puts it beside that Node).
export function findBin(name, set, home = homedir()) {
  if (set) return existsSync(set) || !set.includes('/') ? set : null;
  const hit = onPath(name);
  if (hit) return hit;
  const nvm = join(home, '.nvm', 'versions', 'node');
  if (!existsSync(nvm)) return null;
  return readdirSync(nvm).map((v) => join(nvm, v, 'bin', name)).filter((p) => existsSync(p))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] || null;
}

// Clearsky's modes as Claude Code's permission modes. Sandboxed runs everything inside srt, as
// with Copilot; Full access runs everything; Read only and Plan only plan without changing.
export const CLAUDE_MODES = { ask: 'default', sandboxed: 'bypassPermissions', full: 'bypassPermissions', read: 'plan', plan: 'plan' };
export const CLAUDE_MODELS = ['default', 'opus', 'sonnet', 'haiku'];
export const claudeModel = (m) => !!m && m !== 'default' && copilot.validModel(m) && (CLAUDE_MODELS.includes(m) || /^claude-/.test(m) || !!known('claude')?.models.some((x) => x.id === m));
// The models to pick from: [{ id, name, description? }], as the agent last listed them
// (lib/agent-models.mjs), else `fallback` ids.
// The models chats may pick (Settings → Agent → Offered in chats, AGENT_MODELS); empty: all.
export const allowedModels = (env = process.env) => String(env.AGENT_MODELS || '').split(',').map((m) => m.trim()).filter(Boolean);
// A chat's model: none (the agent's default) is always fine, else it must be on that list.
export const modelAllowed = (m, env = process.env) => { const a = allowedModels(env); return !m || !a.length || a.includes(m); };
// An agent's models that chats may pick.
export const offeredModels = (models, env = process.env) => { const a = allowedModels(env); return a.length ? models.filter((m) => a.includes(m.id)) : models; };
const listed = (name, fallback) => known(name)?.models || fallback().map((id) => ({ id, name: id }));

export const AGENTS = {
  copilot: {
    name: 'copilot', label: 'Copilot', product: 'GitHub Copilot CLI',
    find: (env = process.env) => copilot.findCopilot(env.COPILOT_BIN),
    install: { command: 'npm install -g @github/copilot', url: 'https://docs.github.com/copilot/how-tos/set-up/install-copilot-cli' },
    // Flags for a mode, model and effort, and the folders it may use without asking.
    args: ({ permission, model, effort, allow, deny, folders = [] }) => [...copilot.optionArgs({ permission, model, effort, allow, deny }), ...copilot.folderArgs(folders)],
    // Its ACP server is `copilot … --acp`; in the sandbox its built-in GitHub tools are off.
    acp: (args) => [...args, '--acp'],
    sandboxArgs: ['--disable-builtin-mcps'],
    env: () => ({}),
    sandboxEnv: () => ({}),
    sessionMode: () => null,
    state: ['~/.copilot', '~/.cache/copilot'],
    // In its own folder, what it mustn't change from the sandbox: these start programs (MCP and
    // language servers, hooks) or steer it (skills, agents, instructions) wherever it runs next.
    // A name ending in / is a folder: made empty when missing, so it can be kept closed.
    protect: ['mcp-config.json', 'lsp-config.json', 'agents/', 'skills/', 'hooks/', 'copilot-instructions.md'].map((f) => `~/.copilot/${f}`),
    hosts: ['*.githubcopilot.com'],
    skillsDirs: (cwd, home = homedir()) => [join(cwd, '.github', 'skills'), join(home, '.copilot', 'skills')],
    personalSkills: (home = homedir()) => join(home, '.copilot', 'skills'),
    models: () => listed('copilot', () => ['auto', ...copilot.recentModels().filter((m) => m !== 'auto')]),
    efforts: copilot.EFFORTS,
    usage: true,
  },
  claude: {
    name: 'claude', label: 'Claude Code', product: 'Claude Code (through claude-agent-acp)',
    find: (env = process.env) => findBin('claude-agent-acp', env.CLAUDE_ACP_BIN),
    install: { command: 'npm install -g @agentclientprotocol/claude-agent-acp', url: 'https://github.com/agentclientprotocol/claude-agent-acp' },
    // No flags: the mode is an ACP session mode, the model an environment variable, and the
    // extra folders go with the session (additionalDirectories).
    args: () => [],
    acp: (args) => args,
    sandboxArgs: [],
    // Only Claude's own names: a Copilot model left in Settings ("gpt-5") isn't passed on.
    env: ({ model } = {}) => (claudeModel(model) ? { ANTHROPIC_MODEL: model } : {}),
    // In the sandbox only its own folder is writable, not files beside it in your home: its
    // settings file (~/.claude.json) moves into that folder, next to its login.
    sandboxEnv: (home = homedir()) => ({ CLAUDE_CONFIG_DIR: join(home, '.claude') }),
    sessionMode: (permission) => CLAUDE_MODES[permission] || 'default',
    state: ['~/.claude', '~/.cache/claude'],
    protect: ['settings.json', 'settings.local.json', 'commands/', 'agents/', 'skills/', 'hooks/', 'CLAUDE.md'].map((f) => `~/.claude/${f}`),
    // Its own service: the model API, its sign-in (the token refresh goes to platform.claude.com),
    // its MCP connectors and its usage reports. All Anthropic's own, so the host door never asks.
    hosts: ['anthropic.com', '*.anthropic.com', 'claude.ai', '*.claude.ai', 'claude.com', '*.claude.com'],
    skillsDirs: (cwd, home = homedir()) => [join(cwd, '.claude', 'skills'), join(cwd, '.github', 'skills'), join(home, '.claude', 'skills')],
    personalSkills: (home = homedir()) => join(home, '.claude', 'skills'),
    models: () => listed('claude', () => CLAUDE_MODELS),
    efforts: [],
    usage: false,
  },
};
export const AGENT_NAMES = Object.keys(AGENTS);

// The agent in use: as set, else whichever is installed (Copilot first, as before).
export function agentName(env = process.env, { has = (n) => !!AGENTS[n].find(env) } = {}) {
  const v = String(env.CLEARSKY_AGENT || '').trim().toLowerCase();
  if (AGENTS[v]) return v;
  if (has('copilot')) return 'copilot';
  return has('claude') ? 'claude' : 'copilot';
}
export const agentOf = (env, opts) => AGENTS[agentName(env, opts)];

// ---- Which agent a chat uses
//
// AGENT_COPILOT_FOR and AGENT_CLAUDE_FOR (Settings → Agent) list where each agent is used:
// folders (`~/dev/work`), GitHub owners (`acme`) or repos (`acme/api`). A new chat goes to the
// agent whose entry fits it best (a repo over a folder over an owner; the deeper folder wins),
// else to the default agent (`agentName`). A chat keeps the agent it started with.
export const RULE_KEYS = Object.fromEntries(AGENT_NAMES.map((n) => [n, `AGENT_${n.toUpperCase()}_FOR`]));
const listOf = (v) => String(v || '').split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);
const under = (dir, root) => dir === root || dir.startsWith(root.endsWith('/') ? root : `${root}/`);

export function agentRules(env = process.env, home = homedir()) {
  return AGENT_NAMES.flatMap((agent) => listOf(env[RULE_KEYS[agent]]).map((rule) => {
    if (/^[~/]/.test(rule)) return { agent, folder: untilde(rule, home).replace(/\/+$/, '') || '/' };
    return /^[\w.-]+(\/[\w.-]+)?$/.test(rule) ? { agent, [rule.includes('/') ? 'repo' : 'owner']: rule.toLowerCase() } : null;
  }).filter(Boolean));
}

// `cwd`: the chat's folder; `repos`: the GitHub repos it is about ("owner/name").
export function agentFor({ cwd = '', repos = [] } = {}, env = process.env, { home = homedir(), ...opts } = {}) {
  const rs = repos.map((r) => String(r).toLowerCase());
  let best = null, score = 0;
  for (const r of agentRules(env, home)) {
    const s = r.repo ? (rs.includes(r.repo) ? 100_000 : 0)
      : r.folder ? (cwd && under(cwd, r.folder) ? 1000 + r.folder.length : 0)
        : rs.some((x) => x.split('/')[0] === r.owner) ? 500 : 0;
    if (s > score) { best = r.agent; score = s; }
  }
  return best || agentName(env, opts);
}

