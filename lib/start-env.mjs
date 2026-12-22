// The environment Clearsky was started with, before it changed its own: the settings files are
// loaded into process.env (lib/app/config.mjs), and a sandboxed chat puts your logins there for
// srt to add on the way out (GH_TOKEN from `gh auth token`, Maven's, npm's: lib/app/chat.mjs).
// Imported first, so this is taken before any of that.
export const startEnv = Object.freeze({ ...process.env });

// What Clearsky itself sets for the sandbox and gh reads as your login. Left in the environment,
// `gh auth token` answers with the token Clearsky put there, not the one gh has now: after
// `gh auth refresh` (a new permission) or `gh auth login`, chats kept the old token.
const GH_LOGIN_VARS = ['GH_TOKEN', 'COPILOT_GITHUB_TOKEN'];

// The environment to run gh in: this one, with gh's login variables as they were at the start
// (yours, if you set GH_TOKEN yourself; else none, and gh uses its own login).
export function ghEnv(env = process.env, start = startEnv) {
  const out = { ...env };
  for (const k of GH_LOGIN_VARS) { if (start[k] === undefined) delete out[k]; else out[k] = start[k]; }
  return out;
}

// The environment for a fresh Clearsky (Restart): the one this one started with, so it reads the
// settings files and asks gh for your login again, instead of keeping what this one had.
export const restartEnv = (extra = {}, start = startEnv) => ({ ...start, ...extra });
