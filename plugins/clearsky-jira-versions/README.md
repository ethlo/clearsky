# Jira versions for Clearsky

A [Clearsky](https://github.com/ethlo/clearsky) plugin. Add it with `clearsky add jira-versions --trust` (or Add under Settings → Plugins). It needs `--trust` because it lends chats a door with your login, so it runs inside Clearsky.

Clearsky reaches Jira through `acli`, but acli can't set a ticket's fix versions (`acli jira workitem edit` has no flag for them) and can't list the status moves a ticket allows. This plugin fills both gaps with Atlassian's [Teamwork Graph CLI](https://developer.atlassian.com/cloud/twg-cli/) (`twg`). Chats run:

```
jira-versions show KEY…                  each ticket's fix versions
jira-versions add VERSION KEY…           add a fix version, keeping the others
jira-versions remove VERSION KEY…        take a fix version off
jira-versions transitions KEY            the status moves the ticket allows now
jira-versions raw KEY                    what twg sends for a ticket's fix versions, as it is
```

The Tasks board uses it too: a card's ⋯ menu lists the moves Jira allows from the ticket's status, instead of the statuses seen on other tickets.

## Setup

1. Install twg (macOS and Linux, WSL included; Windows has a PowerShell installer and MSI, see [installation](https://developer.atlassian.com/cloud/twg-cli/getting-started/installation/)):

   ```bash
   curl -fsSL --retry 2 https://teamwork-graph.atlassian.com/cli/install | bash
   ```

2. Log in under Settings → Plugins → Jira versions. That runs `twg login`: Atlassian's page opens in your browser, you pick the site and accept. No API token. (`twg login` in a terminal does the same.)

twg keeps the login in its own config folder, which chats can't read. Set **Jira site** (like `acme` or `acme.atlassian.net`) only if your login sees several sites, and **twg program** if twg isn't on your PATH or in `~/.local/bin`.

## What it does with your login

It reads a ticket's fix versions, lists its transitions (without moving it) and writes the fixVersions field, nothing else. Each `add` or `remove` asks you once in the chat, listing every ticket with its fix versions before and after; tickets that already have (or don't have) the version are left alone. Every call is in Copilot's changes. Status moves stay with acli: `acli jira workitem transition --key ABC-1 --status "Done"`.

twg has its own setting in Atlassian Administration → Connectors → Teamwork Graph CLI, apart from the Rovo MCP server's. By default it allows reads and writes; if your admin turned writes off, `add` and `remove` say so.
