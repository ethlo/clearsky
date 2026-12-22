# Clearsky in a Linux container: the same on Linux, macOS and Windows (Docker Desktop).
#
# The container is also Copilot's fence: it sees only what docker-compose.yml mounts. Paths
# inside are the same as on your machine (your home is mounted at the same place and the
# container runs as you), so chats, worktrees and Copilot's session state line up.
#
#   node bin/clearsky.mjs docker up     then open http://127.0.0.1:7777 (and "Install app" in the browser)
FROM node:22-bookworm-slim

# The tools are pinned, so a rebuild gets what was checked, and gh is checked against its
# release's checksums. Raise a version on purpose (and gh's sums with it).
ARG GH_VERSION=2.62.0
ARG GH_SHA256_AMD64=41c8b0698ad3003cb5c44bde672a1ffd5f818595abd80162fbf8cc999418446a
ARG GH_SHA256_ARM64=a165413209aab98bfb1db9629b97bc9c59778d38bb7378a33a0363cf822e7965
ARG COPILOT_VERSION=1.0.129
RUN apt-get update && apt-get install -y --no-install-recommends \
      git ca-certificates curl poppler-utils ripgrep openssh-client unzip \
      dbus gnome-keyring libsecret-tools python3 \
    && arch="$(dpkg --print-architecture)" \
    && case "$arch" in amd64) sum="$GH_SHA256_AMD64" ;; arm64) sum="$GH_SHA256_ARM64" ;; *) echo "no gh checksum for $arch" >&2; exit 1 ;; esac \
    && curl -fsSL -o /tmp/gh.tar.gz "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${arch}.tar.gz" \
    && echo "$sum  /tmp/gh.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/gh.tar.gz -C /usr/local --strip-components=1 && rm /tmp/gh.tar.gz \
    # twg (Jira): Atlassian's installer puts it in ~/.local; here that home is /opt/twg, for everyone.
    && curl -fsSL --retry 2 https://teamwork-graph.atlassian.com/cli/install | HOME=/opt/twg bash \
    && chmod -R a+rX /opt/twg && ln -s /opt/twg/.local/bin/twg /usr/local/bin/twg \
    && npm install -g --no-fund --no-audit "@github/copilot@${COPILOT_VERSION}" \
    && rm -rf /var/lib/apt/lists/* /root/.npm \
    # No ssh keys in here: git talks to GitHub over https with gh's login.
    && git config --system url.https://github.com/.insteadOf git@github.com: \
    && git config --system --add url.https://github.com/.insteadOf ssh://git@github.com/ \
    && git config --system credential.https://github.com.helper '!gh auth git-credential'

WORKDIR /opt/clearsky
COPY package.json package-lock.json ./
# srt isn't needed in here: the container is the sandbox.
RUN npm ci --omit=dev --omit=optional --no-fund --no-audit
COPY . .
RUN ln -s /opt/clearsky/scripts/container-login.sh /usr/local/bin/clearsky-login \
    # No browser in here: a login that opens one leaves its link for `clearsky docker login`,
    # which opens it in your browser (and prints it, for when that doesn't work).
    && printf '#!/bin/sh\n(umask 077; printf "%%s\\n" "$1" > "$HOME/.config/clearsky/container/open-url")\necho "Open this link in your browser: $1" >&2\n' > /usr/local/bin/xdg-open \
    && chmod 755 /usr/local/bin/xdg-open && ln -s xdg-open /usr/local/bin/x-www-browser && ln -s xdg-open /usr/local/bin/www-browser
ENV BROWSER=/usr/local/bin/xdg-open

ENV CLEARSKY_BIND=0.0.0.0 \
    CLEARSKY_SUPERVISED=1 \
    AGENT_SANDBOX=off \
    CLEARSKY_IN_CONTAINER=1
EXPOSE 7777
# Runs Clearsky with a keyring of its own for the logins (see the script).
ENTRYPOINT ["/opt/clearsky/scripts/container-start.sh"]
CMD ["serve"]
