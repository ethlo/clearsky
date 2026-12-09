// Logins that need you, for the alert at the top of the menu on every page: a source whose last
// fetch said its login is gone (the surest sign one timed out), GitHub's and your tracker's CLI
// logins, and plugin logins that are off. Each links to the Settings page that logs it in again.
// Cached for a minute, since gh and acli status start a process each.
import * as settings from '../settings.mjs';
import { isDemo } from '../demo.mjs';
import { config, tracker, plugins } from './config.mjs';
import { sourceCache } from './work.mjs';
import { loginStatus } from './setup.mjs';
import { problems } from '../logins.mjs';

let memo = null;
export async function loginProblems(force = false) {
  if (!force && memo && Date.now() - memo.at < 60_000) return memo.list;
  const demo = isDemo();
  const [cli, plugin] = await Promise.all([
    demo || process.env.GITHUB_TOKEN ? {} : settings.cliLogins(config, { jira: tracker() === 'jira' }).catch(() => ({})),
    loginStatus().catch(() => []),
  ]);
  const label = (name) => plugins.sources.get(name)?.label;
  const list = problems({ cache: [...sourceCache.entries()], cli, plugin, label });
  memo = { at: Date.now(), list };
  return list;
}
