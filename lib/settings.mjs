
// Settings for the local Settings page: reads and writes ~/.config/clearsky/.env,
// reports which integrations are connected, and starts the CLI logins (gh, twg).
// Secret values are never sent back to the page.

import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { edsCalendars, pickCalendars, ownCalendars } from './eds.mjs';
import { DEFAULT_DOMAINS, READ_DEFAULT, parseDomains, checkDomains } from './sandbox.mjs';
import { VM_DEFAULT, VM_DISK_MIN_GB, VM_DISK_MAX_GB } from './vm.mjs';
import { loginEnv } from './wsl.mjs';
import { ghEnv } from './start-env.mjs';
import { twgEnv, siteIn, twgLogin, TWG_INSTALL } from './twg.mjs';
import { openUrl } from './plugins.mjs';
import { validModel } from './copilot.mjs';
import { limitError } from './unattended.mjs';
const vmDefaults = () => ({ cpus: VM_DEFAULT.cpus, memGb: VM_DEFAULT.memMb / 1024 });

const execFileP = promisify(execFile);

// Keys the page may set, and whether their value is secret.
export const FIELDS = {
  GITHUB_ORGS: { secret: false },
  GITHUB_MY_PRS: { secret: false }, // 'all': your PRs in any repo, not only the work organizations
  GITHUB_TOKEN: { secret: true },
  GOOGLE_CALENDAR_ICS: { secret: true },
  CALENDAR_EMAIL: { secret: false },
  EVOLUTION_CALENDARS: { secret: false }, // extra calendars to include, by uid
  CALENDAR_MY_NAMES: { secret: false }, // names that make an event on a shared calendar yours
  CALENDAR_HIDDEN: { secret: false }, // calendar names whose events you hid from the agenda
  CLEARSKY_WORKDAY_END: { secret: false },
  CLEARSKY_STANDUP_TIME: { secret: false },
  CLEARSKY_WORKDAYS: { secret: false },
  CLEARSKY_MENTION_DAYS: { secret: false },
  CLEARSKY_TIME_FORMAT: { secret: false }, // 24 (default) or 12
  PUSH_URL: { secret: true }, // ntfy topic address for phone pushes when a chat waits for your OK (lib/push.mjs)
  PUSH_TOKEN: { secret: true }, // optional ntfy access token
  PUSH_DETAIL: { secret: false }, // full: the push names the chat and what it asks; else it says only that something waits
  PUSH_AFTER_SECONDS: { secret: false }, // how long a card waits before the push (default 60)
  CLEARSKY_POLL_MINUTES: { secret: false }, // how often GitHub, Jira mentions and plugins' reminders are checked (default 3)
  TRACKER: { secret: false }, // where tickets live: jira, github or none (empty: Jira when it's set up, else GitHub Issues; lib/tracker.mjs)
  JIRA_SITE: { secret: false }, // the Jira site for twg (--site), like acme or acme.atlassian.net (empty: the one picked at login)
  TWG_BIN: { secret: false }, // where twg is, when it's not on PATH or in ~/.local/bin
  JIRA_STARRED_PROJECTS: { secret: false }, // Jira project keys on the Versions page, comma-separated
  GITHUB_STARRED_REPOS: { secret: false }, // repos whose milestones are on the Versions page with GitHub Issues, comma-separated
  GITHUB_BUILD_REPOS: { secret: false }, // repos on the Builds page (empty: the ones your PRs and reviews are in)
  AGENT_FOLDERS: { secret: false }, // folders Copilot chats may read and write without asking, comma-separated
  CLEARSKY_AGENT: { secret: false }, // the coding agent for chats: copilot or claude (empty: Copilot when it's installed, else Claude Code; lib/agents.mjs)
  AGENT_COPILOT_FOR: { secret: false }, // folders, owners or repos whose chats run in Copilot whatever the default (lib/agents.mjs)
  AGENT_CLAUDE_FOR: { secret: false }, // the same for Claude Code
  AGENT_MODEL: { secret: false }, // defaults for a new Copilot chat; the chat's own pickers override them
  AGENT_MODELS: { secret: false }, // the models chats may pick from (empty: every model the agents list)
  AGENT_HOOK_AFTER_EDIT: { secret: false }, // run in the sandbox on a turn's changed files ("$@"), e.g. a formatter (lib/hooks.mjs)
  AGENT_HOOK_BEFORE_DONE: { secret: false }, // a check run after a turn that changed files; a failure goes back to the chat
  AGENT_HOOK_RETRIES: { secret: false }, // how many times a failed check goes back per message (default 2)
  AGENT_WORKTREES: { secret: false }, // off: new chats about a PR or task work in your clone, not a worktree of their own (lib/worktrees.mjs)
  AGENT_DISCLOSE: { secret: false }, // on: chats end PR descriptions with the model and credits used
  AGENT_REVIEW_MODEL: { secret: false }, // the reviewers' model, or "acceptance-model, code-model" (empty: AGENT_MODEL)
  AGENT_REVIEW_DEPTH: { secret: false }, // '' (focused rounds, the full pass with the hunters before ready) | full | focused (lib/review.mjs reviewDepth)
  AGENT_REVIEWERS: { secret: false }, // both (default: an acceptance and a code reviewer) | code (one that does both)
  AGENT_REVIEW_REQUIRED: { secret: false }, // ready-prs (default) | all-prs | off: which PRs wait for a ready review of their change (lib/review-loop.mjs)
  AGENT_REVIEW_ROUNDS: { secret: false }, // review rounds before it's over to you (1-6, default 3; 0: no automatic reviews; lib/review-loop.mjs)
  AGENT_EFFORT: { secret: false },
  AGENT_PERMISSION: { secret: false },
  AGENT_CWD: { secret: false }, // where a chat that isn't about a PR or ticket runs
  AGENT_ASSISTED_ALLOW: { secret: false }, // commands the sandbox's doors run without asking (lib/broker.mjs), comma-separated
  AGENT_SANDBOX_TOKEN: { secret: true }, // optional GitHub token for the sandbox instead of your gh login
  AGENT_SANDBOX: { secret: false }, // off (default) or srt: run Copilot inside Anthropic's sandbox runtime
  AGENT_READ: { secret: false }, // more of your home a sandboxed Copilot may read, comma-separated (on top of READ_DEFAULT)
  AGENT_DOMAINS: { secret: false }, // hosts a sandboxed Copilot may reach, comma-separated (empty: GitHub, Copilot, Jira)
  AGENT_READ_HOSTS: { secret: false }, // more hosts it may read, from a chat's "Always allow" (lib/host-door.mjs), comma-separated
  AGENT_SEND_HOSTS: { secret: false }, // hosts it may also send data to (POST…), from a send card's "Always allow sending", comma-separated
  AGENT_HOST_CONTAINERS: { secret: false }, // container command on this machine for copying images into the VM: docker or podman (empty: whichever is installed)
  AGENT_VM_IMAGES: { secret: false }, // images (name prefixes) the VM gets from your Docker instead of pulling, comma-separated
  VPN_CHECK: { secret: false }, // a host only reachable on the VPN (empty: the first a plugin names, such as a Grafana)
  VPN_NEEDED_BY: { secret: false }, // modules that pause while the VPN is off, comma-separated
  AGENT_GATE_RULES: { secret: false }, // kinds of change let through without asking, from a card's "always" (lib/advice.mjs RULES)
  AGENT_VM_CPUS: { secret: false }, // cores for each chat's VM (empty: half of this machine's, up to 12)
  AGENT_VM_MEMORY_GB: { secret: false }, // memory for each chat's VM in GB (empty: a quarter of this machine's, 4 to 16)
  COPILOT_CREDIT_USD: { secret: false }, // dollars per AI credit (empty: 0.01), for the Usage page
  CLEARSKY_CURRENCY: { secret: false }, // your currency (ISO code like NOK) for costs; empty: dollars only
  CLEARSKY_FX_RATE: { secret: false }, // how much one dollar is in CLEARSKY_CURRENCY
  CLEARSKY_FX_LIVE: { secret: false }, // on: look the rate up once a day (no token), else use CLEARSKY_FX_RATE
  AGENT_BUILDS: { secret: false }, // where sandboxed chats run builds and tests: empty (the chat's VM when there is one) or sandbox
  AGENT_VM_DISK_GB: { secret: false }, // disk of each chat's VM in GB (empty: 30, also the least); grown after it starts
  AGENT_VM_IMAGE_CACHE_GB: { secret: false }, // size cap of the VMs' Docker Hub image cache in GB (empty: 20); layers used longest ago go first
  AGENT_VM_MAX: { secret: false }, // how many chats' VMs run at once, 1 to 8 (empty: 1); others wait in line (lib/vm-queue.mjs)
  // The watchdog (lib/watchdog.mjs): nudges for a chat that stops before its task is done.
  AGENT_NUDGES: { secret: false }, // at most this many per task, 0 to 10 (empty: 3; 0 is off)
  AGENT_NUDGE_MINUTES: { secret: false }, // quiet this long after the turn first, 1 to 60 (empty: 2)
  AGENT_STUCK_MINUTES: { secret: false }, // a turn with no word and nothing running this long is stuck, 5 to 120 (empty: 15)
  // Chats a schedule or watch starts, with nobody watching (lib/unattended.mjs).
  AGENT_UNATTENDED_MINUTES: { secret: false }, // stop one still working this long after it started, 5 to 720 (empty: 60)
  AGENT_UNATTENDED_ASK_MINUTES: { secret: false }, // deny an ask of one nobody answered this long, 5 to 720 (empty: 60)
  AGENT_UNATTENDED_CHATS: { secret: false }, // at most this many a day, 0 to 200 (empty: 20); past it watches only tell your phone
};

