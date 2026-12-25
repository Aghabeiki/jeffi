# The server + the built web UI. Listens on 7420 (and 7422, the internal Supervisor Ingress port, never published) inside the container (BIND=0.0.0.0 here; publish it on the host's
# loopback or a VPN address only, see docker-compose.yml). There is no config directory: the image is the program and
# /data (one volume) is everything else. No secrets in the environment: the first visit creates the admin account;
# settings and keys live in /data/jeffi.sqlite.
# Locked out: `docker exec -it <container> node packages/server/src/main.ts reset-admin` (README).
#
# What the image ships of others, and under which license: THIRD_PARTY_NOTICES.md (`npm run notices`), also in the image.
#
# The Bitwarden CLI (`bw`, pinned below; the open-source build) is in the image for the optional vault: turn it on, pick the server, log in
# with a personal API key and unlock it in Settings → Vault. The server runs the `bw` on PATH and keeps bw's app data on the
# data volume (/data/bw, 0700), so the login survives restarts; the vault itself always starts locked.
#
# `uv` (pinned below) installs Python MCP servers from PyPI or git in Settings → MCP servers (it fetches its own Python
# into /data/mcp/python on first use). `npm` and `git` are there for npm and git sources. pi-web-access (pinned below) is
# the program behind Settings → Web search: installed here at build time, so it starts without the network and updates
# with Jeffi releases.
#
# Not in the image:
# - Runtimes for other stdio MCP servers (docker, ...): derive an image that adds them, or use HTTP MCP servers.
# web-push is pure JavaScript; the only native tools the server needs are ssh, ssh-keygen, ssh-keyscan and ssh-agent/ssh-add.

# The uv release copied into the runtime image (multi-arch: the registry serves the matching platform).
ARG UV_VERSION=0.13.16
FROM ghcr.io/astral-sh/uv:${UV_VERSION} AS uv

# ---- the Bitwarden CLI: the official open-source (GPL-3.0) build. Never the npm package `@bitwarden/cli`, which also
# holds modules under the Bitwarden License, which may not be passed on. To bump: the version and both sha256 (the
# digests GitHub shows on the release's assets), then `npm run notices`.
FROM node:24-slim AS bw
ARG TARGETARCH
ARG BW_CLI_VERSION=2026.11.1
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl unzip \
 && case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
      amd64) NAME=bw-oss-linux SUM=242d77fa741230cbc2f4972eecfc709c73e431cb46adfbd6dade1f367e5a5262 ;; \
      arm64) NAME=bw-oss-linux-arm64 SUM=02682ca2198ebe10072e33e27964bf33a964c53910657a568ebcf419c3800f3f ;; \
      *) echo "unsupported architecture" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /tmp/bw.zip "https://github.com/bitwarden/clients/releases/download/cli-v${BW_CLI_VERSION}/${NAME}-${BW_CLI_VERSION}.zip" \
 && echo "$SUM  /tmp/bw.zip" | sha256sum -c - \
 && unzip /tmp/bw.zip bw -d /out \
 && chmod 0755 /out/bw

# ---- build: install everything, build the web UI
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages ./packages
COPY THIRD_PARTY_NOTICES.md ./
RUN npm ci --no-audit --no-fund
RUN npm run build -w @jeffi/web

# ---- runtime: production dependencies only; Node 24 runs the TypeScript sources directly (type stripping)
FROM node:24-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssh-client ca-certificates git \
 && rm -rf /var/lib/apt/lists/*

# Bitwarden CLI for the vault (Settings → Vault), from the `bw` stage above.
COPY --from=bw /out/bw /usr/local/bin/bw
RUN bw --version

COPY --from=uv /uv /usr/local/bin/uv

# The web access MCP server (Settings → Web search). Pinned; bump deliberately. No install scripts, no dev or peer
# dependencies (it ships a bundled MCP build that needs neither); its config is written by the server at start.
ARG PI_WEB_ACCESS_VERSION=0.48.0
RUN npm install --prefix /opt/pi-web-access --omit=dev --omit=peer --legacy-peer-deps --ignore-scripts --no-audit --no-fund "pi-web-access@${PI_WEB_ACCESS_VERSION}" \
 && npm cache clean --force \
 && test -x /opt/pi-web-access/node_modules/.bin/pi-web-access-mcp

WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json tsconfig.base.json LICENSE NOTICE THIRD_PARTY_NOTICES.md ./
COPY packages/shared ./packages/shared
COPY packages/server ./packages/server
COPY packages/web/package.json ./packages/web/package.json
COPY packages/e2e/package.json ./packages/e2e/package.json
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/packages/web/dist ./packages/web/dist

ENV AGENT_DATA=/data \
    BIND=0.0.0.0 \
    PORT=7420 \
    CLAUDE_CONFIG_DIR=/data/claude \
    PATH="/data/bin:/data/npm/bin:${PATH}"

# node:24-slim ships a non-root `node` user (uid 1000). The entrypoint starts as root only to fix the ownership of a
# bind-mounted /data (Home Assistant OS mounts /data and /data/options.json as root:root), then execs the server as node.
# /sessions: the browser sessions volume shared with the gatekeeper (browser.backend: gatekeeper); an empty named volume
# takes this directory's owner and mode on first mount.
COPY docker/entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod 0755 /usr/local/bin/docker-entrypoint.sh && mkdir -p /data /sessions && chown -R node:node /data /sessions && chmod 700 /data /sessions
VOLUME ["/data"]
EXPOSE 7420 7422

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||7420)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# node directly (not npm) so SIGTERM from `docker stop` reaches the server and it shuts down cleanly.
# --experimental-transform-types: package extensions (pi-claude-code) use TypeScript parameter properties.
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "--experimental-transform-types", "--no-warnings=ExperimentalWarning", "packages/server/src/main.ts"]
