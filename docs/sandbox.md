# How chats are fenced: sandbox, VM and Docker

An agent in a Clearsky chat can edit your code, run builds and start containers, without seeing your keys or reaching anything you haven't allowed. Three things make that work:

- **A sandbox per chat** for the agent itself.
- **A virtual machine per chat** for builds, tests and Docker.
- **One proxy in Clearsky** that every byte leaving either of them goes through.

Clearsky is the only place that holds your real logins. The sandbox and the VM get stand-ins that are worthless anywhere else.

![Clearsky holds the logins, the proxy and the doors; each chat has a sandbox for its agent and a VM for its builds and containers](fences.svg)

## The sandbox: where the agent works

Each chat's agent (GitHub Copilot CLI or Claude Code, see [The agent behind your chats](agents.md)) runs inside Anthropic's sandbox runtime: bubblewrap on Linux, the system sandbox on macOS.

- **Files.** It can change the chat's repo and the folders you list in Settings. It can read what a build needs, such as your JDKs, Node and your Maven cache. Your home folder, SSH and cloud keys, browser profiles, shell history and Clearsky's own settings are not there at all.
- **No back doors.** Git hooks and editor or agent settings, which would run later outside the sandbox, can't be written. The Docker socket and your desktop session's services are hidden.
- **Network.** The sandbox has its own network and only one way out: Clearsky's proxy.
- **Doors.** For what it can't do inside, the agent runs a small command that asks Clearsky:
  - `vm <command>` runs a command in the chat's VM;
  - `bg …` runs a command in the background and wakes the chat when it's done;
  - `outside <command>` runs on your machine, but only after you OK it.

  Clearsky knows which chat is asking and refuses anything outside that chat's folders.

The sandbox fences files and network, not CPU. That is why builds go to the VM by default (Settings → Agent → Run builds in), and anything left in the sandbox runs at low priority.

## The VM: where builds and containers run

Each chat that runs `vm` gets a virtual machine of its own (QEMU with KVM, no admin rights needed). It has its own kernel, its own share of your cores and memory, and its own Docker. A container that breaks out lands in the VM, not on your laptop.

- **Fast to start.** The VM image is prepared once, and a booted VM is saved. After that, a chat's VM resumes from the saved one in about a second, on a disk of its own that is deleted when it stops.
- **What it sees.** It gets a copy of the chat's repo, copied in before each command and back after. It also gets your JDKs and your Maven repository, read only. Nothing else from your machine is in there.
- **How long it lives.** It keeps running, with its containers, volumes and background jobs, when the chat's agent closes and when Clearsky restarts or crashes: the next Clearsky picks it up again. It stops when you stop it, or after 30 idle minutes when it holds no containers or volumes. While Clearsky is down the VM still can't reach anything: its only way out goes through Clearsky.
- **Taking turns.** Settings → Agent → VMs at the same time decides how many run at once (one by default). Another chat's `vm` command waits in line and says so. A VM with nothing running and no containers or volumes gives its place up to the next chat; one that holds containers keeps its place until it's stopped.

![A vm command: Clearsky checks the chat, resumes its VM, copies images and the repo in, runs the command, streams the output back and copies the results back](vm-command.svg)

### How the containers are controlled

Nothing outside the VM talks to its Docker. Your build drives Docker inside the VM, as it would on any Linux machine: Testcontainers, `docker compose`, `docker build`. Clearsky only does four things to it, all from outside:

- **Sets it up** when the VM starts. Docker, build steps and every container get the proxy, and a firewall in the VM refuses anything that tries to skip it.
- **Watches it.** Container starts, stops and failed image pulls show up as short notes in the chat. The VMs page lists containers, ports and load.
- **Feeds it images.** The VM has no registry logins. A private image is pulled by your own Docker or Podman with your login, on your machine, and copied into the VM. Public images come through an image cache shared by all VMs, so a layer is downloaded once.
- **Stops it**, together with the VM.

A server you start in the VM, such as your app or a dev server, can be opened in your browser. Clearsky forwards its port to your machine only, and only when you press Open.

## One way out

Everything that leaves the sandbox, the VM or a container goes to Clearsky's proxy.

![The sandbox, the VM and its containers all go out through Clearsky's proxy, which checks the host list, asks about new hosts, adds logins and checks GitHub changes](one-way-out.svg)

- **Allowed hosts** go through: GitHub, your tracker, the agent's own service, common package registries, plus the hosts you've allowed.
- **A new host** is held while a card in the chat asks you. You can allow it for now, for this chat or always.
- **Logins are added on the way out.** Inside, the GitHub, Maven and npm logins are stand-ins. The proxy swaps in the real value, and only on requests to the host that login belongs to.
- **GitHub changes** in the chat's own repo and branch go through and are logged. Other repos, merges, deletes and pushes to main ask you first.
- **Sending data** to a host you only allowed for reading asks again, and the card shows the request.

## Limits

- The VM needs Linux with KVM (on Windows, inside WSL2). Without it, builds run in the sandbox and Docker tests need `outside`.
- Containers don't trust the certificate Clearsky uses when it reads HTTPS to add logins. So a Dockerfile step that downloads from GitHub or a login-protected repository gets a certificate error. The VM's own tools do trust it.