// Settings that extra sources declare (see lib/sources.mjs). Never overrides a built-in one.
// `pattern` (with `patternHint`) checks a value when it's saved; `link` is a { label, url } to set it up.
// `team: true` lets a team pack set it (lib/team.mjs); a secret never is.
export function addFields(fields = {}, source = null, plugin = null) {
  for (const [k, f] of Object.entries(fields)) {
    if (FIELDS[k]) continue;
    let pattern = null;
    try { pattern = f.pattern ? new RegExp(f.pattern) : null; } catch { /* a bad pattern checks nothing */ }
    const link = f.link && /^https:\/\//.test(f.link.url || '') ? { label: String(f.link.label || 'Set it up'), url: f.link.url } : null;
    FIELDS[k] = { secret: !!f.secret, restart: !!f.restart, label: f.label || k, hint: f.hint || '', extra: true, source, plugin, pattern, team: !!f.team && !f.secret, patternHint: f.patternHint || '', link,
      type: ['list', 'map'].includes(f.type) ? f.type : 'text', item: String(f.item || ''), valueItem: String(f.valueItem || ''), empty: String(f.empty || '') };
  }
}

export function readEnvFile(path) {
  const out = {};
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

// Replace or append KEY=value lines, keeping comments and other lines. An empty value removes the key.
export function writeEnvFile(path, updates) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lines = existsSync(path) ? readFileSync(path, 'utf8').split(/\r?\n/) : [];
  const pending = new Map(Object.entries(updates));
  const out = [];
  for (const line of lines) {
    const key = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1];
    if (key && pending.has(key)) {
      const v = pending.get(key);
      pending.delete(key);
      if (v) out.push(`${key}=${v}`);
    } else {
      out.push(line);
    }
  }
  while (out.length && out.at(-1) === '') out.pop();
  for (const [k, v] of pending) if (v) out.push(`${k}=${v}`);
  writeFileSync(path, out.join('\n') + '\n', { mode: 0o600 });
  chmodSync(path, 0o600);
}

