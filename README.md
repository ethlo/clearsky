# Clearsky

One screen for what needs you at work: reviews, your PRs, your tickets (Jira or GitHub Issues), mentions, today's meetings and a stand-up summary, with a coding-agent chat next to it (GitHub Copilot CLI or Claude Code) that runs in a sandbox. It runs on your own machine with your own logins (`gh`, and `twg` if you use Jira), needs no tokens, and keeps nothing anywhere else.

Website, with a getting started guide: **https://clearsky.ethlo.com** (built from `site/`, this README and `docs/` by `npm run site`).

## Quick start

Just want to look? With Node 22, `npx github:ethlo/clearsky try` opens Clearsky with a made-up company: nothing to install, no logins, and Ctrl+C removes it.

You need [Node 22+](https://nodejs.org) and git. For real data you also want the [GitHub CLI](https://cli.github.com) and, if you use Jira, Atlassian's [Teamwork Graph CLI](https://developer.atlassian.com/cloud/twg-cli/) (`twg`). Linux, macOS and Windows all work; on Windows Clearsky runs in WSL2 (Ubuntu) and you use it from your Windows browser, see [Clearsky on Windows](docs/windows.md).

```sh
git clone https://github.com/ethlo/clearsky && cd clearsky
sh scripts/install.sh      # puts `clearsky` on your PATH; never uses sudo
clearsky try               # look around with made-up data first: no logins, nothing of yours
clearsky serve             # then the real thing, at http://127.0.0.1:7777
```

The first time, Clearsky opens a **welcome page** that checks what this machine has, asks where your tickets live (Jira, GitHub Issues or nowhere), and logs you in with a button each. That's all the setup there is. After that:

- `clearsky app` opens it in a window of its own (it's in your app menu too).
- If your team has a shared setup, join it: `clearsky join <the team's repo>` (see [Team packs](#team-packs)).
- Add what else you use: `clearsky add slack-mcp --trust`, `clearsky add grafana --trust`, `clearsky add visma-flyt --trust` (see [Plugins](#plugins)).
- Run `clearsky doctor` if something looks off.

Everything you set is in `~/.config/clearsky/` and can be changed under **Settings**.

## What you get

- **Work:** one list grouped by whose move it is: agent chats that need you, review requests, your PRs on your move, mentions (GitHub, plus Jira or Slack if you use them), your tickets, and what you're waiting on.
- **Now / Next:** your current or next meeting, how long you're free, and tasks that fit that gap.
- **Stand-up:** a ready-to-paste Yesterday / Today / Blockers for your daily stand-up.
- **Agent chat:** a chat with GitHub Copilot CLI or Claude Code, or both, each for its own folders or repos (see [The agent behind your chats](docs/agents.md)), on any PR or ticket, in a git worktree of its own next to your clone of the repo, inside a sandbox that asks before anything leaves your machine (a push, a ticket change, a new host). It shows the agent's plan as a checklist while it works (and how far it is on its row in Work), can rewind its files to before any of your messages (**Rewind** or `/rewind`; commits and pushes stay), can hand work off or start by itself at times you pick (**Schedules**, such as a morning CI check), run long builds in the background, run your own hooks in its sandbox (a formatter after edits, a check before it's done), review its own change before opening a PR, show you its whole change file by file for line comments (**Review**), and write like you (see the next section).
- **Phone push:** when a chat has waited for your OK for a minute, a push to the ntfy app on your phone (Settings → General → Phone push). Short pushes name nothing of your work.
- **Links, calendar, notifications,** and plugins for the rest (Slack, Confluence, Grafana, school, your own).

None of the tools is assumed. Tickets come from Jira, GitHub Issues or nowhere ([Where your tickets live](docs/trackers.md)), the chats run in Copilot or Claude Code, and Slack and the rest are plugins you add only if you use them. The menu and Settings call the chat **Copilot** for now, whichever agent runs it.

## Make your agent write like you

Comments, PR descriptions and ticket replies that your agent drafts for you go through the **write-like-me** skill. It reads a voice profile, `~/.copilot/voice.md`, if you have one, and checks each draft against it. The same file is used whichever agent drafts. It is yours alone: it stays on your machine, is never sent anywhere by Clearsky, and doesn't belong in any repo or team pack.

A good profile is short: a few rules on how you write, a checklist, and 10 to 20 real samples. To make one from what you've already written:

1. **Collect samples you wrote yourself.** Copy them into a scratch file such as `~/voice-samples.txt`: PR review comments, PR descriptions, tickets and their comments, emails, chat messages. Pick a mix: a pushback, a question, an approval, a bug report, a ticket description. Leave out anything an agent drafted for you, and anything you're not allowed to put through an AI tool; if your company has rules about that, follow them, or write a few samples fresh.
2. **Let your agent write the profile from them,** in a chat on your own machine:

   > Read ~/voice-samples.txt. Write ~/.copilot/voice.md with: 5 to 10 rules on how I write (length, tone, structure, language, words I use and avoid); a "Check every draft against this" list; and 15 short samples from the file with people's names, ticket keys, repo and company names replaced by placeholders.

3. **Delete the scratch file,** read `voice.md`, and fix anything that doesn't sound like you.
4. **Try it:** ask your agent to draft a review comment, compare, and tighten the rules where it's off. Small rules work best ("answer the question first", "one hedge at most", "no headings or sign-offs").

A profile looks like this:

```markdown
# How I write
- The thread's language; English when unsure.
- 1 to 3 sentences. The point first, then the one fact that carries it.
- Push back directly, with the reason. No "just", no "I think maybe".

## Check every draft against this
- Does it answer the actual question in the first sentence?
- Could a word go? Then it goes.

## Samples
- "This retries forever if the queue is down. Cap it at 3 and log the last error?"
- "Looks good. One thing: <TICKET> also needs the migration, can you add it here?"
```

## Setup in detail

The welcome page (`/welcome`) shows what this machine has (Node, git, gh, the CLIs for your tracker and agent, the sandbox, a calendar), with the install command for your OS next to anything missing. It asks where your tickets live, has buttons to log in to GitHub and, if you use it, Jira through their CLIs, and picks your work organizations from your gh login. `clearsky doctor` prints the same check in a terminal.

`sh scripts/install.sh` installs or updates everything. It puts `clearsky` and Anthropic's sandbox runtime (`srt`, for the agent chats' sandbox, Settings → Agent → Sandbox) on your PATH with npm, uses nvm's Node 22 when that's how Node is installed, and makes `~/.config/clearsky` (readable only by you). It never uses sudo: system packages the sandbox needs (bubblewrap, socat, ripgrep) and missing CLIs (gh, and twg, copilot or claude-agent-acp for what you picked) are listed with the command to install them. `--no-sandbox` leaves srt out; `--service` starts Clearsky at login (systemd user service). Without the installer, `node bin/clearsky.mjs serve` works from the checkout.

### Try it first

`clearsky try` opens Clearsky with made-up data (a company called Acme, its PRs, tickets, meetings and an agent chat) on http://127.0.0.1:7790. It needs no logins. Nothing of yours is read or shown, so it's also the way to show Clearsky to others. **Leave demo** in its menu, or Ctrl+C, stops it and removes its data. Settings → General → **Try with demo data** starts the same demo from the page.

### Logins

- **GitHub:** nothing, if you're logged in with the GitHub CLI (`gh auth login`); Clearsky then uses `gh auth token`. Otherwise a fine-grained token with read access to Pull requests, Issues, Contents and Metadata on your work org. A classic token with `repo` scope also works. If your org uses SSO, authorize the token for it.
- **Tickets:** Jira, GitHub Issues, or no tracker (Settings → General → Tickets live in; see [Where your tickets live](docs/trackers.md)). Chats use one `ticket view|comment|move|new` command for any of them.
- **Jira** (if you picked it): no token in Clearsky. Clearsky reads and moves tickets through Atlassian's Teamwork Graph CLI (`twg login`, a browser login), so it uses whatever account twg is logged in as. Set `JIRA_SITE` only if that login sees several sites.
- **Google Calendar (optional), either or both ways.** When both are set up, their meetings are merged, and if one fails the other still shows:
  - **GNOME Online Accounts:** add your work Google account under Settings → Online Accounts with Calendar switched on, and set `CALENDAR_EMAIL`. Clearsky reads the calendar Evolution syncs locally, from its SQLite cache via `node:sqlite`, so it needs no login of its own. To include more calendars (a family or personal one), add that Google account in Online Accounts with only Calendar on, then tick the calendar in Clearsky's Settings (saved as `EVOLUTION_CALENDARS`). On a shared calendar like "Family", events only take your free time when you organise or are invited to them, or when one of your names (`CALENDAR_MY_NAMES`, say `Alex`) is in the title; the rest show greyed in the agenda. Holiday and birthday calendars are never picked automatically.
  - **Today's schedule** under Now / Next shows the day as a timeline: meetings as blocks (overlaps on their own line), your free slot in green, the rest of the workday, and a line for now. Hover over a meeting for its details (time, place, organizer, link, description); click to keep them open. The calendar names below the timeline hide or show each one (saved as `CALENDAR_HIDDEN`); a hidden calendar doesn't take your time either.
  - Times are 24-hour unless you pick 12-hour under Settings → General (`CLEARSKY_TIME_FORMAT=12`).
  - **iCal link:** in Google Calendar, open Settings, pick your calendar, then **Integrate calendar**, and copy **Secret address in iCal format** into `GOOGLE_CALENDAR_ICS`. Several addresses can be given, separated by spaces. Workspace admins often turn this off.
- **Agent:** GitHub Copilot CLI or Claude Code, each logged in with its own login (Settings → Agent → Agent; see [The agent behind your chats](docs/agents.md)). Clearsky passes no tokens to either.
- **Slack (optional, no token):** `clearsky add slack-mcp --trust` talks to Slack's own MCP server read only. You log in from Settings in your browser, agent chats read Slack with `door slack …`, and mentions show under Needs you. See [clearsky-slack-mcp](plugins/clearsky-slack-mcp/README.md).
- **Confluence (optional, no token):** `clearsky add confluence` lets agent chats search and read Confluence with `confluence …`, read only, through Atlassian's MCP server. You log in from Settings in your browser; Clearsky registers itself as a client, so there's no app or token to create. Jira stays on `twg`. See [clearsky-confluence](plugins/clearsky-confluence/README.md).
- **Jira fix versions and transitions (optional, no token):** chats can change Jira through the `twg` door, and `clearsky add jira-versions --trust` adds a narrower way to fix versions with one question per command: `jira-versions add 1.7.0 ABC-1 ABC-2`, `jira-versions remove …` and `jira-versions transitions ABC-1`, through Atlassian's Teamwork Graph CLI (`twg`) with your browser login; the Tasks board's ⋯ menu then lists the moves Jira allows. Each change asks you once in the chat, showing every ticket before and after; it writes nothing else in Jira. See [clearsky-jira-versions](plugins/clearsky-jira-versions/README.md).

The Settings page (`/settings`) runs `gh auth login --web` and `twg login` for you. When a login runs out or is missing (GitHub, Jira, a plugin's), a red line at the top of the menu says so on every page, and links to the Settings page that logs it in again. Pasted tokens and URLs are written to `~/.config/clearsky/.env` (mode 600) and never shown back. The page only listens on 127.0.0.1, and changes need a per-run token, so other websites can't use it. The config is read from `./.env`, then the repo's `.env`, then `~/.config/clearsky/.env`. Real environment variables override all of them.

### Team packs

If your team shares a setup, join it: `clearsky join <git repo, https link or file>` (or paste it on the welcome page, or in Settings → General). It fills in the organizations, tracker, agent, stand-up time, chat defaults, links and skills the team agreed on, and plugin settings such as the Slack app or the Grafana addresses (once you add the plugin), and keeps anything you set yourself. Tokens and the sandbox's doors are never part of a pack. A pack can also list the team's plugins, pinned to versions, and kinds of change the team suggests letting through without asking; you look at both and take them yourself.

To start one for your company, `clearsky team init ~/dev/clearsky-team` (or Settings → General → **Make a team pack**) writes a ready repo from your own settings: `clearsky-team.json`, a README for your colleagues, and folders for skills and work-only plugins, with no secrets in it. Push it to a private repo in your company's GitHub and share the link. See [docs/team-pack.md](docs/team-pack.md).

## Use

```sh
clearsky serve        # dashboard at http://127.0.0.1:7777, refreshes every 5 minutes
clearsky restart      # restart right away (chats carry on afterwards)
clearsky health       # is the running server well? (exit 0 or 1; --json for the report)
clearsky              # Markdown summary in the terminal
clearsky --json       # everything as JSON, for scripts and agents
clearsky standup      # stand-up summary (add --json for the data)
clearsky jira-debug   # raw twg output, if Jira data looks wrong
```

The page has a menu on the left and one work area beside it:
- **Work** is one list, grouped by what it needs from you: **Copilot now** (every open Copilot session, from here, a terminal or VS Code), **Needs you** (reviews, your PRs on your move, mentions), **Your tickets**, and **Waiting on others** (folded into one line). **Reviews**, **Your PRs**, **Mentions** and **Tickets** in the menu show just that part.
- Click a row (or press ↵) to open it in full in the work area: the PR, ticket or message with its details, a link to open it on GitHub, Jira or Slack, and the Copilot sessions about it. A Copilot session opens as its chat. Esc goes back. Ctrl-click a title to go straight to the source.
- **Ctrl+K** (⌘K on a Mac), or **Find anything** at the top of the menu, opens one box to find anything: PRs, tickets, mentions, Copilot chats, links, today's and tomorrow's meetings, servers, pages, Settings tabs, skills and a few commands. Paste a ticket key, `org/repo#12` or a link to open it even when it isn't in your lists. It searches what the page already has, so nothing extra is fetched.
- J/K move through the list, E marks the selected item done, H snoozes it, A opens the Copilot menu for it, O opens it on its site.
- **Done** (✓) hides an item until something new happens on it (a commit, review, comment or status change). Jira mentions are grouped per ticket, so marking one done hides the ticket until someone mentions you there again.
- **Snooze** (the clock) hides it for an hour, until tomorrow's stand-up, a week, or a date you pick, even if there's new activity. "Show N done, N snoozed" at the bottom of the list brings them back.
- **Calendar** in the menu has today as a schedule, and today and tomorrow as agendas; click a meeting for its details. The header of each list says when you're free until.
- Personal sources, such as School, each get a page under **Personal** in the menu.

Done and snoozed items are saved in `~/.config/clearsky/state.json`, so the plan respects them too.

"Has feedback" on your PR means someone commented after your latest commit; once you push, the PR shows as waiting for review.

The server also answers JSON on 127.0.0.1: `/api/source/<github|jira|jiraMentions|calendar|a plugin's name>`, `/api/plan`, `/api/work` (everything), `/api/standup`, `/api/issue/<KEY>`, `/api/pr?repo=<org/repo>&number=<n>` `/api/dismissed`, `/api/chat/sessions` and `/api/chat/sessions/<id>`. Add `?refresh=1` to skip the cache.

## Plugins

Clearsky's core is GitHub, your tracker (Jira or GitHub Issues), your calendars, the agent chat and your links. Everything else is a plugin you add: a folder with a `clearsky-plugin.json` and one ES module, with no build step and no dependencies to install. These have repos of their own and short names in Clearsky's catalog ([plugins/catalog.json](plugins/catalog.json)), each pinned to a released version:

| Name | What it does | Repo |
| --- | --- | --- |
| `grafana` | Logs and metrics for agent chats, read only, through `grafana …` | [clearsky-grafana](plugins/clearsky-grafana/) |
| `visma-flyt` | Messages, forms and weekly plans from Visma Flyt Skole | [clearsky-visma-flyt](plugins/clearsky-visma-flyt/) |
| `slack-mcp` | Slack through Slack's MCP server: mentions and read-only `door slack …` for chats, no token | [clearsky-slack-mcp](plugins/clearsky-slack-mcp/) |
| `confluence` | Read-only Confluence search and pages for chats, through Atlassian's MCP server | [clearsky-confluence](plugins/clearsky-confluence/) |

Not in the catalog yet (add it from its folder here until it has a repo):

| Name | What it does | Folder |
| --- | --- | --- |
| `jira-versions` | Adds and removes Jira fix versions for chats, after your OK, and lists transitions, through Atlassian's Teamwork Graph CLI (twg) | [clearsky-jira-versions](plugins/clearsky-jira-versions/) |

```
clearsky add slack-mcp                           # from the catalog: its repo, at the pinned tag
clearsky add github:someone/clearsky-weather     # a GitHub repo (#ref and /sub/folder work too)
clearsky add https://git.example.com/me/plug.git # any git repo, with your own git login
clearsky add npm:clearsky-weather@1.2.0          # an npm package, fetched without running its scripts
clearsky add ./my-plugin                         # a folder here
clearsky plugins                                 # what's added, and what the catalog has
clearsky update [<name>]                         # fetch again from where it came from (a #tag stays put)
clearsky update --check                          # newer version tags, without fetching code
clearsky update <name> --to v1.3.0               # move it to another tag, branch or commit
clearsky remove <name> [--data]
```

Or do the same under **Settings → Plugins**. Either way, you see what a plugin reaches (hosts, programs, files) before any of its code runs, and Clearsky loads it at its next start.

A plugin you add runs in a sandbox of its own (srt, like the agent chats'): every fetch is a separate process that reaches only the hosts in its manifest, reads only its own code, writes only its own data folder, and gets only its own settings, with nothing of Clearsky's environment. Clearsky itself never loads its code. Its files are hashed when it's added (git ones also pinned to the commit), and a plugin whose files changed isn't loaded until you update it. A plugin that can't work in the sandbox, say because it opens a browser to log in (School) or lends chats a login (Grafana), says why in its manifest and is added only with `--trust` (or the box in Settings).

How to write one is in [docs/plugins.md](docs/plugins.md). For a quick private source there's still `~/.config/clearsky/sources/*.mjs`: one file each, loaded as it is, never shared. The hooks are the same; see the comment at the top of [lib/sources.mjs](lib/sources.mjs) and [test/sources/school.mjs](test/sources/school.mjs).

Work and personal stay apart: a source sets `area: 'work'` to sit with GitHub, your tracker and Slack on the **Work** tab, or leaves it out to land on the **Personal** tab (school, training and the like). Only the calendar mixes the two: personal events show in the day schedule on both tabs.

## Its own window

`clearsky app` opens Clearsky in a window of its own (Chromium's app mode: no tabs or address bar, its own taskbar icon), starting the server first if it isn't running. The installer adds it to your app menu as **Clearsky**. It uses your normal browser profile, so links to GitHub and Jira open logged in. Any Chromium-based browser works (`CLEARSKY_BROWSER` picks one). The server is unchanged, so a browser tab still works too.

## Getting things done

Each row says whose move it is. Copilot's PR reviewer bot doesn't count as a reviewer: its comments show as a note ("Copilot left 3 suggestions") and never make a PR your move. Review threads you answered last, and outdated ones, aren't yours either. A PR nobody has been asked to review says **No reviewer yet**; open it and use **Request review** to pick people (GitHub's suggestions first, with who is already asked or has reviewed marked). Jira tickets in review, QA, testing or blocked statuses sit under Waiting on others. **Done** hides an item until something new happens on it, such as a person reviewing or its state changing, not a bot comment or your own push. What you did from Clearsky shows on the item ("You: Asked anna to review, 5 min ago"). The ↻ next to the page title shows how fresh the data is and refreshes everything; merged PRs drop out even before GitHub's search catches up.

PRs and tickets link to each other: a PR shows the Jira tickets in its title or branch (even ones that aren't yours) and the GitHub issues it closes, and a ticket shows its PRs with their state. Click one to open it in Clearsky. **Your PRs** and **Tickets** are tables with the branch too: a PR's head branch, and for a ticket, its PRs' branches plus any local or pushed branch in your clones under `~/dev` (or `CLEARSKY_CODE_DIRS`) with the key in its name. Drag a column header's edge to resize it, and use **Columns** to hide one; that's kept in the browser.

**Read by you.** Your PRs say whether you've read the code in them that you didn't write yourself: commits by Copilot (its Co-authored-by line, or pushed by a Clearsky chat), Copilot's coding agent, Claude or a colleague. **Mark read** remembers the commit you read up to; new commits after it show as "2 new", with a link to just those changes. PRs with unread code come first under **Not read by you**, and the ones reviewers are already on (or approved) move to **Needs you** in Work. Asking for review on one you haven't read asks you first. In Settings, **Your PRs: Everywhere** also includes PRs you opened outside the work organizations; PRs Copilot's coding agent opened for you are included either way.

## Running it

Settings → System has **Restart**, and a small **Restart to update** line (at the top of Settings and of the menu) says when a restart would load something: newer code on disk after a `git pull`, a plugin added, removed or updated, or a setting read only at start. Restart (and `clearsky restart`) restarts at once. Chats are kept, so every chat carries on afterwards: a turn that was running stops there, and your next message in that chat continues it. To start Clearsky at login and keep it running, `contrib/clearsky.service` is a systemd user service (instructions inside); it sets `CLEARSKY_SUPERVISED=1`, so a restart hands over to systemd. SIGTERM (systemd, `docker stop`, Ctrl-C) stops agents, VMs and the sandbox proxy before exiting. One unexpected error is logged and Clearsky goes on; five within ten minutes restart it clean. `GET /api/health` (and `clearsky health`) says whether the server is well: its event loop answers in time, the scheduler still ticks, and errors aren't piling up. The service unit pings systemd's watchdog only while it's well, so a hung server is restarted. A schedule can also be a **watch**: under **Only when** it picks a check a plugin offers (Grafana: new kinds of log lines, log lines over a limit, no log lines, a metric over or under a limit), which runs a fixed query on the schedule with no AI, and only when it finds something does a chat start with what it found (or, with **Just tell me**, a push to your phone). "Only what's new" fires only on kinds of lines the watch hasn't seen in 7 days, the same finding stays quiet for an hour, and a watch starts at most four chats a day before it only tells you. A check on an environment that asks every time (Grafana prod) waits for **Approve check**, which covers that exact query: change it and it asks again. A schedule's **When** takes `weekdays 08:30`, `mon,thu 16:15`, `every 2h`, `every 15m` (at least 5) or any five-field cron line (`cron */10 8-17 * * mon-fri`), in local time; a run that comes late runs once when Clearsky is back, except a daily-style one over 6 hours late, which counts as missed. A schedule can also run on a **webhook** (Add webhook, or When `on webhook` for one that runs on nothing else): `POST /hooks/run/<id>` with its secret as `Authorization: Bearer <secret>` starts the run, so a Grafana alert's contact point can start a watch or a chat. A firing Grafana alert's summary and labels go to the chat as data, a resolved one is only noted, and the same alert again within the watch's quiet time (30 minutes for a plain schedule) runs nothing. Chats a schedule or watch starts run with nobody watching, so they have limits (Settings → Agent → Unattended chats): one still working an hour after it started is stopped, a question nobody answers within an hour is denied and the chat goes on without it, and at most 20 such chats start a day (past that, schedules skip and watches only tell your phone); a message of yours takes such a chat over and lifts the limits. **Pause all** on the Schedules page stops every schedule and watch from running on its own, and stops the chats they have working, until you resume. Every run Clearsky starts by itself (a schedule's chat, a run that was missed) is a row in the run ledger, `~/.config/clearsky/runs.db` (SQLite, built into Node 22.13+; `lib/ledger.mjs`): each due time runs once, even across a restart or a second Clearsky, and runs a stop cut short are closed at the next start with a note instead of staying "running". Starts, restarts (with how many chats were busy), stops and unexpected errors are logged to `~/.cache/clearsky/clearsky.log` (`CLEARSKY_LOG` for another file).

### In Docker

`clearsky docker up` (that is, `node bin/clearsky.mjs docker up`) builds and starts Clearsky in a Linux container, on http://127.0.0.1:7777. It takes everything from the same settings as natively: the folders under Settings → Agent → "Folders Copilot may use" (and the general-chat folder) are mounted at the same paths, so they are also the container's fence. Tool folders you have are mounted alongside: Clearsky's and Copilot's, `~/.gitconfig`, JDKs, `~/.m2`, `~/.gradle`, `~/.sdkman` and GNOME's calendar caches. `clearsky docker mounts` lists them. After changing the folders in Settings, run `clearsky docker up` again to mount them; Settings points out a folder the container doesn't have. Also: `clearsky docker down`, `clearsky docker logs`. Anything extra goes in `docker-compose.override.yml`. On Windows, run it from WSL: paths are mounted as they are. Natively in WSL2 is simpler, though: see [Clearsky on Windows](docs/windows.md).

What the container doesn't have is srt, so the container is the chats' only fence. They see only what is mounted, but their network isn't limited to the sandbox's hosts, nothing asks before a new host, and GitHub changes don't go through Clearsky's gate. So chats there run in Ask mode, where every step asks, even when Sandboxed is picked. `clearsky doctor` and the welcome page say so too. For Sandboxed chats and the sandbox's doors, run Clearsky natively.

A container has no keyring, and gh and Copilot keep their logins in one, so Clearsky's container runs a keyring of its own (and keeps twg's login folders beside it), kept in `~/.config/clearsky/container/` (yours only). Log in once after the first start: `clearsky docker login` brings over the logins this machine already has: gh's, which Copilot uses too. twg logs in through your browser as usual (`twg login`): in case its login calls back to a port on 127.0.0.1, that runs in a one-off container on this machine's network while Clearsky pauses, and it prints the link to open. Anything else it can't bring over is done in the browser too. Your machine's own keyring and logins aren't used or changed.

Online Accounts calendars are found from `~/.config/clearsky/eds-sources.json`, which Clearsky writes whenever it runs natively. The School plugin's login (BankID) needs a browser, so log in natively and then hand it over with `clearsky school-handover` before starting the container; it moves the login from your keyring into the container's. Desktop notifications aren't available in the container. Updating: `git pull`, then `clearsky docker up` (Restart alone doesn't load new code into the image).

`npm test` includes a browser check of every view when Playwright is installed, and skips it otherwise.

## Notifications

While `clearsky serve` runs, it checks GitHub, Jira mentions and Slack every 3 minutes (Settings → General, or `CLEARSKY_POLL_MINUTES`), and GitHub again when you come back to the window and it is over a minute old. When something new needs you (a review request, a PR turning to your move, a mention), you get a desktop notification with an **Open** button on workdays from 07:00 until two hours after your workday ends. Dismissed and muted items stay quiet. Banners go straight to the desktop over D-Bus (`gdbus`), because Ubuntu's AppArmor profile for `notify-send` blocks the click on **Open**; a newer banner for the same item replaces the old one. Without D-Bus it falls back to `notify-send` (`CLEARSKY_NOTIFY=notify-send` forces it), and without either, the bell at the bottom of the menu turns on browser notifications instead. `CLEARSKY_NOTIFY=off` turns them off. New things also get a dot in the page and a count in the tab title until you've looked. A review request notifies when it's (re-)requested, not on every push or comment; a GitHub thread you were mentioned in notifies once; a status that flips back and forth notifies once; more than two at a time become one banner. **Notifications** in the menu lists the last 100 sent (kept across restarts), with links, to see why something came.

## Agent chat

The chat runs in the GitHub Copilot CLI or in Claude Code, on your machine and with that agent's own login; [The agent behind your chats](docs/agents.md) compares them, and says how to use both. The menu, the top bar and Settings call it **Copilot** whichever agent it is, and the rest of this section does too. **✦ Copilot** in the top bar opens a chat. The first message includes what's on your dashboard, so you can ask things like "what should I do first?". Answers link ticket keys and PRs with hover cards.

**Settings → Agent** sets what a new chat starts with: model, reasoning effort, access mode, the folder for general chats, and the folders Copilot may use. In the panel you can pick the model and reasoning effort, how much Copilot may do: **Ask** (Allow/Deny buttons for each step), **Sandboxed** (Copilot runs in Anthropic's sandbox runtime and everything inside runs; it asks only at the sandbox's doors out, see below), **Full** (Clearsky says yes to anything Copilot still asks; denied patterns stay denied), Read only, or Plan only, and click a skill to use it. A new chat starts Sandboxed when the sandbox can run on your machine (srt, plus `bubblewrap`, `socat` and `ripgrep` on Linux; `clearsky doctor` checks), and in Ask mode when it can't, unless Settings → Agent → Access names a mode. Every mode runs Copilot in its Agent Client Protocol mode, so whenever Copilot wants your OK, even in Full, you get Allow/Deny buttons instead of a refusal, and long builds aren't cut off. Copilot runs in the Clearsky folder (or `AGENT_CWD`), so the skills below are available. A chat about a PR or ticket starts in that repo's clone, or the worktree with the PR's branch. Copilot may use files under **Settings → Agent → Folders Copilot can change** (default `~/dev`, passed as `--add-dir`) without the "Access paths outside trusted directories" question. If `copilot` isn't on your PATH, Clearsky looks under nvm, or set `COPILOT_BIN`. Clearsky's own tokens are not passed to it.

**The sandbox and its doors.** Clearsky doesn't try to judge shell commands: srt, which Clearsky runs as a library, keeps Copilot to your folders and the allowed hosts. Inside those folders, what would be run later outside the sandbox can be read but not written (`repoGuards` in `lib/sandbox.mjs`): git hooks and git settings of every clone, the agent's own settings (MCP servers, skills, hooks, instructions), Clearsky's run folder in `/tmp`, and editor or agent settings in the chat's repo that git doesn't track. On Linux, where srt can't filter Unix sockets, a chat doesn't see the machine's `/tmp` (other programs' files, and the sockets of the X server, tmux, an ssh agent or an editor): it gets a `/tmp` of its own, kept in memory, and `$TMPDIR` is its scratch folder on disk. Your GitHub login never enters the sandbox: Copilot, git and gh inside get stand-ins, and srt's proxy adds your `gh` login on the way to GitHub. The proxy also decides what reaches GitHub (`lib/github-gate.mjs`): reading goes through, and so does everyday work on a branch, PR or issue in the repos the chat's folder had when it started (each change shows in the chat). Anything else waits until you click Allow in the chat, however the command was written: a merge, a delete, your approval of a PR, a push to a shared branch, a change to another repo, or any call that isn't on the everyday list. Copilot's built-in GitHub tools are off in the sandbox. Two more doors are small commands in `scripts/sandbox-bin` that hand work to Clearsky over a private socket (`lib/broker.mjs`): `twg` (Jira; its login is in files the sandbox hides; reads run at once, changes ask) and `outside <command>` for anything that can't run inside, like tests that start Docker containers. Settings → Agent → Never ask before lists Jira and `outside` commands that go through without asking. `review --ticket <KEY>` (or `--goal "…"`) gets a proper review of the chat's change before it opens a PR: Clearsky works out the diff and reads the ticket itself, and a fresh Copilot session in its own sandbox, which can only read the repo, reviews it knowing nothing but the goal and the code (`lib/review.mjs`). It answers with a `verdict` JSON block that Clearsky checks itself (a closed set of verdicts and severities; a malformed answer is sent back for correction at most twice, then counts as no verdict; "ready" with a blocker or major finding counts as fix first), and the chat gets the findings and `VERDICT: ready` or `VERDICT: fix first`. When the reviewers find a blocker or major problem, one more fresh agent, read only like them, tries to disprove every finding against the real code (its callers, guards and settings) before the chat sees it, as zeroshot's code-review finalizer does: it may drop a finding with the reason, merge a repeat into the one it repeats, or lower a severity, never add or raise one (`runReview` and `applyChecks` in `lib/review.mjs`). Clearsky then decides the verdict from what is left: fix first while a blocker or major finding stands. If the checker gives no readable answer, every finding stands, marked unchecked. Each round is focused (bugs, regressions, security, missing parts of the goal); once a focused round says ready, a full pass adds two hunters before that ready counts, one for callers and code the change no longer fits (contracts) and one for claims in the ticket, docs, comments and test names that the code doesn't make true, and their findings go through the checker too (`reviewStages`; `AGENT_REVIEW_DEPTH=full` runs everything every round, `focused` never runs the hunters). `--notes` passes the checks the chat ran, which the reviewer treats as claims. By default two fresh reviewers run side by side, one checking the change against the goal and one checking the code, and both must say ready (`AGENT_REVIEWERS=code` for one that does both); `AGENT_REVIEW_MODEL` takes one model or two (acceptance, then code), all in the chat's own agent. A repo can add its own rules in `.clearsky/review.md`, which Clearsky reads from the branch the PR goes to, so a branch can't loosen the rules it is judged by. Those rules can also name other branches the reviewers should check the change against, such as release branches that call a shared workflow: a line `Branches: v3.0, v2.22, release/*` (a `*` picks the newest eight) and optionally `Branch paths: .github/` to copy only some folders. Clearsky fetches each branch and gives the reviewers a read-only copy of its plain files as it is on origin, next to the repo; a branch that is missing or too big (over 3,000 files or 40 MB) is named to the reviewers as not checked (`branchRules` and `writeBranchFiles` in `lib/review.mjs`). Clearsky also runs that loop itself (`lib/review-loop.mjs`): a chat that ends with a `DONE:` line gets a review, "fix first" sends it the findings, and its next change is reviewed again by itself, at most `AGENT_REVIEW_ROUNDS` rounds (default 3), after which it's over to you. Each verdict is tied to the exact change it judged (a git tree of the working state), and the rounds are kept in `state.json`, so a restart doesn't reset them. A chat that opens a pull request, or marks one ready, without a ready verdict for its current change gets a card first (Allow opens it anyway); drafts go up freely unless `AGENT_REVIEW_REQUIRED=all-prs`, and `off` turns this off. Only chats that are tasks go into that loop: a chat started on a ticket or PR is a task, any other chat is a talk (a question, a discussion) until you switch it with Task/Talk in the chat header (`kindOf` in `lib/tasks.mjs`). A talk that ends with a `DONE:` line while its repo has a change becomes a task then and is reviewed, however it was started; only a chat you made a talk yourself stays out. Its review's goal is the ticket it was started on, else the first ticket you named in your messages to it (tickets it creates itself, like sub-tasks, don't count), else what you typed to start it. A talk gets no automatic reviews, no stage chip and no card on the board, though its PRs still go through the PR door. Each task is on that one pipeline (Working, Checks, Review, Fix, Ready, Needs you, then the PR, its CI and reviewers, and the merge, which are GitHub's), worked out fresh from the review record, the last before-done check and the PRs Clearsky already fetches (`lib/tasks.mjs`): a chip on its Work row and in the chat header says where it stands ("Review 2/3: fix first"), and clicking it shows the pipeline with the task lit and every review round and check it went through. Agent → Tasks is the board: a column per stage with a count, optional lanes by repo, ticket, project or agent, and filters (mine or all, which adds scheduled runs and hand-offs; repo; agent; needs you only; merged tasks from the last day, all or none: a merged task drops off a day after its merge) kept in the address bar so a view can be bookmarked. Drag a card to another column, or use its ⋯ menu, to move it by hand (`MOVES` in `lib/tasks.mjs`, the one table the page and the server share): Working sends the chat your note and clears any ready review, Checks runs the before-done check, Review starts a round (one more after the limit), Fix sends the last findings again, and Ready skips the reviewers for the change as it is, optionally the check too, until the chat edits again. GitHub's columns are never drop targets, and a task is only Merged when GitHub says its PR was merged (Clearsky asks GitHub about each PR a chat named, by number or by the branch it pushed, so one opened by someone else, in another org, or already merged counts too). Each move waits 10 seconds with Undo and goes to the agent log. Each card has buttons for what you'd do next: Open, Message, and the obvious step for its stage (Review now, Review again, One more round, Answer, Send back). Every card's ⋯ menu also opens the chat, sends it a message (which starts its agent again if it isn't running) and shows its rounds; New task starts a chat that is a task from its first message, and recent talks under the board each have Make it a task.

**Long tasks.** A chat used to stop when a turn waited on something long: a full build, `vm` tests, a CI run. In the sandbox, Copilot now starts those as background jobs with `bg <command>` (`bg vm <command>` in its VM, `bg outside <command>` on your machine after your OK) and ends its turn; Clearsky runs the job outside the turn, with the chat's own fence and the VM line, and wakes the chat with how it ended and the end of its output (`lib/jobs.mjs`). `jobs` lists them, `jobs log <id>` shows output so far, `jobs stop <id>` stops one; they also show in the chat's side pane. The list lives in `~/.config/clearsky/jobs.json`, so a result that hadn't reached its chat, or a job a restart cut short, still reaches it after Clearsky starts again. A restart waits for running jobs. The watchdog (`lib/watchdog.mjs`) nudges a chat that stops before its task is done (a limit, an error, an answer that stops mid-step or says there's more to do, or a turn with no word and nothing running for long), at most a few times per task; it never nudges a chat that asks you something, hands the next step to you ("run these, then tell me"), waits on your OK, has a job running, or that you stopped. Settings → Agent → Long tasks sets how many nudges and how soon; the side pane pauses it per chat.

**＋ PR or ticket** attaches pull requests and Jira tickets to your next message: pick from what's on your dashboard, or paste a key (ABC-1234), `org/repo#12` or a link. Clearsky adds their details (description, status, files and reviews, latest comments) in front of your message, so you don't have to explain what you mean. The ✦ on any PR or ticket row asks about it, or runs one of your skills on it, in a new chat with that item attached.

**Starting Copilot on a PR or ticket** (the **Start it in Copilot** next step, a skill from the ✦ menu, or **Start in a new chat** on a New task card) first shows a small start box: **Anything to add** for your own instructions (only the backend part, ask before changing the schema…) and **Skill**, with the usual one picked (feature-delivery for a ticket to start, continue-work to carry on) and **None** to send just the ticket and your words. Enter starts it as it is, so a quick start is still one key; Esc cancels, and Shift+click on the button skips the box.

**Memory.** Copilot keeps notes across chats in one short Markdown file on your machine, `~/.local/share/clearsky/memory/memory.md` (at most 4 KB, outside any repo). Every new chat is told where it is and reads it from disk, using the part under `## All chats` and the part under `## owner/name` for the repo it works in. Copilot never writes it: when it learns something worth keeping (how you like things done, how a repo builds or tests), it suggests a note at the end of its answer, shown as a **Remember** card with Save, Edit and Skip. Only Save writes it. In the sandbox Copilot can read the file but not change it. You can read and edit the whole file under **Settings → Agent → Memory** (`lib/memory.mjs`).

**New tasks get their own chat.** When a chat decides on new work (a follow-up ticket it made for you, a separate bug it found), it doesn't start on it there. It shows a **New task** card with the ticket and a short hand-off, and asks: **Start in a new chat** (the default) or **Continue here**. A new chat starts with the ticket attached and the hand-off as its first message, in the repo's clone, and the card in the first chat links to it. That chat stays about its own work.

Type **/** in the message box for skills and every slash command your Copilot offers (`/review`, `/plan`, `/compact`…), plus `/new`, `/history` and `/ref` for the chat.

A chat uses the whole work area, with what it's about (linked PRs and tickets, folder, status), your skills and its settings on the right. The menu has Settings and a Light / Dark / Auto theme switch (saved per device); on a phone it folds away behind ☰. In Chrome, 🎤 next to Send lets you talk instead of typing (so does the 🎤 in the corner of the start box, a Remember card you edit, and the memory editor in Settings); the browser sends the audio to Google to turn it into text, and nothing is sent to Copilot until you press Send.

**Copilot** in the menu lists the chats that are working or waiting on you, plus the ones you used lately here, each with a status dot. Click one, or press Alt+1…9, to switch; Alt+N starts a new chat. Switching (or reloading the page) doesn't stop a chat: it carries on in the background, and when you come back you see any question it's waiting on and follow it to the end. **Stop** ends a turn on purpose.

**History** lists your Copilot sessions as Copilot itself knows them, whether you started them here, in a terminal or in your editor, with ones open elsewhere marked. Click one to see the conversation and carry on with it. The chat you had open comes back after a page reload. Click a chat's title to rename it (the name is kept in Clearsky). A chat you start with ✦ on a ticket, PR or GitHub issue is named after it ("ABC-6519 · Fix capture timeout") in Clearsky. A PR, the Jira key in its title or branch, and the GitHub issues it closes count as one piece of work, so ✦ on any of them offers **Continue** on it before a new chat. A message you send while Copilot is still working waits and goes when the turn ends; Enter on an empty box, or **Stop**, stops the turn.

Sessions show up next to the PR or ticket they are about: one you started from that row or attached it to, one running in a checkout of the PR's branch, or one with the PR or ticket key in its title or branch. A dot shows if it is working (green), waiting for you (blue) or needs your OK (amber), and a click reopens it; the ✦ menu also offers **↩ Continue**. Any session that is working or waiting, linked or not, is listed under **Copilot now** at the top of Work, and one waiting for you counts in its number.

## Hand-offs

✦ on a PR, GitHub issue or ticket → **Work on it now, by itself** (or **From my next meeting**) hands it to your agent. It works on hand-offs one at a time, always in the sandbox: on a feature branch, with the tests and a `review` before it opens anything, and it opens the PR as a draft. It never merges, approves, closes or deletes. The sandbox's doors still decide what leaves your machine, so a step that needs your OK waits for it in the chat. **Hand-offs** in the menu shows each one with its chat and how it ended: a draft PR (which then waits under Your PRs as not read by you), or a sentence on what it needs from you. They're kept in `~/.config/clearsky/handoffs.json`; a restart stops the one running, and its chat can carry on.

## Skills

`.github/skills/` contains these skills. GitHub Copilot (the CLI and agent mode in VS Code) and Claude Code both read them:

- **triage-my-work:** runs `clearsky --json` and sorts everything into Do now / Today / Later / Waiting on others.
- **review-my-queue:** goes through your review requests, smallest and re-reviews first, and drafts review notes. It never submits a review unless you tell it to.
- **continue-work:** checks a PR or ticket (CI, conflicts, unresolved review comments, what the ticket still asks for), then carries on with what's left after asking once. It never merges, approves, force-pushes or posts comments without asking. From ✦ on a PR in Clearsky, the chat runs in your local clone of that repository (found under `~/dev`, or `CLEARSKY_CODE_DIRS`).

- **write-like-me:** anything posted as you (review comments, replies, PR descriptions, ticket comments, Slack) in your own voice: short, to the point, no filler. It reads your voice profile, `~/.copilot/voice.md`, if you have one; [Make your agent write like you](#make-your-agent-write-like-you) says how to make it.

Inside this repo the agent picks them up automatically. To have them in every repo, copy them to your personal skills folder, `~/.copilot/skills` for Copilot or `~/.claude/skills` for Claude Code:

```sh
mkdir -p ~/.copilot/skills && cp -r .github/skills/* ~/.copilot/skills/
mkdir -p ~/.claude/skills && cp -r .github/skills/* ~/.claude/skills/
```

Then ask "triage my work" or "review my queue".

## Design docs

[docs/](docs/index.md) has the design docs in Markdown, with rendered HTML next to them (`npm run docs`): [how Clearsky works](docs/architecture.md), [how chats are fenced: sandbox, VM and Docker](docs/sandbox.md), [where your tickets live](docs/trackers.md), [the agent behind your chats](docs/agents.md) and [running it in a container, reachable from the phone](docs/remote-access.md) (on hold).

## Notes

- **Now / Next** treats back-to-back meetings (under 5 minutes apart) as one busy block and counts free time until the next meeting or `CLEARSKY_WORKDAY_END`. It then picks tasks in this order: PRs ready to merge, fresh mentions, reviews (re-reviews and small ones first), your blocked PRs, and tickets in progress. A task is picked only if its rough time estimate fits.
- With Jira, data comes from `twg jira workitem query --jql … --fields …` and `twg jira workitem get <KEY> --comments` (comments keep their rich-text bodies and @mentions), with `-o json`; Tasks board moves use `twg jira workitem transition`.
- Jira mentions are found with `comment ~ currentUser()` over the last 14 days. Each match is then confirmed by finding your account id in a mention in the comment's rich text. Mentions stay listed for the whole window; Jira's "seen" state isn't available. You can override the search with `JIRA_MENTIONS_JQL`.
- The server listens on 127.0.0.1 only and caches results for 2 minutes. Use the Refresh button to force a fetch.
- `npm test` runs the tests against a mocked GitHub and Slack, plus a fake `twg`.
- Before publishing a fork or a team pack, `node scripts/leak-check.mjs` (add `--history` for every past version) looks for real tokens, email addresses, home folders and words of your own listed in `~/.config/clearsky/private-words.txt`.

## License

MIT, see [LICENSE](LICENSE).
