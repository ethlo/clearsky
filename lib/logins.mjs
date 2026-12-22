// Which logins need you, from what Clearsky already knows (lib/app/logins.mjs gathers it): one
// entry per Settings page, with what to show in the menu's alert.
const NAMES = { github: ['GitHub', 'github'], jira: ['Jira', 'jira'], jiraMentions: ['Jira', 'jira'] };

export function problems({ cache = [], cli = {}, plugin = [], label = () => null }) {
  const where = (name) => NAMES[name] || [label(name) || name, name];
  const out = new Map();
  const add = (label, page, why) => { if (!out.has(page)) out.set(page, { label, page, why }); };
  for (const [name, hit] of cache) if (hit?.data?.needsLogin) add(...where(name), 'login expired');
  if (cli.github === 'logged-out') add('GitHub', 'github', 'not logged in');
  if (cli.jira === 'logged-out') add('Jira', 'jira', 'not logged in');
  for (const p of plugin) if (p.button && !p.loggedIn && !p.running) add(p.label || p.name, p.name, 'not logged in');
  return [...out.values()];
}

