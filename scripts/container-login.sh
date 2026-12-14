#!/bin/sh
# Logs gh, twg (Jira) and Copilot in inside Clearsky's container, into its own folders:
#   clearsky docker login            (all three; or docker compose exec -it clearsky clearsky-login)
#   clearsky docker login twg        (just one: gh, twg or copilot)
# Each prints a link to open in your browser. Settings in Clearsky can do gh and twg too.
set -eu
. "$HOME/.session-bus"
want="${1:-all}"
if [ "$want" = all ] || [ "$want" = gh ]; then
  gh auth status >/dev/null 2>&1 && echo "gh: logged in" || gh auth login --hostname github.com --git-protocol https --web
fi
if [ "$want" = all ] || [ "$want" = twg ]; then
  # The browser login may need to reach back into the container: `clearsky docker login` runs it
  # in a container on your machine's network for that.
  twg login
fi
if [ "$want" = all ] || [ "$want" = copilot ]; then
  copilot login
fi
