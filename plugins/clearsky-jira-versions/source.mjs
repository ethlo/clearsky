// Jira fix versions and transitions through Atlassian's Teamwork Graph CLI (twg): you log in from
// Settings in your browser (twg's own OAuth login, no token), and Copilot chats add or remove fix
// versions with `jira-versions …`, after you OK each change in the chat, and list a ticket's
// transitions. twg runs here with your login, which never goes in the sandbox, and only for a
// ticket's fixVersions and its transitions (lib/jira-versions.mjs). The Tasks board asks it for a
// ticket's transitions too (lends.offer). What it reaches and keeps is in clearsky-plugin.json.

import { createTwg, createVersions, parseCommand, USAGE } from './lib/jira-versions.mjs';

export default (lends, { exec } = {}) => {
  let env = {};
  const twg = createTwg({ env: () => env, ...(exec && { exec }), open: (u) => lends.openUrl(u) });
  const versions = createVersions({ twg });
  // The login as last seen: Settings and the chat hint read it without waiting on twg.
  let known = { loggedIn: false, detail: 'checking…' }, checkedAt = 0, checking = null;
  const check = (force = false) => {
    if (checking || (!force && Date.now() - checkedAt < 60_000)) return checking;
    checking = twg.status().then((s) => { known = s; checkedAt = Date.now(); return s; }).finally(() => { checking = null; });
    return checking;
  };
  const use = (e) => { env = e || {}; };

  // The Tasks board's ⋯ menu lists the moves Jira allows from here, when you're logged in.
  lends.offer?.('jiraTransitions', async (key) => {
    if (!(await check() || known).loggedIn) return null;
    return twg.transitions(key);
  });

  return {
    // What's set up, for Settings → Plugins; Jira itself is only reached through the door.
    async fetch(ctx) {
      use(ctx.env);
      return { loggedIn: (await check(true)).loggedIn };
    },

    // One login, with a Log out next to it (Settings → Plugins → Jira versions).
    logins: {
      list(e) { use(e); check(); return [{ id: 'atlassian', label: 'Atlassian (twg)', ...known, canLogOut: known.loggedIn }]; },
      async start(id, e) { use(e); const r = await twg.login(); await check(true); return r; },
      async stop(id, e) { use(e); await twg.logout(); await check(true); },
    },

    doors: {
      'jira-versions': {
        usage: USAGE,
        hint(e) {
          use(e);
          check();
          if (!known.loggedIn) return '';
          return 'To add or remove a Jira ticket\'s fix versions, use `jira-versions add 1.7.0 ABC-1 ABC-2` or `jira-versions remove 1.7.0 ABC-3` (`jira-versions show ABC-1` reads them, `jira-versions transitions ABC-1` lists the status moves it allows, `jira-versions help` lists the commands): acli can\'t do either. A change asks me once per command, showing each ticket before and after, so put all the tickets for one version in one command. Status moves stay with `acli jira workitem transition --key ABC-1 --status "Done"`.';
        },
        async run(argv, door) {
          use(door.env);
          const cmd = parseCommand(argv);
          if (cmd.error) return { code: 2, stdout: '', stderr: `jira-versions: ${cmd.error}\n\n${USAGE}\n`, decided: 'refused' };
          const ask = (detail) => door.ask({ title: 'Change Jira fix versions as you', detail });
          try { return await versions.run(cmd, ask); }
          catch (e) {
            if (e.auth) check(true);
            return { code: 1, stdout: '', stderr: `Clearsky: ${e.message}${e.auth && !e.missing ? '. Log in again under Settings → Plugins → Jira versions' : ''}\n`, decided: e.missing ? 'not installed' : e.auth ? 'not logged in' : 'failed' };
          }
        },
      },
    },
  };
};