// Only allow values that cannot break the .env format.
export function validate(updates) {
  const clean = {};
  for (const [k, raw] of Object.entries(updates || {})) {
    if (!FIELDS[k]) throw new Error(`unknown setting ${k}`);
    let v = String(raw ?? '').trim();
    if (k === 'AGENT_ASSISTED_ALLOW') v = v.replace(/\s*[\r\n]+\s*/g, ', ');
    if (k === 'AGENT_GATE_RULES') {
      v = v.split(/[\s,]+/).filter(Boolean).join(', ');
      const bad = v.split(', ').filter((r) => r && !/^(merge-ready|delete-merged-branch|repo:[\w.-]+\/[\w.-]+|jira:[A-Z][A-Z0-9_]+)$/.test(r));
      if (bad.length) throw new Error(`not a rule: ${bad.join(', ')} (use merge-ready, delete-merged-branch, repo:owner/name or jira:KEY)`);
    }
    if (k === 'JIRA_STARRED_PROJECTS') {
      const keys = v.toUpperCase().split(/[\s,]+/).filter(Boolean);
      const bad = keys.filter((x) => !/^[A-Z][A-Z0-9_]{0,49}$/.test(x));
      if (bad.length) throw new Error(`not a Jira project key: ${bad.join(', ')} (use keys like ABC)`);
      v = [...new Set(keys)].join(', ');
    }
    if (k === 'TRACKER' && v && !['jira', 'github', 'none'].includes(v.toLowerCase())) throw new Error('Tickets live in: jira, github or none');
    if (k === 'TRACKER') v = v.toLowerCase();
    if (k === 'CLEARSKY_AGENT' && v && !['copilot', 'claude'].includes(v.toLowerCase())) throw new Error('The agent is copilot or claude');
    if (k === 'CLEARSKY_AGENT') v = v.toLowerCase();
    if ((k === 'AGENT_COPILOT_FOR' || k === 'AGENT_CLAUDE_FOR') && v) {
      const items = [...new Set(v.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean))];
      const bad = items.find((x) => !/^[~/]/.test(x) && !/^[\w.-]+(\/[\w.-]+)?$/.test(x));
      if (bad) throw new Error(`"${bad}" is not a folder (~/… or /…), an owner or owner/name`);
      v = items.join(', ');
    }
    if (k === 'GITHUB_STARRED_REPOS') {
      const repos = v.split(/[\s,]+/).filter(Boolean);
      const bad = repos.filter((x) => !/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(x));
      if (bad.length) throw new Error(`not a repo: ${bad.join(', ')} (use owner/name)`);
      v = [...new Set(repos)].join(', ');
    }
    if (k === 'AGENT_HOST_CONTAINERS' && v && !['docker', 'podman'].includes(v)) throw new Error('Your containers: docker or podman');
    if (k === 'AGENT_BUILDS' && v && !['vm', 'sandbox'].includes(v)) throw new Error('Run builds in: vm or sandbox');
    if (k === 'AGENT_VM_IMAGE_CACHE_GB' && v && !(/^\d+([.,]\d+)?$/.test(v) && +v.replace(',', '.') >= 1 && +v.replace(',', '.') <= 1000)) throw new Error('Image cache: GB from 1 to 1000');
    if (k === 'AGENT_VM_DISK_GB' && v && !(/^\d+$/.test(v) && +v >= VM_DISK_MIN_GB && +v <= VM_DISK_MAX_GB)) throw new Error(`VM disk: GB from ${VM_DISK_MIN_GB} to ${VM_DISK_MAX_GB}`);
    if (k === 'AGENT_VM_MAX' && v && !(/^\d+$/.test(v) && +v >= 1 && +v <= 8)) throw new Error('VMs at the same time: a number from 1 to 8');
    if (k === 'AGENT_NUDGES' && v && !(/^\d+$/.test(v) && +v <= 10)) throw new Error('Nudges: a number from 0 to 10');
    if (k === 'AGENT_NUDGE_MINUTES' && v && !(/^\d+$/.test(v) && +v >= 1 && +v <= 60)) throw new Error('Nudge after: minutes from 1 to 60');
    if (k === 'AGENT_STUCK_MINUTES' && v && !(/^\d+$/.test(v) && +v >= 5 && +v <= 120)) throw new Error('Stuck after: minutes from 5 to 120');
    if (limitError(k, v)) throw new Error(limitError(k, v));
    if ((k === 'COPILOT_CREDIT_USD' || k === 'CLEARSKY_FX_RATE') && v) {
      v = v.replace(',', '.');
      if (!(/^\d*\.?\d+$/.test(v) && +v > 0)) throw new Error(`${k === 'COPILOT_CREDIT_USD' ? 'Dollars per credit' : 'Rate'}: a number above 0, like ${k === 'COPILOT_CREDIT_USD' ? '0.01' : '10.5'}`);
    }
    if (k === 'CLEARSKY_CURRENCY') { v = v.toUpperCase(); if (v && !/^[A-Z]{3}$/.test(v)) throw new Error('Currency: a three-letter code, like NOK, EUR or SEK'); }
    if (k === 'CLEARSKY_FX_LIVE' && v && v !== 'on') throw new Error('Live rate: on or empty');
    if (k === 'AGENT_ASSISTED_ALLOW' && /[;&|<>`$]/.test(v)) throw new Error('list command starts only, like mvn deploy, docker compose');
    if (/[\r\n]/.test(v)) throw new Error(`${k} must be a single line`);
    // One or more calendar addresses, separated by spaces (say a work and a family calendar).
    for (const url of k === 'GOOGLE_CALENDAR_ICS' ? v.split(/\s+/).filter(Boolean) : []) {
      if (!/^https:\/\/\S+$/.test(url)) throw new Error('each calendar address must be an https:// URL');
      if (/calendar\.google\.com\/calendar\/ical\/[^/]+\/public\//.test(url)) {
        throw new Error('that is the public address; use "Secret address in iCal format" (…/private-…/basic.ics)');
      }
      if (/calendar\.google\.com/.test(url) && !/\/ical\/.*\.ics/.test(url)) {
        throw new Error('that is a browser link; use "Secret address in iCal format" (…/calendar/ical/…/private-…/basic.ics)');
      }
    }
    if (FIELDS[k]?.pattern && v && !FIELDS[k].pattern.test(v)) throw new Error(FIELDS[k].patternHint || `${FIELDS[k].label} doesn't look right`);
    if (k === 'AGENT_FOLDERS' && v && !v.split(',').map((x) => x.trim()).filter(Boolean).every((x) => /^(~|\/)/.test(x) && !x.split('/').includes('..'))) {
      throw new Error('Copilot folders should be full paths like ~/dev/acme, separated by commas');
    }
    if (k === 'AGENT_CWD' && v && (!/^(~|\/)/.test(v) || v.includes(','))) throw new Error('the Copilot folder should be one full path like ~/dev');
    if (k === 'AGENT_SANDBOX' && v && !['off', 'srt'].includes(v)) throw new Error('should be off or srt');
    if (['AGENT_DOMAINS', 'AGENT_READ_HOSTS', 'AGENT_SEND_HOSTS'].includes(k) && v && !checkDomains(parseDomains(v))) throw new Error('list host names like github.com or *.atlassian.net, separated by commas');
    if (k === 'AGENT_MODEL' && v && !validModel(v)) throw new Error('that does not look like a model name');
    if (k === 'AGENT_MODELS' && v && !v.split(',').map((x) => x.trim()).filter(Boolean).every(validModel)) throw new Error('list model names separated by commas');
    if (k === 'AGENT_EFFORT' && v && !['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(v)) throw new Error('unknown reasoning effort');
    if (k === 'AGENT_PERMISSION' && v && !['ask', 'assisted', 'sandboxed', 'full', 'read', 'plan'].includes(v)) throw new Error('unknown access mode');
    if (k === 'GITHUB_MY_PRS' && v && v !== 'all') throw new Error('GITHUB_MY_PRS should be empty or all');
    if (k === 'PUSH_URL' && v && !/^https:\/\/[^\s/]+\/\S+$/.test(v)) throw new Error('the ntfy topic address should look like https://ntfy.sh/your-long-random-topic');
    if ((k === 'AGENT_HOOK_AFTER_EDIT' || k === 'AGENT_HOOK_BEFORE_DONE') && v && (v.length > 500 || /[\n\r]/.test(v))) throw new Error('a hook is one command line, up to 500 characters');
    if (k === 'AGENT_HOOK_RETRIES' && v && !/^[0-5]$/.test(v)) throw new Error('0 to 5 times');
    if (k === 'PUSH_DETAIL' && v && v !== 'full') throw new Error('should be empty or full');
    if (k === 'PUSH_AFTER_SECONDS' && v && !(/^\d+$/.test(v) && Number(v) <= 3600)) throw new Error('wait 0 to 3600 seconds');
    if (k === 'CLEARSKY_POLL_MINUTES' && v && !(/^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 60)) throw new Error('check every 1 to 60 minutes');
    if (k === 'CLEARSKY_TIME_FORMAT' && v && !['12', '24'].includes(v)) throw new Error('time format should be 12 or 24');
    if (k === 'CLEARSKY_WORKDAY_END' && v && !/^\d{1,2}:\d{2}$/.test(v)) throw new Error('workday end should look like 17:00');
    if (k === 'CLEARSKY_WORKDAYS' && v && !/^[a-z]{3}(-[a-z]{3})?(\s*,\s*[a-z]{3}(-[a-z]{3})?)*$/i.test(v)) throw new Error('workdays should look like Mon-Fri');
    if (k === 'CLEARSKY_STANDUP_TIME' && v && !/^\d{1,2}:\d{2}$/.test(v)) throw new Error('stand-up time should look like 09:45');
    clean[k] = v;
  }
  return clean;
}

async function run(cmd, args, { env } = {}) {
  try {
    const { stdout, stderr } = await execFileP(cmd, args, { timeout: 15_000, ...(env && { env }) });
    return { ok: true, out: `${stdout}\n${stderr}`.trim() };
  } catch (e) {
    return { ok: false, missing: e.code === 'ENOENT', out: `${e.stdout || ''}\n${e.stderr || e.message}`.trim() };
  }
}

const twgStatus = (config) => run(config.jira.twg, ['auth', 'profile', 'list', '-o', 'json'], { env: twgEnv() });

// Whether gh and twg still have a login (missing: not installed). For the menu's login alert.
export async function cliLogins(config, { jira = true } = {}) {
  const [gh, twg] = await Promise.all([run('gh', ['auth', 'status'], { env: ghEnv() }), jira ? twgStatus(config) : null]);
  return {
    github: gh.missing ? 'missing' : gh.ok ? 'logged-in' : 'logged-out',
    jira: !twg ? null : twgLogin(twg),
  };
}

const mask = (v) => (v ? `set (…${v.slice(-4)})` : null);

export async function status(config, fileValues) {
  const [gh, twg] = await Promise.all([run('gh', ['auth', 'status'], { env: ghEnv() }), twgStatus(config)]);
  const ghUser = gh.out.match(/Logged in to \S+ (?:account|as) (\S+)/)?.[1] || null;
  const twgSite = siteIn(twg.out)?.replace('https://', '') || null;
  return {
    file: fileValues.path,
    github: {
      cli: gh.missing ? 'missing' : gh.ok ? 'logged-in' : 'logged-out',
      user: ghUser,
      token: mask(process.env.GITHUB_TOKEN),
      orgs: config.github.orgs.join(','),
      myPrs: config.github.myPrsEverywhere ? 'all' : '', buildRepos: process.env.GITHUB_BUILD_REPOS || '',
    },
    jira: {
      cli: twgLogin(twg),
      site: twgSite,
      siteSet: process.env.JIRA_SITE || '',
      starred: process.env.JIRA_STARRED_PROJECTS || '',
    },
    tracker: { set: process.env.TRACKER || '', starredRepos: process.env.GITHUB_STARRED_REPOS || '' },
    calendar: {
      url: mask(config.calendar.icsUrl),
      email: config.calendar.email || '',
      myNames: process.env.CALENDAR_MY_NAMES || '',
      // Calendars GNOME Online Accounts syncs for that address, used when there's no iCal link.
      evolution: (() => {
        try {
          return pickCalendars(edsCalendars(), { wanted: config.calendar.evolution, email: config.calendar.email })
            .map((c) => ({ name: c.name, synced: !!c.cacheDb }));
        } catch { return []; }
      })(),
      // Every calendar on this machine, to choose extra ones (family, personal) in Settings.
      all: (() => {
        try {
          const all = edsCalendars();
          const own = new Set(ownCalendars(all, config.calendar.email).map((c) => c.uid));
          const picked = new Set(pickCalendars(all, { wanted: config.calendar.evolution, email: config.calendar.email }).map((c) => c.uid));
          return all.map((c) => ({ uid: c.uid, name: c.name, account: c.account, synced: !!c.cacheDb, own: own.has(c.uid), picked: picked.has(c.uid) }));
        } catch { return []; }
      })(),
    },
    // Settings of extra sources: secrets masked, the rest as saved.
    extra: Object.entries(FIELDS).filter(([, f]) => f.extra).map(([key, f]) => ({
      key, label: f.label, hint: f.hint, secret: f.secret, source: f.source, plugin: f.plugin, link: f.link, type: f.type, item: f.item, valueItem: f.valueItem, empty: f.empty, value: f.secret ? mask(process.env[key]) : process.env[key] || '',
    })),
    workdayEnd: config.workdayEnd,
    standupTime: config.standupTime,
    workdays: process.env.CLEARSKY_WORKDAYS || 'Mon-Fri',
    mentionDays: config.days,
    timeFormat: process.env.CLEARSKY_TIME_FORMAT || '24',
    pollMinutes: process.env.CLEARSKY_POLL_MINUTES || '',
    push: { url: mask(process.env.PUSH_URL), token: mask(process.env.PUSH_TOKEN), detail: process.env.PUSH_DETAIL || '', after: process.env.PUSH_AFTER_SECONDS || '' },
    vpn: { check: process.env.VPN_CHECK || '', neededBy: process.env.VPN_NEEDED_BY || '' },
    copilot: { agent: process.env.CLEARSKY_AGENT || '', copilotFor: process.env.AGENT_COPILOT_FOR || '', claudeFor: process.env.AGENT_CLAUDE_FOR || '', folders: process.env.AGENT_FOLDERS || '', model: process.env.AGENT_MODEL || '', models: process.env.AGENT_MODELS || '', effort: process.env.AGENT_EFFORT || '',
      permission: process.env.AGENT_PERMISSION || '', cwd: process.env.AGENT_CWD || '', sandboxToken: mask(process.env.AGENT_SANDBOX_TOKEN), assistedAllow: process.env.AGENT_ASSISTED_ALLOW || '', disclose: process.env.AGENT_DISCLOSE === 'on', worktrees: process.env.AGENT_WORKTREES !== 'off', hookAfterEdit: process.env.AGENT_HOOK_AFTER_EDIT || '', hookBeforeDone: process.env.AGENT_HOOK_BEFORE_DONE || '', hookRetries: process.env.AGENT_HOOK_RETRIES || '', reviewRounds: process.env.AGENT_REVIEW_ROUNDS || '', reviewers: process.env.AGENT_REVIEWERS || '', reviewDepth: process.env.AGENT_REVIEW_DEPTH || '', reviewModel: process.env.AGENT_REVIEW_MODEL || '', reviewRequired: process.env.AGENT_REVIEW_REQUIRED || '', sandbox: process.env.AGENT_SANDBOX || 'off', domains: process.env.AGENT_DOMAINS || '', readHosts: process.env.AGENT_READ_HOSTS || '', sendHosts: process.env.AGENT_SEND_HOSTS || '', read: process.env.AGENT_READ || '', vmImages: process.env.AGENT_VM_IMAGES || '', hostContainers: process.env.AGENT_HOST_CONTAINERS || '', gateRules: process.env.AGENT_GATE_RULES || '', vmCpus: process.env.AGENT_VM_CPUS || '', vmMemoryGb: process.env.AGENT_VM_MEMORY_GB || '', vmDiskGb: process.env.AGENT_VM_DISK_GB || '', vmMax: process.env.AGENT_VM_MAX || '', vmImageCacheGb: process.env.AGENT_VM_IMAGE_CACHE_GB || '', builds: process.env.AGENT_BUILDS || '', nudges: process.env.AGENT_NUDGES || '', nudgeMinutes: process.env.AGENT_NUDGE_MINUTES || '', stuckMinutes: process.env.AGENT_STUCK_MINUTES || '', unattendedMinutes: process.env.AGENT_UNATTENDED_MINUTES || '', unattendedAskMinutes: process.env.AGENT_UNATTENDED_ASK_MINUTES || '', unattendedChats: process.env.AGENT_UNATTENDED_CHATS || '', creditUsd: process.env.COPILOT_CREDIT_USD || '', currency: process.env.CLEARSKY_CURRENCY || '', fxRate: process.env.CLEARSKY_FX_RATE || '', fxLive: process.env.CLEARSKY_FX_LIVE === 'on', vmDefault: vmDefaults(), readDefault: READ_DEFAULT.join(', '),
      defaultDomains: DEFAULT_DOMAINS.join(', '), unmounted: unmounted(process.env.AGENT_FOLDERS) },
  };
}

// Start `gh auth login --web` and hand back its one-time code; gh then opens the browser.
export function githubLogin() {
  return new Promise((resolve, reject) => {
    const child = spawn('gh', ['auth', 'login', '--web', '--hostname', 'github.com', '--git-protocol', 'https'], {
      stdio: ['pipe', 'pipe', 'pipe'], env: loginEnv(),
    });
    let buf = '', done = false;
    const finish = (fn, v) => { if (!done) { done = true; clearTimeout(timer); fn(v); } };
    const timer = setTimeout(() => finish(reject, new Error('gh did not print a login code')), 20_000);
    const onData = (d) => {
      buf += d;
      const code = buf.match(/one-time code: ([A-Z0-9]{4}-[A-Z0-9]{4})/)?.[1];
      if (code) {
        child.stdin.write('\n'); // "Press Enter to open github.com in your browser"
        finish(resolve, { code, url: 'https://github.com/login/device' });
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (e) => finish(reject, e.code === 'ENOENT' ? new Error('gh is not installed') : e));
    child.on('exit', (c) => finish(reject, new Error(`gh exited (${c}): ${buf.trim().slice(-200)}`)));
  });
}

// `twg login` in the background: the Atlassian page it names opens in your default browser (as
// other logins do, so it works from WSL too), its "open a browser?" question gets "no", and it
// waits until you've accepted there. Resolves once the page is open; the login goes on.
export function jiraLogin(twgBin, { open = openUrl, site = process.env.JIRA_SITE || '' } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(twgBin, ['login', ...(site ? ['--site', site] : [])], { stdio: ['pipe', 'pipe', 'pipe'], env: twgEnv(loginEnv()) });
    let buf = '', url = null, asked = false, done = false;
    const finish = (fn, v) => { if (!done) { done = true; fn(v); } };
    const collect = (d) => {
      buf += d;
      const u = buf.match(/https:\/\/[^\s"'<>)\]]+/)?.[0];
      if (u && !url) { url = u; try { open(u); } catch { /* shown below */ } finish(resolve, { started: true, url }); }
      if (!asked && /\b(y\/n|yes\/no)\b|\[[yYnN]\/[yYnN]\]|open (it |the )?(in (your|a|the) )?browser\?/i.test(buf)) { asked = true; try { child.stdin.write('n\n'); } catch { /* closed */ } }
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', (e) => finish(reject, e.code === 'ENOENT' ? new Error(`twg is not installed. In a terminal: ${TWG_INSTALL.unix}`) : e));
    setTimeout(() => finish(resolve, { started: true, url }), 10_000);
    child.on('exit', (c) => {
      if (!c) return finish(resolve, { started: true, url, done: true });
      finish(reject, new Error(`twg login exited (${c}): ${buf.replace(/\x1b\[[0-9;]*m/g, '').trim().slice(-200)}`));
    });
  });
}

// In Clearsky's container, Copilot's folders that the container doesn't mount (docker-compose
// decides what's there, not Settings): they'd be missing in chats.
export function unmounted(folders, { inContainer = process.env.CLEARSKY_IN_CONTAINER === '1', exists = existsSync, home = homedir() } = {}) {
  if (!inContainer) return [];
  return (folders || '~/dev').split(',').map((f) => f.trim()).filter(Boolean)
    .filter((f) => !exists(f.startsWith('~') ? join(home, f.slice(1)) : f));
}
