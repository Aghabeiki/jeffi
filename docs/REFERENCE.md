# Jeffi reference (server and web app)

The long description of every part. New here? Start with the [README](../README.md); to work on the code, see
[DEVELOPING.md](DEVELOPING.md).

A home-first AI agent for **Home Assistant** and, optionally, your **homelab**. It runs as a Home Assistant OS
add-on (see [jeffi/DOCS.md](../jeffi/DOCS.md)) or as a Docker image, and is used from one web chat on
desktop or phone.

- **Home Assistant OS add-on:** `homeassistant_api: true`, zero-click Supervisor Ingress sign-in (internal port
  `7422`), **Sign in with Home Assistant** (IndieAuth/OAuth2 + PKCE) on the direct LAN/PWA address `:7420`, and a
  break-glass local admin.
- **Household roles:** Admin, Member and Restricted (room and domain sandboxing), with Private chats and shared
  Household chats.
- **Six native Home Assistant tools** (`ha_entities`, `ha_history`, `ha_trace`, `ha_control`, `ha_camera_snapshot`,
  `ha_config`; implemented in [packages/server/src/ha/tools.ts](../packages/server/src/ha/tools.ts)) with pre-change
  snapshots and a one-tap **Undo** ([packages/server/src/ha/undo.ts](../packages/server/src/ha/undo.ts)).
- **Voice for room speakers:** in the Home Assistant app, Jeffi is a conversation agent over Home Assistant's own
  Wyoming integration ([Voice](#voice-optional)).
- **Applets:** small approved programs that run on their own, shown as devices in Home Assistant over its MQTT
  integration if you turn that on.
- **Optional homelab superpowers:** SSH Guard, MCP servers, Bitwarden Vault, observability, and the remote browser
  behind the Gatekeeper (`gatekeeper/`).

The rest of this page describes the agent underneath: durable conversations, the guard and the homelab tools.

One always-on program, the server, keeps durable conversations (pi-durable on
SQLite), runs its file and shell tools on your servers over SSH, and passes every tool call through a guard
(classify → Settings → Policy → allow / ask / deny, with a redacted JSONL audit log). You talk to it through one
terminal-style web chat, the web app, on desktop or phone. Calls that need your approval park durably: they survive a
daemon restart and wait for your answer.

On top of the chat it can run read-only checks on your hosts, delegate to sub-agents, research
on the web, use MCP servers you add, keep per-host notes and runbooks, use secrets from a Bitwarden vault without
seeing them, and push notifications to your phone.

**How it is set up, in four lines.** Every setting is edited in the web UI and stored in one database,
`<data>/jeffi.sqlite`: there is no YAML, no config directory and almost no environment. The first person who opens
the server creates the admin account; there is no token. Deploy = the image + one data volume (+ the gatekeeper for the
browser). Back up with Settings → Account → All your data, or copy the data volume.

See [packages/shared/src/protocol.ts](../packages/shared/src/protocol.ts) for the wire contract between daemon and UI.

```
packages/shared   wire contract (protocol.ts)
packages/server   the server: settings store, auth, harness, hosts (SSH), tools, guard, approvals, vault, notify,
                  sub-agents/research/MCP/memory, model settings, HTTP/WebSocket API
packages/web      the web UI (Vite + React); has an in-browser mock agent for UI work
packages/e2e      Playwright end-to-end tests against the real stack
gatekeeper/       the browser gatekeeper: a small static Rust binary, the only holder of the Docker socket
deploy/           the Docker Swarm stack (production shape)
docker/browser/   the Chromium image the browser tool runs
rig/              two throwaway Docker sshd hosts for tests (rig-lab, rig-prod)
```

Requires Node 24, npm, OpenSSH client tools (`ssh`, `ssh-keygen`, `ssh-keyscan`, `ssh-agent`, `ssh-add`), and
Docker for the rig and the image.

## Run it

```sh
npm install
npm run build -w @jeffi/web               # the server serves packages/web/dist
npm start -w @jeffi/server
```

Open http://127.0.0.1:7420. On the first visit the server asks you to **create the admin account** (username and a
password of at least 8 characters, typed twice), then to log in with it. Whoever opens it first becomes the admin, so
do that right after the first start (no time limit). Later, people of the household get their own accounts: each
person who signs in with Home Assistant becomes a `member`, and only an admin changes anyone's role (Settings →
Household). Data lives in `$AGENT_DATA` (default
`./data`); there is no config directory. Everything the server writes is created owner-only (umask 077).

### Login and sessions

- Accounts live in `<data>/jeffi.sqlite`: the local **admin** (scrypt password hash; it always works, also when Home
  Assistant is away) and one account per household person (role `admin`, `member` or `restricted`, with their own
  rooms, domains and private chats). Logging in sets an `HttpOnly;
  SameSite=Strict; Path=/` session cookie (plus `Secure` over https) that lasts 30 days and is renewed while you
  use the server; the database keeps only a hash of the session id, so sessions survive restarts. Wrong passwords are
  rate-limited per client address (10 per 15 minutes).
- **Settings → Account** (sidebar): your username, change password (needs the current one; your other sessions are
  signed out), sign out other sessions, sign out.
- The WebSocket (`/ws`), the API and the browser tool's screenshots and downloads need the session; `/ws` also needs
  an `Origin` equal to the server's own address. Open without login: `/api/health`, the static UI files. When a session ends (expired, signed out elsewhere, password changed, admin
  reset), the open pages show the login screen.
- **https behind a reverse proxy:** the server treats a request as https (`Secure` cookie, `https://` origin) when the
  proxy sends `X-Forwarded-Proto: https` **and** the proxy connects from a loopback or private address (127.0.0.0/8,
  ::1, 10/8, 172.16/12, 192.168/16, fc00::/7); the header is ignored from anywhere else. The proxy must pass the
  `Host` header through unchanged (Caddy and nginx `proxy_set_header Host $host` do). Behind a proxy every client has
  the proxy's address, so the login rate limit is shared by all of them.

### Behind a reverse proxy / tunnel

The server refuses a login or WebSocket whose browser `Origin` is not its own address (so other websites cannot use your
session). Behind a proxy or tunnel that rewrites `Host` to `127.0.0.1:7420` (for example a Cloudflare tunnel), the server
sees itself as `http://127.0.0.1:7420` while your browser is on `https://jeffi.example.com`, and says
`cross-origin request refused`. Tell Jeffi your public address:

- **First time (you cannot log in yet):** start Jeffi with `JEFFI_ORIGINS=https://jeffi.example.com` (comma-separated
  for several). Each entry is an exact origin: `https://host[:port]`; `http://` only for loopback/private IPs,
  `.local` and single-label hosts; no path, wildcard or user name. Invalid entries are ignored with a log line.
- **Afterwards:** Settings → Account → "Addresses you open Jeffi from" (max 10; applies at once, no restart). The page
  offers "Add this address" for the address you are on. Addresses from `JEFFI_ORIGINS` show there as read-only.
- A refused origin is logged once: `[auth] refused origin https://… (Jeffi sees itself as http://127.0.0.1:7420). If
  this is your own address, add it …`.
- If your proxy sends `X-Forwarded-Host` / `X-Forwarded-Proto`, and connects from a loopback or private address,
  the server uses them as its own address without any setting. From other addresses those headers are ignored.
- When the page's address is an allowed `https://` one, the session cookie is `Secure` (it stays `SameSite=Strict`,
  which works through a proxy because the browser sees one site).
- Proxies that re-open the WebSocket themselves without your cookie (e.g. a preview gateway that only forwards Origin
  and subprotocols) work too: before each connect the page asks `POST /api/auth/ws-ticket` (over HTTP, with the cookie)
  for a one-time ticket (30 s, single use, tied to your session) and offers it as the subprotocol `jeffi.ticket.<…>`
  after `jeffi.v1`; the server always answers `jeffi.v1`, never the ticket. The Origin check still applies to the upgrade.

### Locked out: `reset-admin`

On the machine the server runs on (the same data directory):

```sh
node packages/server/src/main.ts reset-admin            # new password for the admin, typed twice (hidden)
node packages/server/src/main.ts reset-admin --clear    # delete the account and every session: next visit = Create admin
docker compose exec jeffi node packages/server/src/main.ts reset-admin    # in the container (-it with docker exec)
```

The password is read from the terminal only (never from arguments or the environment); without a terminal it
refuses. Setting a password signs out every session; open pages show the login screen within ~15 s.

No file is needed: the server boots with an empty data directory. Every setting is in the web UI (Settings → Account, General,
Models, Web search, Browser, Notifications, Policy, Hosts, Vault, MCP servers, Sub-agents, Runbooks,
System prompt) and stored in `<data>/jeffi.sqlite`.
The boot log says what is on and off:

```
[jeffi] data /data
[jeffi] 2 host(s): web-1(prod), lab-1(lab)
[jeffi] model anthropic/claude-sonnet-5-5: NOT READY (no Anthropic key …)
[jeffi] web_search off (no search provider configured)
[jeffi] notifications: web push (0 devices)
[jeffi] vault: not set up (enable it in Settings → Vault)
[jeffi] listening on http://127.0.0.1:7420
```

Without a model key the server still runs (hosts, settings); messages fail with
`no_model` until you add one.

### With Docker (the production shape)

In production the server runs as a container and is **never given the Docker socket** (that is root on the node, and
the server is a model-driven process holding SSH access to your servers). The browser tool still works: a second container,
the **gatekeeper** (`gatekeeper/`, a ~0.5 MB static Rust binary in a `FROM scratch` image), is the only thing that
mounts the socket, and it does exactly three things for the server: start, stop and list browser containers whose whole
shape (image, user, the browser network, no capabilities, limits, mounts, lifetime) is fixed in its own configuration.

```sh
docker/browser/build.sh                 # the Chromium image (jeffi-browser:1)
docker compose build                    # the server (jeffi:dev) and the gatekeeper (jeffi-gatekeeper:1)
docker compose up -d                    # one data volume, `agent-data`; open http://127.0.0.1:7420 and create the admin
```

Turn the browser on in Settings → Browser (see below); with the gatekeeper's socket mounted it uses the gatekeeper. `deploy/swarm-stack.yml` is the same shape for Docker
Swarm (GitOps). Sync it from the branch `stable`, which moves to a release once its images are published. What must be
true on the node:

- The server, the gatekeeper and the browser containers run on **one node**: the gatekeeper creates plain containers on
  its own Docker, and the three share two node-local volumes (`gatekeeper-control`: only the control socket;
  `jeffi-browser-sessions`: each session's sockets and files). The stack pins both services to one hostname.
- The **browser image is on that node** (the gatekeeper never pulls); the stack's `browser-image` job pulls it on each
  deploy. On hosts using Docker's containerd image store, Swarm stores the job's image only as `tag@sha256:<digest>`
  (no plain tag); the gatekeeper automatically resolves `GK_IMAGE` to the node's pinned `RepoDigest` (or you can pin
  `GK_IMAGE: ...@sha256:<digest>` explicitly). On an **arm64** node every image must be built for `linux/arm64`.
- Docker Engine 26 or later (the gatekeeper speaks Engine API 1.45, the first with volume subpaths).
- The server's uid/gid match the gatekeeper's `GK_ALLOW_UID` / `GK_USER` / `user: "0:<gid>"` (1000 for the `node` user),
  Docker runs without userns-remap (with userns-remap, set `GK_ALLOW_UID` to the remapped host uid), and on a host where Docker's SELinux support is enabled the
  gatekeeper's socket mount needs `label=disable`.

Deploy is the image plus the data volume (plus the gatekeeper): no config volume, no `.env` or `env_file`, no
Swarm secret; the compose file sets nothing but the volumes and the port. Updating is pulling the new image: the settings database migrates itself.
The image runs `node packages/server/src/main.ts` as the non-root `node` user, listens on 7420 inside the
container (published on `127.0.0.1:7420` by the compose file), and has a `HEALTHCHECK` on `/api/health`. It
contains the OpenSSH client tools, a pinned Bitwarden CLI (`bw`, the open-source build, `BW_CLI_VERSION` build arg) for the vault (with
its app data on `/data/bw` so a login survives restarts), `uv` for Python MCP packages (`UV_PYTHON_INSTALL_DIR=/data/mcp/python`),
and the pinned `pi-web-access` MCP server under `/opt/pi-web-access` so web tools start offline without downloading from npm at boot:

- **stdio MCP servers** can be installed directly in **Settings → MCP servers** from `npm:`, `pypi:` (`uv`, wheels-only
  by default) or `git:` into `/data/mcp/installed/<name>`, or run from a binary in a derived image; HTTP MCP servers need
  no local runtime. `web-push` is plain JavaScript. Every stdio MCP child starts with `inheritEnv: false` and an explicit
  allowlist of harmless locale/CA/proxy/config-dir variables plus its own configured env secrets — never `SUPERVISOR_TOKEN`,
  `JEFFI_*` or `AGENT_DATA`.

### Installation modes

1. **Docker Compose / Swarm**: `docker-compose.yml` (one host: the server, the gatekeeper and the browsers) or
   `deploy/swarm-stack.yml` (the same shape for Docker Swarm), as above.
2. **Home Assistant OS add-on**: `repository.yaml` and `jeffi/config.yaml` run the server image as an add-on on
   host port 7424 (container port 7420), with no Docker API and no privileges; extra allowed origins go in the add-on's Configuration tab
   (`origins`, read from `/data/options.json`). Install it from this Git repository in the Add-on Store, or as a local
   add-on with `scripts/install-ha-local.sh <user@ha-host>`. Setup: `jeffi/DOCS.md`; building it yourself:
   `docs/DEVELOPING.md`.
3. **Remote browser gatekeeper**: when the server's host cannot run the browsers (the Home Assistant add-on, or a host
   without Docker), `deploy/remote-browser/swarm-stack.yml` (Docker Swarm / GitOps) or
   `deploy/remote-browser/docker-compose.yml` (standalone Compose) runs the gatekeeper on another Docker host next to
   `gatekeeper-ssh` (`docker/gatekeeper-ssh/build.sh`, image `jeffi-gatekeeper-ssh:1`): OpenSSH with one key,
   Jeffi's, whose forced command allows only the gatekeeper's requests and the session directories. It has no Docker socket. See "The remote gatekeeper" below.

### First real run: checklist

0. **The admin account.** Open Jeffi and create it (see "Run it"); then log in.
1. **A model.** Open Settings → Models (`/model`) and save a provider key there (kept in `<data>/jeffi.sqlite`,
   mode 0600, never shown again; provider keys are not read from the environment). For a local or self-hosted model add a custom endpoint there (OpenAI-compatible
   or Anthropic-style URL, optional key, test button) and pick it. Choose the **default model** and its thinking effort.
   The menus offer the levels a model has. For a custom endpoint Jeffi reads them when you connect it: from the
   `reasoning.supported_efforts` of an OpenRouter-style model list, or from llama.cpp's `/props` (asked at the server
   root; an unloaded model is not loaded for it and keeps what it said before). Connect again after the server's models
   change. Where the server says nothing, type them in the endpoint's limits form under *thinking levels* (`none, low,
   high`; `none` means thinking can be switched off).
   Every chat uses it unless it has its own: click the model name in the status bar (in a household chat only an
   admin can). Sub-agents use the model of the chat that started them, unless their role names one. [Applets](#applets)
   use the default too, unless an admin gives one its own. A change applies to the next request of a
   conversation that follows that choice, and to every new conversation, without a restart.
2. **Hosts.** Nothing to set up first: ask in chat with an address (`run uptime on ops@10.0.0.5`) and approve its
   first-contact card (host key fingerprint, credential, command; see "Any machine, by address" below). Put Jeffi's
   SSH key (Settings → Hosts shows it) in that user's `~/.ssh/authorized_keys`, or keep a key or password for it in the
   vault. Optionally name machines: Sidebar → **Hosts** → *+ Add host*: name, address, port, user, tier (`prod` by default,
   `staging`, `lab`) and identity: *Jeffi's own SSH key* (created on first start; the screen shows its public key
   to put in that user's `~/.ssh/authorized_keys`, ideally an unprivileged *observer* user that can read logs and
   status but not change much) or a vault SSH-key item (picked from the vault while it is unlocked).
3. **Confirm the host key** (named hosts). *Scan host key* shows the fingerprint(s) the address presents on the same screen:
   compare with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the machine, then *Fingerprint matches*. The
   host is live at once. Hosts and their accepted keys are stored in `<data>/jeffi.sqlite` (and mirrored to
   `<data>/ssh/known_hosts` for ssh), never in `~/.ssh`. Tap a host to edit it (a new address or port is scanned and
   confirmed again) or remove it (forgets its key).
4. **Policy.** Start with the defaults; Settings → Policy tunes what is allowed, asks or is denied per class and tier,
   per host/tag overrides, exact command patterns, tool classes, protected paths and limits. Every save is checked on
   the server (the hard floors are locked rows: unattended runs never change anything, the
   agent's own database, secrets, MCP config folders, SSH keys and vault data stay protected), audited by key name, and
   applies to the next call without a restart; Reset to defaults is one button. Standing approvals last `grants.minutes`
   (60) or `grants.idleMinutes` (15) of your absence; unverified memory is limited by `memory.entryBytes` / `hostBytes` /
   `perRun` / `perHour` (2048 / 16384 / 5 / 20). Unattended runs may
   contact remote hosts; all other guard rules and approvals still apply.
5. **Vault (optional).** Sidebar → **Vault**: *Turn on*, pick the Bitwarden server, log in with your personal API
   key, unlock with your master password (see "Vault" below). For hosts that need a privileged user pick the vault
   item as the host's identity (Settings → Hosts), with its privileged user and, optionally, reads with the server's own
   key. You unlock it from the UI after every restart.
6. **Push on the phone.** Serve Jeffi over HTTPS (below), open it on the phone, on iOS *Add to Home Screen* first,
   then turn on *Notifications* in the sidebar footer. Settings → Notifications also holds the outbound webhook and the
   dead-man's switch (see "Notifications").
7. **Remote access.** The server binds `127.0.0.1` by default and speaks plain HTTP. To reach it from elsewhere put it
   behind a reverse proxy with TLS (Caddy, nginx: proxy `/` and the `/ws` WebSocket) or reach it over WireGuard /
   Tailscale. `BIND=0.0.0.0` exposes it directly; the
   admin password is the only protection then, over plain HTTP.

### Without model credentials (dev)

Start with `AGENT_DEV_FAUX=1` (`npm run dev:faux`): the scripted model `scripted-1` is then the default main model. A
scripted model answers, driven by the first word of your message (full list in
`packages/server/src/harness/faux-script.ts`): `investigate <host>`, `edit`, `fail`, `touch` (a write; asks on
prod), `twice`, `shadow` (a secret read: asks), `long <host> [n]`, `secret`, `bulk [n]`, `break`, `privileged <host>`,
`vaultlist`, `vaultrun <host>`, `delegate <host>`, `fanout`, `sneak`, `operate <host>`, `research <url>`,
`fetch <url>`, `mcp <tool>`, `find <query>`, `remember`/`recall`, `runbook <name>`, `incident <host>`,
`run <host|user@address[:port]> <command…>`, `discover <name>`; anything
else gets a markdown answer. Without the env flag the scripted model does not exist.

## Using it

- **Chat.** Type a request; tool calls stream in with their output, diffs for file edits, and the guard's class.
  Esc interrupts. While a run is busy, enter queues a follow-up; the steer button injects a correction into the
  running turn.
- **Approvals** appear inline at the parked call: *Yes*, *Yes, and don't ask again for <tool> on <host> (<class>)
  for 60 min*, or *No* with a note for the agent. A standing approval ends early after 15 min without you in that
  conversation, is never offered for destructive calls or vault secrets, covers only the current run for the
  privileged identity, and is listed with its time left and a *Revoke* button in
  `/approvals` (the top bar shows "N standing"). The prompt names the host and tier, the class
  and rule, the sub-agent that asked (if any), and on hosts with two SSH identities whether the call runs with the
  **privileged** (vault) identity or the everyday **observer** one. Unanswered approvals expire (default 30 min).
- **Any machine, by address.** The server can start with no hosts. The agent runs on any machine it can reach by
  passing `host` as `user@address` or `user@address:port` (IPv6 in brackets): the address and user come from you or
  from an inventory MCP server (Settings → MCP servers), never guessed, and the server copies nothing from the inventory.
  The server does the SSH login; the agent never handles SSH, keys or passwords. The first command on a machine the server
  has not seen shows **one card**: the target, the host key fingerprints the server scanned (compare them with
  `ssh-keygen -lf /etc/ssh/ssh_host_*_key.pub` on the console), "same server key as …" when that key is already
  trusted at another address, the credentials the server will try in order, and the command. *Yes* trusts exactly those
  keys, logs in and runs it; the credential that worked is remembered for that `user@address:port`. Credentials, in
  order: the server's own key (`<data>/ssh/id_ed25519`, shown in Settings → Hosts), then a vault SSH key whose name,
  notes or URI names the address (if several match, the card asks you to pick), then a vault login with a password
  for that user (SSH password auth: the password goes to ssh through a one-time askpass socket, never argv, env,
  logs or files). If you keep keys under names that do not mention the address (e.g. `ssh-home-infra` for several
  machines), the agent passes `credential: "<vault item name>"` with the call: only items in the vault's shared
  folders count (an SSH key, or a login whose username is empty or that user), it is tried first, and the card shows
  "credential: <item> (named by the agent)"; nothing runs before your *Yes*. Later calls reuse the login that worked;
  naming a different item for a known machine shows a **Credential change** card. A locked vault is unlocked through
  the usual prompt when it is needed. After that, commands there
  follow the normal policy. Machines not on your list are tier **unclassified**: treated like prod (the strictest
  tier); relax a range in Settings → Policy with an address override (e.g. `10.0.20.0/24`, `*.lab.example.com`;
  never wider than /8 or a whole top-level domain). A changed address is a first contact again; a changed host key
  is refused. Unattended runs never make a first contact: there a machine is known only when its key is trusted
  and a login is remembered, and they only read. Settings → Hosts → **Trusted host keys** lists these machines;
  *Forget* drops the key and its remembered logins. Your own list of named hosts (Settings → Hosts) stays optional:
  names resolve through it, and `user@address` of a host on it is that host (its tier applies). A host whose
  system or CPU the server's remote tools cannot run on is reported as `unsupported platform: <uname -a>`.
- **Machines you approve in chat become hosts.** The server can start with no hosts. Ask for work on a machine it does
  not know: it looks the machine up in an inventory MCP server if you connected one (Settings → MCP servers),
  otherwise it asks you for the address, SSH user, port and vault item, and never guesses. The first command on it
  shows the first-contact card above. *Yes* trusts exactly the keys shown, and the machine is stored in the server's
  database as a host of your list (source `owner-chat`, tier `unclassified` until you pick one), live at once and
  visible to every conversation. Settings → Hosts shows each host's source; edit it there (tier, user, identity,
  notes) or remove it (that forgets its host key). The agent has no tool to add, edit or remove hosts, and unattended
  runs never make a first contact. A host whose system or CPU the server's remote tools cannot run on is reported as
  `unsupported platform: <uname -a>`.

  One exception: a **Linux machine on another processor** (for example a MIPS access point) whose login works is
  connected over plain SSH, and takes **commands only**. `bash` runs each command through the machine's own `/bin/sh`
  (busybox `ash` on OpenWrt); it needs `setsid`, `head`, `cat` and `read -t` there (`dash` has none, so such a machine
  stays unsupported). `read`, `write`, `edit` and `ls`, `vault_sudo` and MCP servers do not work on it. Commands that
  `sh` would read differently from bash (`[[ ]]`, `(( ))`, `$'…'`, `&>`, `{a,b}`, arrays, `pushd` and the like) are
  refused, on a machine already contacted even before the approval card. At most four logins to it are under way at
  once. A command that times out or is stopped is killed there with its children; one that moved itself into a session
  of its own is not.
- **Settings → Account** (sidebar): your username, change password, sign out other sessions, sign out,
  **Connected services** (per-person OAuth sign-in / sign-out for remote OAuth MCP servers; visible to admins and
  household members, never to `restricted` accounts), **Settings only** and **All your data** (below).
- **Settings → MCP servers** (sidebar). Add, edit, test, enable/disable and remove HTTP or stdio servers live, without a
  restart. Stdio servers run either a command on this machine or a package installed directly from `npm:<pkg>[@ver]`,
  `pypi:<pkg>[==ver]` (via `uv`, wheels-only `--no-build` by default with an optional per-server "allow build scripts"
  override; `npm` always runs with `--ignore-scripts`) or `git:<host>/<owner>/<repo>[@ref]` (`https://` git URLs too)
  into `<data>/mcp/installed/<name>`, with live install phases and one-click **Update**. Each stdio server gets its own
  `0700` config directory `<data>/mcp/config/<name>` (`HOME` / `PI_CODING_AGENT_DIR` / `XDG_CONFIG_HOME`, guard
  `readForbidden`), runs with `inheritEnv: false` (never inheriting `SUPERVISOR_TOKEN` or daemon env), and offers one-tap
  env-variable chips scanned from the package's own files. HTTP auth is *None*, *Headers: a token* (`Authorization:
  Bearer <token>`), *Headers: custom*, or *OAuth: each person signs in* (optional pre-registered client ID / secret,
  scopes and metadata URL; supports both Jeffi's `/api/mcp/oauth/callback` route — through Home Assistant Ingress or
  direct `:7424` — and a loopback `http://127.0.0.1/callback` paste fallback). When *Test* detects an OAuth challenge
  (`resource_metadata` or RFC 9728 metadata), it offers a one-click switch to OAuth. Token, header, OAuth client-secret
  and env values are write-only: stored in the mode-`0600` `<data>/jeffi.sqlite` settings database (unreadable to the
  agent's tools, write-only and redacted in every sink — **not** encrypted). Each person's OAuth tokens are stored per
  user in SQLite, redacted via `KnownSecrets`, and never shared across users: personal chats, household chats and
  unattended runs have no signed-in person and never use them, and restricted accounts and room speakers are refused. Set each tool's class in
  Settings → Policy → Tools (suggested from read-only/destructive hints; destructive hints are a hard floor). A connected
  server's instructions go into the system prompt as labelled, redacted guidance (in member chats, only OAuth servers are
  included). The agent has no tool to add MCP servers.

  **Available in household chats** is a switch per server, off by default, that only an admin can change. With it on,
  everyone who can open household chats can use that server there, with its stored credentials, and approves the calls
  they ask for themselves; tool classes, approvals and the policy are the same as everywhere. It covers typed messages in
  household chats only: not private chats of members, restricted accounts or voice. A change applies from the next
  message, existing chats included, and travels with the settings export (a file without it means off). Servers where
  each person signs in do not have it.
- **Settings → System prompt** (sidebar). Shows the exact system prompt the server sends right now, rendered from the
  same sections as the model request (inventory, notes index, runbooks, MCP guidance, vault rules, …), split into
  collapsible sections with a copy button, for the main agent, unattended runs and each sub-agent role (your own
  roles from Settings → Sub-agents included); redacted like every other sink. The built-in prompt is read-only (it carries the safety and
  tool-use rules). **Your instructions** (markdown, at most 8000 characters) are yours to edit: kept in
  `<data>/jeffi.sqlite` (with the sub-agent switches), which the agent's tools can neither read nor write, and
  added as a labelled owner section after the built-in rules, stating that they cannot loosen the guard or the policy
  (approvals and refusals still apply in code). Sections are rendered before every model request, so a save applies
  from the next request of every conversation, without a restart. Sub-agents get them too, per role, except `browser`
  by default (it works on untrusted pages and only needs its page task). Saves are audited (length and hash).
- **Rename and archive.** Each chat or run in the sidebar has a ⋯ menu: *Rename*, *Archive* / *Restore*. Archived
  conversations (with their sub-agents) move to the *Archived* section; archiving deletes nothing. Archiving is refused while the conversation (or a sub-agent under it) runs, waits for an approval or has
  a live browser, and for Main. The state lives in `<data>/jeffi.sqlite`,
  survives restarts and reaches every open client.
- **Long outputs and copying.** A tool's output shows its first few rows (a running one its last), counted as they wrap on
  your screen; a click opens all of it. Code and tables in an answer have a *Copy* button. A table is copied as a real
  table and as Markdown, and the program you paste into picks.
- **Fork and rewind.** *Fork* in the same menu makes a full, independent copy of a chat: changing or deleting either one
  never touches the other. *Rewind* on one of your own messages makes a copy up to just before it and puts that message
  into the new chat's input, not sent; the original stays as it is. Neither undoes what the agent already did. A copy
  keeps the chat's own model, but not its standing approvals. A chat that is running, compacting, waiting for an approval
  or has queued messages has to finish first; voice and sub-agent chats can't be copied.
- **Continue in private.** In the same menu of a household chat: makes a copy that is your own private chat. The household
  chat stays as it is for everyone else, and what they already read stays read. Only you and the admins can open the copy.
  It has the tools of your private chats: an admin's agent can use servers and draft applets there, a member's loses the
  MCP servers shared with household chats. Messages other people wrote keep their name, and the agent is told that they
  are background, not requests from you; approvals work as everywhere. A private chat with messages can't be shared.
- **Attachments.** The paperclip, paste, or a drop on a desktop adds up to 5 files to a message: photos and screenshots
  (PNG, JPEG, WebP, a GIF's first frame) and text files (up to 256 KB each, 512 KB together). PDF, office files and
  archives are refused. A sent picture opens as large as the window allows, with Save and Close. The browser shrinks a photo to 1568 pixels on its longest side, which leaves its EXIF data
  (location included) behind; the server removes such data again and judges every file by its bytes. A sent file is part
  of its message in `agent.sqlite`, so deleting the chat, forks, rewinds and the data export treat it like the text. It
  is sent to the model provider you chose with the rest of the conversation; a text file is marked as data, not
  instructions. A model that cannot see pictures refuses a new one, and is only told that earlier ones were left out.
  Compaction summarizes text only, so afterwards the model no longer knows of a picture in the summarized part; you
  still see it. Files not sent yet are kept in memory for at most an hour, ten per person: the oldest makes room.
- **Small models.** A chat needs a context window of at least 32,000 tokens. On a smaller one Jeffi says so and does
  not summarize during a run, so a chat that grows too long fails. Applets can use smaller models.
- **Idle compaction.** A chat other than Main and Home that is at least 40% full is compacted once its last run
  ended 65 minutes ago. Full is measured against the room the chat can use: the model's window without the part kept
  free for the answer and without the prompt and tools. Settings → General changes both numbers or turns it off. Only
  chats used since the last start count, and each gets one attempt per use.
- **A run without an answer.** The chat says why in one line. A stop (**Stop**, a reset, the step limit) is not marked
  as an error; a fault is, with the technical text below it. Where there is something to resume, **Continue** or
  **Retry** does it, for the person who started the run. If a summary of the older part fails while the chat goes on,
  one quiet line says so until a summary succeeds.
- **Delete chats.** *Delete…* in the same menu (and *Delete all archived chats* in the Archived list) removes a chat
  for good after a confirm: its sub-agent chats, transcript, tasks, documents and revisions in `agent.sqlite` (one
  transaction on pi-durable's own connection, only that conversation's rows), the browser files under
  `<data>/browser/<id>`, saved MCP results that only its transcript names, its review-queue entries, and its
  rename/archive row. Incidents and notes stay (their chat link then points at nothing and is ignored); of the
  deletion the audit log records who, when, title and id, never content. What it recorded while the chat ran stays,
  among it the calls the guard judged (commands and arguments, redacted). Refused with "Stop the run first" while it
  or a sub-agent runs, waits for an approval or has a live browser, and for Main; a bulk delete skips and names such
  chats. `agent.sqlite` runs with `secure_delete` all the time, so the deleted rows are overwritten, and so is what
  earlier updates of them had freed. SQLite can still keep old copies in pages that are in use, so after a delete (once
  for *Delete all archived chats*) the file is rewritten with `VACUUM` and the WAL is checkpointed and truncated.
  Nothing of the chat's messages, tool calls or output is left in `agent.sqlite`, `-wal` or `-shm`. While `VACUUM`
  runs, Jeffi does nothing else: a running chat waits. This took about 0.2 s for a 30 MB file and 1.3 s for 300 MB on a
  desktop SSD, and takes longer on slower disks. It needs free disk space of about twice the file. If it fails, or
  another process is reading the database so the WAL cannot be emptied, the chat is still deleted, the audit log and the
  server log say so, and it is tried again at the next delete (the WAL also at the next stop or start). Kept on purpose: incidents and notes (they may quote the chat), and in the audit log the title and the calls
  the guard judged (commands and arguments, redacted). Not reached: forks and copies of the chat (they are chats of
  their own), backups and exports made before, and what the disk itself still holds of overwritten blocks. Saved MCP
  results are not tied to a chat otherwise and are pruned by age.
- **Slash commands:** `/new [title]`, `/compact`, `/reset`, `/fold` (on your own primary chat: seals finished work
  into an episode and clears the context), `/hosts`, `/approvals`, `/vault [lock]`, `/model`, `/help`, `/tour`.
  Members get `/new`, `/approvals`, `/help` and `/fold`.
- **First visit: tour and Get started.** The first time a browser opens Jeffi, a short guided tour spotlights the chat,
  hosts, approval cards, vault, MCP servers, models, system prompt, settings, policy, the account (the first
  visit creates the admin; export and import live there) and the chat menu (skippable; Esc closes;
  replay with `/tour` or sidebar → *Get started*). The empty Main chat shows a *Get started* checklist driven by live
  state (model ready, an MCP server connected, vault set up, at least one host, notifications on), each with a button to
  the right screen; it hides when everything is done and stays available under *Get started*. The words live in
  `packages/web/src/tour/content.ts`; "seen" is per browser (`localStorage` `jeffi.tour`).
- **Sidebar:** the primary chat (Main, or Home for a member), your conversations (sub-agents nest under their
  parent; archived ones fold away) and your hosts (trust). Below them: Get started, the vault state (once the vault is set
  up) and Settings, where MCP servers, Models and the notification switch live. The footer shows the model, context use and
  cost.

### Safety model in one paragraph

Every tool call goes through the guard. Chat conversations are *interactive*: reads run, writes ask on
prod/staging, destructive/dynamic/unknown ask (so do secret reads and the calls that disable the audit trail). A command
counts as a read only when its shell form, its program and its options are all known; anything else asks or is refused,
and the reason says what is unusual. Unattended runs (runs nobody watches) get
nothing but reads, and an `ask` becomes `deny` with a hint to propose the fix instead. A sub-agent inherits its
parent's origin, and read-only roles always run as unattended. Tool results, web pages, search and MCP results
reach the model as untrusted data. Secrets the daemon knows (model keys, vault values) are masked in
every sink; the guard redacts secret-looking text in output, transcript, UI, audit log and notifications. A credential
name counts in the singular and the plural (`password`, `passwords`); `keys` alone does not, nor does `credential`
alone, under which a host call names a vault item. A list under such a name is
hidden with its entries. Under `credentials` only a text or a list of texts is hidden; in an object, its own names decide. A number under a name with `tokens` is shown only when the other words are
ones of a count (`dailyAiTokens`); `read` and `write` count only beside `cache` or `cached`. In the audit log and stored arguments, what an edit writes at a path ending in
`/value` is hidden unless it is a number, a boolean or null. The calls of an
approved [applet](#applets) are the exception: they do not go through the guard.

### Approval cards for the home

The card of an `ha_control` or `ha_config` call starts with what will happen, for example `Unlock Front door (Hallway)`
or `Delete the scene “Movie”`; the call itself is shown with it. The server makes that line from the arguments the
guard judged and Home Assistant's own names and areas, never from the model's text, when it first asks. There is no
line when any part of the call is not understood (an unknown service or entity, a generic group, more than eight
targets); then read the call. Settings the line does not spell out are announced (`with more settings: effect`,
`new contents below`). A lock, alarm or door inside a named scene or group is named too (`Activate the scene “Movie”,
which includes Front door`); if the members cannot all be followed, there is no line. Changing or deleting an
automation, script or scene gets one only when Home Assistant's own integration owns it. Calls that can reach a lock,
alarm or door, and deletions, say `Always asks` or `Deletes`. A batch with such a card shows every call. The `data.code`
of a lock or alarm call reads `[REDACTED]` on the card, in the stored approval and in the audit log; the call that runs
keeps it, and so does the chat's own transcript. Notifications still carry the call as before.

A change of an existing automation, script, scene or dashboard also lists what changes: each place (a JSON Pointer with
the tab title, card type or alias) with the text before and after. The server makes the list from what Home Assistant
holds when it first asks; the whole call is folded under it. A list that goes on below says how many lines there are.
For an edit of several places, the states between two edits are
judged from each place and the names above it; if a text in the item or the edits could make more hidden than that (the
start of a private key, a `password=` with nothing after it), those values read `[REDACTED]`. Removals come first. A change of more than 50 places does not fit on a card and is refused, to be made in smaller edits;
replacing one part that was read whole counts as one change. A long text that is shortened is marked. Short texts get
their room first; if a text would get none, the change is refused too. Characters that show nothing or
reorder text (direction marks, zero-width characters) appear as `⟨U+202E⟩`; those that emoji are made of stay, and so do the joiners Persian and Indic words are spelled with. A change
that cannot run (the item changed since it was read, no `seen`, a YAML item, nothing would change, or the item cannot be
read from Home Assistant) is refused without asking. An account that
may not make the change gets no list and no such reason; the tool refuses it when the call runs.

### Notifications to phones

Jeffi can send a notification to a phone with the Home Assistant app, for a test or a note you ask for:
`ha_control` with `notify.mobile_app_<device>`, a `message` of up to 1,000 characters and a `title` of up to 100.
It is asked about every time, whatever the policy allows, with no standing approval, because a sent message cannot be
called back; a policy that denies destructive calls denies it. Only an active admin's own typed chat may: not
unattended runs, sub-agents, household chats, voice, members or limited accounts. The card shows the phone, the title
and the whole message, and reads "Always asks". The app reads more than text in a notification, so no other data and no entity or area is
possible, and a message of one word with `_` in it, or `TTS`, is refused: the phone could take it as a command. So is
a text that reads as a secret, and every other `notify` service except `notify.send_message` on a notify entity. Jeffi
knows only that Home Assistant accepted the message, not that it arrived.

### Changing Home Assistant configuration

A change never overwrites what the model was not shown.

What is hidden is decided from the whole item, so a part, an outline, a card and a diff never show what the whole hides:
everything under a credential name (lists and objects too), the `value` beside such a `name`, and what the redaction
takes out of the text, numbers in a hidden list included. `revision` and `seen` are keyed with a secret of this
install, so they tell nothing about a hidden value.

- `ha_config get` takes an optional `path` (JSON Pointer) and returns that part with the item's `revision`. It adds a
  `seen` only when the part is shown whole and unchanged: nothing cut, nothing hidden. A part too long to show comes as
  an outline of its children.
- `ha_config edit` adds, replaces or removes places of the live item and keeps everything else. It needs the `revision`,
  and the `seen` of what it replaces or removes if that is an object, a list, or a text of several lines or more than
  200 characters. Such a text cannot be replaced or removed when it is too long to show or part of it is hidden. A shorter
  text or a number that is hidden, fully or partly (a password), is written over only with `replace_hidden: true` on the
  edit; what was hidden in it is lost. An edit with a `remove` is asked about every time.
- Replacing a whole existing item needs its `revision` and `seen`.
- A change returns the new `revision` only if the item then reads back as what was written. If it does not, the answer
  says to read it again.
- A redaction marker (`[REDACTED]` or `***`) is never written, unless that exact text is already at that place. This
  includes a Markdown `***` rule.
- An item Home Assistant knows but does not store for the editor (YAML, packages, another integration's scene) and a
  YAML dashboard cannot be changed here.
- Changes and Undo of one item run one at a time, and each is checked again after the approval. A change made in Home
  Assistant in the same instant is very unlikely to slip in between.
- If a save gets no answer, the item is read again: the change stands, or nothing changed, or Jeffi says the result is
  unknown.
- `dashboard_list` and `dashboard_create` list dashboards and make an empty one. Undo removes a created dashboard only
  while it is still empty.

Household members keep the actions they had. `edit` and the dashboard actions are for admins.

## Features

### Voice (optional)

**Settings → Voice**, off by default. It needs the Home Assistant app and Home Assistant 2026.6 or newer. Once on, Jeffi
tells the Supervisor where it listens and Home Assistant shows *Wyoming Protocol: Jeffi* under Devices & services.
Add it, create an assistant under Voice assistants that uses Jeffi, and choose that assistant on each speaker.

- Only room speakers (`assist_satellite` entities with an area) are answered; phones and browsers are refused.
- A speaker acts only in its own room, on what is exposed to Assist: never locks, alarms or garage doors, never
  automations, never tools outside Home Assistant.
- A speaker switches the lights, switches, fans, climate devices, humidifiers, media players, vacuums and covers of its
  room without asking. A cover needs a device class in Home Assistant. This applies where the policy would ask about a
  change. It does not apply to a change the policy denies, or while the saved rules cannot be read. It covers only
  what switches or sets the device itself: playing something by its address, grouping players, cleaning chosen rooms
  and raw vacuum commands still ask.
- A speaker cannot approve. Everything else the policy asks about, such as a scene, a button or a cover without a class,
  waits for an admin in Jeffi, and the speaker says so.
- A sentence goes on in the same chat while Home Assistant's conversation does. The page shows the last sentence heard.
- The server listens on port `7423` of the app's own network, answers only Home Assistant's address, and the port is not
  published. With voice off it still says what it is, so Home Assistant keeps its entry.

### Vault (optional)

The server can use a Bitwarden vault through `bw serve`, which it starts on a mode-0600 Unix socket in a private
directory (`$XDG_RUNTIME_DIR/jeffi-<uid>/`, else `/dev/shm` or the temp dir). It is off until you turn it on.

- **Settings → Vault** (sidebar, or `/vault` while it is off) sets it up; everything applies to
  the next message, no restart (the vault tools and the prompt's vault rules appear or go away):
  - **Status:** on/off, whether `bw` is installed (and its version), the account, locked/unlocked and when it
    auto-locks.
  - **Server:** bitwarden.com (US), bitwarden.eu, or a self-hosted URL (Vaultwarden); applied with
    `bw config server` while logged out (bw refuses to switch servers while logged in, so log out first).
  - **Log in** with a Bitwarden **personal API key** (web vault → Account settings → Security → Keys → View API key):
    `client_id` and `client_secret` go only into the environment of one `bw login --apikey` child
    (`BW_CLIENTID`/`BW_CLIENTSECRET`), never argv, a file, a log or the audit log, and are not kept. Shows
    "Logged in as <email>" and *Log out*.
  - **Log in** with **email + master password** (the default choice), like `bw login` in a terminal, plus the
    two-step method to use if the account has one (authenticator app, email, YubiKey OTP; for email, Bitwarden sends
    the code). If bw then asks for a two-step code, or for the new-device verification code Bitwarden emails to
    accounts without two-step login, the screen asks for it (bw is stopped after 5 min without one, or on *cancel*).
    How (src/vault/bw-login.ts):
    - The master password goes to bw with `--passwordfile`: a 0600 file in a fresh 0700 directory under
      `jeffi-<uid>/` (tmpfs where available, unreadable to the agent's tools), deleted as soon as bw prompts or exits.
      Not `--passwordenv`: an environment variable stays readable in `/proc/<pid>/environ` for the whole time bw waits
      for a code, and is inherited by anything bw starts. The server keeps no copy; after a wrong code you type it again.
    - This one bw command runs **without** `--nointeraction` (every other bw call keeps it): `--code` would put the code
      in argv, and bw 2026.11.2 has no flag at all for the new-device code. bw gets a pipe as stdin (never a TTY) and
      the server answers only bw's own "Two-step login code:" / "New device verification required" prompts on it. Any
      other prompt (method list, email, SSO, …) stops bw at once, as do a 90 s step timeout and the 5 min limit.
    - bw's stdout is not read (it prints a session key there on success, which is not kept); its stderr is only
      matched to fixed messages (wrong email or password, wrong code, rate limited, captcha → use the API key login,
      server not reachable), never shown or logged (it echoes the code).
    - Logging in does **not** unlock: unlocking (which gives the agent access) stays the separate, deliberate step
      below, with the master password typed again.
  - **Unlock / Lock now** with the master password (as below).
  - **Policy:** the folders the agent may see (new items go to the first), auto-lock after idle minutes, SSH key
    lifetime. **An empty folder list means the agent sees nothing** (never the whole vault); the screen warns and
    the vault tools say "the owner has shared no Bitwarden folders with the agent".
    There is no default folder: until you choose some, the Policy says "Choose the folders the agent may see". While
    the vault is unlocked, the Policy lists the real Bitwarden folder names (names only) to pick from and warns in
    red about a configured folder that does not exist (otherwise it says to unlock to check).
  - Stored in `<data>/jeffi.sqlite` (0600, no secrets; read- and write-protected from the agent's tools like every
    other setting). bw's data lives in `<data>/bw` (0700, also protected). The bw binary is `bw` on `PATH`; it is never taken from the UI.
- **Not set up:** the agent has no vault tools, and its prompt tells it to answer "the vault is not set up — the
  owner can enable it in Settings → Vault"; hosts with `identity: vault:<item>` fail their privileged connection with
  the same text.

- **Unlocking.** Only you unlock it: click `vault locked` in the footer, type `/vault`, or answer the dialog that
  opens when a call is waiting for the vault (you also get a "Vault unlock needed" push). The master password goes
  over the authenticated WebSocket in one frame, is passed to `bw serve` and dropped: never in argv, env, logs, the
  transcript, the audit log or on disk. The vault locks after `idleMinutes` without use, on `/vault lock`, and on
  every restart.
- **Scope.** The agent sees only items in the configured `folders`.
- **Tools.** `vault_list` (names and field names, never values), `vault_ssh_new` (makes an ed25519 key in the vault,
  returns the public key), `vault_add` (stores an item; can generate passwords), `vault_run` (runs a command on a
  host with vault fields as environment variables or stdin). Every use of a secret asks you, one use at a time.
- **Two SSH identities per host.** The server's own key is the *observer*: every read and every unattended run uses it.
  With a vault identity whose reads use the server's key (Settings → Hosts, and a privileged user), a call the guard classifies as not read-only runs with the
  vault key, only after you approve it and the vault is unlocked. The key is loaded into the server's own `ssh-agent`
  with `ssh-add -t` from stdin and that connection is closed when the vault locks. A host with only a vault
  identity needs the unlocked vault even for reads, and unattended runs cannot reach it. "Don't ask again" is
  offered for privileged host calls (the key is not a value the agent sees); never for `vault_run` / `vault_add` /
  `vault_ssh_new`.
- **Unattended runs never use the privileged identity and never wait for the vault**, even when it is unlocked.
- **`vault_sudo`** runs a command as root with `sudo -S -p ''`, the sudo password read from a vault item and fed
  on stdin (never argv, env or logs; masked in output). The command itself is classified like `bash` (as
  `sudo …`, so privileged ⇒ approval), every use asks, and unattended runs are refused. Owner-only secrets are a
  prompt rule today (the agent is told never to fetch or use them), not a hard denylist.
- Values read from the vault are masked as `***` in tool output, transcript, UI and audit log. `vault_run`
  passes them in the remote environment (never the command line) and buffers and masks its output.
- **Not yet:** a sandbox and egress broker around `vault_run`, streaming `vault_run` output, per-conversation masks.
  Values the model writes itself in a `vault_add` call stay in its context and the stored assistant message.

### Browser (optional)

With Settings → Browser turned on the agent gets one `browser` tool (and a built-in `browser` sub-agent role):
a Chromium in a container, one per conversation, started on demand. It runs headful on a virtual screen (Xvfb and a
kiosk window manager) so you can watch and use it over VNC, while the agent drives it only over the DevTools protocol.
Build the image once with `docker/browser/build.sh` (Debian + Chromium + Xvfb + x11vnc, `jeffi-browser:1`, about
1.12 GB; the server's own image never contains a browser). Who starts
the containers is fixed by the deployment, not a setting (no backend, Docker path or image fields in the UI). Every
browser starts with the owner's clock and language, so pages show local times and sites see a consistent browser: Home
Assistant's time zone and language while it is connected, else the host's (`TZ`/`LANG`), else UTC / en-US:

- **the gatekeeper** whenever its control socket exists (`/run/gatekeeper/gatekeeper.sock`; production, the server in a
  container): the server asks it and prepares each session's directories under `/sessions` (the shared sessions volume).
  The container's shape comes from the gatekeeper's `GK_*` settings (table below).
- **Docker directly** when there is no such socket (the server on a host, development): the server runs the Docker CLI itself
  (`docker` on PATH and access to the daemon). `AGENT_DEV_BROWSER_IMAGE` names another image in that mode (tests).

The choice is made at each launch, so a gatekeeper that starts after the server is used from then on, with no restart.
Settings → Browser edits what the owner may decide: on/off, browsers at once, idle minutes, longest life,
unattended use, viewport and download size. Values can only be at or below the gatekeeper's limits. The
gatekeeper does not report its limits, so the screen shows its built-in defaults (2 browsers, 120 minutes) and says so.
Changes apply at once: turning the browser off stops running ones and removes the tool.

If the gatekeeper, Docker or the image is missing, the tool says so.

- **Reading.** `navigate`, `snapshot` (the accessibility tree; elements carry refs like `e42`, the DOM node's id, stable
  while the element exists), `screenshot` (an image for the model, fitted to its limits, and a thumbnail in the UI),
  `wait_for`, `tabs`, `console`, `downloads`. Page text, titles, console output and downloads reach the model inside
  the untrusted fence.
- **Acting.** `click`, `type`, `press`, `select`, `upload`, `eval`, `dialog` are `write` (policy labels
  `browser.<action>`, see `tools/labels.ts` and `browser/labels.ts`): you are asked, naming the site and the element.
  "Don't ask again" covers that site in that conversation for the usual standing-approval period; the tool refuses if
  the page moved to another site since the approval.
- **Logins.** `fill_login` / `fill_totp` take a vault login's *name* (any folder: like passkeys, saved logins are looked
  up in the whole vault). You approve every use; the vault must be unlocked
  (the call parks until you unlock it); the item's saved URIs must match the page's origin (as Chromium reports it), and
  the page must be https, or http only after you approve a card that says the page is **not encrypted**. Values go into the page only, are masked in every sink, and `eval`
  is refused on that page afterwards.
- **Fill from vault.** In the live view, the key button asks for a saved login of the whole vault to be typed into the
  page you are watching (admins only). The site comes from the browser, not the client; a card in the chat lists the
  matching accounts, you pick one and approve that one fill. Username, password and, when the page shows a code field,
  the code go in; a page that then asks only for the code is filled without a second card for two minutes. The live view
  stays open, the agent is told only that you filled something, and no value is shown to it.
- **Passkeys.** While the vault is on, a page's own "Sign in with passkey" request is held until you approve that one
  use in the chat (a card names the site and the vault item; exact site only). The agent just clicks the page's
  passkey control, waits for your answer, and its result says what happened: signed in, denied, no matching passkey, or
  timed out. The key goes from the vault into a throwaway virtual authenticator for that one sign-in and is removed
  again; the agent never sees it. Passkey autofill on page load is not offered (the page's button is), and Jeffi
  does not register new passkeys. The guard enables the browser's `Runtime` domain only while the vault is on.
- **Network.** The browser has a **normal, open network**, the LAN included. Its container joins `jeffi-browser-net`,
  an ordinary (not `--internal`) Docker bridge with inter-container communication off and no IPv6 (so a dual-stack site
  never stalls on an address the host cannot route). Chromium resolves names with Docker's resolver and connects
  directly: WebSockets and WebRTC (UDP, for example a NanoKVM's video) work like on any machine. Nothing checks where a
  page goes: **a page the agent opens can reach your LAN, your router and other devices** (there
  is no proxy and no address filter; the container's own `localhost` is itself,
  not the host's). Only http(s) URLs can be opened by the agent (no `file:`, `chrome:`, `view-source:`). Image
  `jeffi-browser:1` is required: the server
  (and the gatekeeper) refuse an image without its label, with a message saying so. The containers keep their hardening (below).
- **Unattended runs** get no browser unless "also in unattended runs" is on (and then only reads).
- **Live view.** A bar above the transcript shows the conversation's browser; "watch live" shows the real browser
  window (tab strip, address bar, dialogs, file pickers) over VNC: noVNC in the page, on `/ws/browser-vnc`, which the server
  authenticates exactly like `/ws` (session cookie or the one-time ticket, so it works through a preview
  gateway; same Origin check) and bridges to the container. It is **view only** until you press "Take control": then
  your mouse (move, drag, hover, right click, wheel), keyboard (shortcuts included) and clipboard paste go to the
  browser, and the **agent's acting calls are refused** ("the owner has taken control"; reads such as snapshot and
  screenshot still work) until you release control or close the view. Fit / 1:1 / zoom, full screen (the Fullscreen
  API, or a full-page overlay on phones without it), reconnect. On a phone: tap = click, drag = mouse drag, two fingers
  = scroll, long press = right click, pinch = zoom the view, plus a key bar (Esc, Tab, Ctrl, Alt, arrows, Backspace,
  Enter) and a button that opens the on-screen keyboard. While a vault-filled form is on screen (any tab) the view is
  closed and refused, and comes back when the form is submitted or left. Without a VNC screen (a headless image), the
  live view is unavailable. Screenshots and downloads are served at
  `/api/browser/<conversation>/(shots|downloads)/<file>` with the session cookie; downloads are always sent as
  attachments.
- **Containers.** Non-root (the server's uid), all capabilities dropped, `no-new-privileges`, read-only root, tmpfs
  `/tmp`, memory/CPU/pids limits, removed when they exit, a lifetime cap, no Docker socket; the only mounts are the
  session's socket directory (`cdp.sock` and, with a screen, `vnc.sock`: x11vnc on a Unix socket only,
  no TCP port, with a random per-browser password that the server writes, x11vnc deletes after reading, and only the server
  knows) and its files directory (`gatekeeper`: `<session>/run` and `<session>/files` of the
  sessions volume; `direct`: a private socket directory and `<data>/browser/<conversation>/files`). If the server dies
  (even `kill -9`), the DevTools pipe closes and the container exits; leftovers are removed at start (`gatekeeper`:
  the server lists and stops its sessions, and the gatekeeper reaps its own on its start).
- **Chromium's sandbox.** With the gatekeeper it is **on**: the gatekeeper passes Docker's default seccomp profile plus
  one rule allowing `clone`/`unshare`/`chroot`, so Chromium can put renderers in unprivileged user namespaces; no
  capability is added (`GK_CHROMIUM_SANDBOX=0` switches back). This widens the kernel surface the container can reach
  (user namespaces) in exchange for Chromium's renderer sandbox. With `direct` Chromium runs with `--no-sandbox` under
  Docker's default profile and the container alone is the boundary.
- **Limits.** Browsers at once, stopped after the idle minutes unused or the longest life. The gatekeeper
  enforces its own `GK_MAX_SESSIONS` and `GK_LIFETIME_S` whatever the server does.

#### The gatekeeper

One request per connection on its Unix socket, one line in, one JSON line out: `start <session> <timezone> <language>`,
`stop <session>`, `list` (`<session>` is `^[a-z0-9]{8,40}$`; the server uses `c<conversation id>`; `<timezone>` is an IANA name
and `<language>` a BCP 47 tag, passed to the browser as `TZ` and `BROWSER_LANG`). Errors are fixed strings (`bad request`,
`not allowed`, `too many sessions`, `image missing`, `not a Jeffi browser image`, `name in use`, `session directory missing or invalid`,
`docker unavailable`, `docker refused`, `start failed`, `timeout`). Configuration, read once at start from the
environment. Every variable is an optional override: the defaults fit the repo's `docker-compose.yml`, so set one only
to differ.

| Variable | Meaning (default) |
|---|---|
| `GK_ALLOW_UID` | the only uid allowed to connect (SO_PEERCRED): the server's (1000) |
| `GK_IMAGE` | the browser image (`jeffi-browser:1`) |
| `GK_VOLUME` | the dedicated sessions volume, by its real name (`jeffi-browser-sessions`) |
| `GK_USER` | `uid:gid` the browsers run as, not root: the server's (`1000:1000`) |
| `GK_SOCKET` | control socket (`/run/gatekeeper/gatekeeper.sock`; its directory is made 0710, the socket 0660) |
| `GK_DOCKER` | Docker socket (`/var/run/docker.sock`) |
| `GK_INSTANCE` | label value marking its containers, `^[a-z0-9]{1,16}$` (`default`) |
| `GK_MAX_SESSIONS` | browsers at once (2) |
| `GK_LIFETIME_S` | removed this long after creation, by the gatekeeper's own sweep (7200) |
| `GK_MEMORY`, `GK_CPUS`, `GK_PIDS_LIMIT` | limits (`1g`, `1.5`, 512) |
| `GK_WIDTH`, `GK_HEIGHT` | viewport (1280, 800) |
| `GK_CHROMIUM_SANDBOX` | `1`: seccomp profile allowing user namespaces + Chromium sandbox on; `0`: `--no-sandbox` (1) |

Build: `gatekeeper/build.sh` (static musl binary, `cargo test` for its unit tests) or `gatekeeper/build.sh image`.

#### The remote gatekeeper

With Settings → Browser in remote mode the server reaches a gatekeeper on another Docker host over SSH
(`packages/server/src/browser/remote-backend.ts`), with its own key and a pinned host key.

- **Docker Swarm (GitOps, e.g. Arcane `swarm_stack`):** a release publishes `linux/amd64` and `linux/arm64`
  images of `gatekeeper`, `gatekeeper-ssh` and `browser`, each tagged with the version (and `1`, the newest). Label the browser node and create the external Swarm secret once, then sync
  `deploy/remote-browser/swarm-stack.yml` from the branch `stable`, which moves to a release once its images are published:

  ```sh
  docker node update --label-add jeffi.browser=true <node-hostname>
  printf '%s\n' "<Jeffi's public key from Settings → Browser>" | docker secret create jeffi_gatekeeper_authorized_key -
  ```

- **Standalone Docker Compose:** on that host:

  ```sh
  docker/browser/build.sh && gatekeeper/build.sh image && docker/gatekeeper-ssh/build.sh
  AUTHORIZED_KEY="<Jeffi's public key from Settings → Browser>" GK_SSH_BIND=<address the server can reach> \
    docker compose -f deploy/remote-browser/docker-compose.yml up -d
  docker compose -f deploy/remote-browser/docker-compose.yml logs gatekeeper-ssh   # the "[gatekeeper-ssh] host-key:" line
  ```

Then enter the host, port (`GK_SSH_PORT`, 2224 for Compose; 2225 for the Swarm stack), user `gatekeeper` and the `[gatekeeper-ssh] host-key:` line in
Settings → Browser. The compose file also takes `GK_IMAGE`, `GK_MAX_SESSIONS` and `GK_VOLUME`. `gatekeeper-ssh` runs read-only with only the
capabilities sshd needs, and its forced command (`docker/gatekeeper-ssh/gk-shell`) accepts exactly: `gk start <session> <tz> <lang>`, `gk stop
<session>`, `gk list`, `prep`, `wait-ready`, `clean`, `put-upload`, `get-download`, `rm-download`, and `connect <session>
cdp|vnc`, one connection to the browser's DevTools or VNC socket per `ssh` run. sshd allows no forwarding at all.
Downloads and uploads are copied across the SSH connection. The remote host's browsers use that host's network openly
(`jeffi-browser-net`, as above). Upgrade the server, the gatekeeper and `gatekeeper-ssh` together.

### Applets

An applet is a small program the agent writes in chat. It runs inside the server when something happens, then ends. Only
admins create, approve, start and stop applets. For a simple rule between entities, such as a light that follows a motion
sensor, use a Home Assistant automation: it keeps working without Jeffi. An applet is for what needs real code: a
web app or API, AI text, memory between runs, or a part for each person. Example requests:

- "Show our family budget and let me add expenses"
- "Brief me on the weather each morning"
- "Find the cheapest hours to run the dishwasher"

**From request to running.**

1. Ask in chat. The agent saves a **draft**, shown as a card in the chat; to change a version it can rewrite it or
   edit parts of it. It cannot approve, start, stop or delete. It can try a version with made-up answers (below).
2. **Review** shows the settings and all the code; for an update, also what changed. **Approve** or **Reject**.
3. Approving starts nothing. **Start** it on its page (sidebar → *Applets*).

Each approved change is a new version, and the old one stays active until you press *Start v3*. While a run goes or
waits, the start is refused; the page then offers to stop the old version and start the new one after the current run.
The last 3 approved versions are kept, plus the active one and those you **Pin**. **Restore** makes an old version a new
draft, which needs approval. **Test run** (called **Run now** while the applet is on) runs an approved version once, also
while the applet is off. It is not a dry run: it makes real calls and writes the sensors and the store. **Stop** ends the
triggers, drops waiting runs and cancels follow-ups; a run that is going finishes, and the Home Assistant device stays.
**Delete** takes the applet off the list at once, with its follow-ups and its Home Assistant entities.

**Trying a version.** The agent can run a saved version with made-up surroundings, to find mistakes: the draft, else
the active version, else the newest approved one, or one it names. No service call, web request, AI model, secret or
person is used, nothing is recorded and nothing the applet keeps changes. What a try shows goes into the chat, like any
tool's answer, and so to your model provider. Entity states are read from Home Assistant as the try begins, with made-up
ones on top; access tokens in their attributes are hidden. No approval is asked. A try does not show that the applet
works: real answers, logins and devices can differ. A try runs apart from the rest of Jeffi. All runs of one try have
30 s together, the applet at most 128 MB, and one try runs at a time. A try that runs out of time or memory, or breaks
off, says so and gives no result.

The agent can also start a try from a **copy of the applet's stored data**, in an admin's own chat only, not in an
unattended run or a sub-agent. Secrets that Jeffi knows or recognizes are hidden before the applet's code gets the copy.
What people stored for themselves is not copied, and a store of more than 5,000 entries is not copied at all.

**Recently removed.** A deleted applet, and one you reject before it was ever approved, stays for 30 days with its
versions, runs, store and what people stored in it. Admins find it under *Recently removed* on the Applets page, with
who removed it and how. **Restore** brings it back, off; what was never approved still needs approval. If another applet
took its name meanwhile, its entity ids change. **Delete now** removes it for good. Jeffi deletes what is older than 30
days when it starts and whenever another applet is removed, so on a server that runs for long it can stay a while longer.
Secrets are not removed either way.

**Triggers.** A schedule (every 10 s or slower, or daily at a time, in Home Assistant's time zone); a state change of
an entity, or a number crossing a limit, optionally only in part of the day; a named Home Assistant event; another
applet finishing (`jeffi_applet_finished`, which Jeffi delivers itself, with or without MQTT); the applet's own button
or input; a call from an automation; and a follow-up the code sets for later.

**What the code can use.** The local date, time and weekday in Home Assistant's time zone, Home Assistant states and service calls, HTTP requests, AI text and choices (the AI has no
tools), its own store, follow-ups, sensors, secrets and a log. It has no SSH, host files, MCP servers or the agent's memory. The
helpers are described in the [guide the agent reads](../packages/server/skills/write-applets/SKILL.md).

**Limits.**

- One run at a time per applet and 4 over all applets. Up to 10 triggers wait; more are dropped and counted.
- A run has 10 s, 128 MB, 5 AI calls and 20,000 AI tokens, unless its settings say otherwise (the review shows them).
  In a personal applet, each person's part gets the same time and memory again, and up to 2 AI calls and 5,000 tokens.
- 200,000 AI tokens per applet per day (change it on the applet's *Settings* tab). At the limit the applet is turned off,
  its waiting runs are dropped and you are notified. Follow-ups already set still run, without AI. Start it again after
  raising the limit, or the next day.
- The store holds 1 MB per applet and 100 KB per person. An HTTP answer is at most 2 MB.
- A sensor with its attributes is at most 256 KB. What a run or a person's part returns is at most 2 MB, and it makes
  at most 10,000 helper calls (log and steps do not count). A web request has at most 1,000 query names and 200
  headers.
- A run keeps 1,000 steps and a log of 256 KB or 5,000 lines. Step names and reasons are cut at 200 characters, error
  texts at 4,000. Secrets are hidden in the whole text before it is cut. A text over 256 KB is not shown, only its length.
- A check of a value against a declared format or an `ai.json` schema stops after 200 ms; a run's checks have 1 s
  together.
- A restart forgets waiting runs and marks a running one as failed. Follow-ups survive it.

The applet's *Settings* tab also sets its own model (for applets that use AI). If that model is no longer available, AI
calls fail and say so; no other model is used instead.

**Home Assistant (MQTT).** Turn on *Show applets in Home Assistant (MQTT)* in **Settings → Home Assistant**. It is off
by default and needs Home Assistant's MQTT integration with a broker, such as the Mosquitto app. Jeffi uses that
connection: there is no broker address or password to enter. Each approved applet that has been started is one device,
also after you stop it. It has the applet's sensors, inputs and buttons, and a problem sensor
`binary_sensor.applet_<name>_problem`, on when the last real run failed or a trigger is not connected. The switch cannot
be turned on while another integration holds one of these entity ids; the page names them.

Everyone who can use your MQTT broker can read what applets show and what their runs return, press their buttons, set
their inputs and call them. **Turn the switch off before you uninstall Jeffi**, or its devices stay in Home Assistant.
Turning it off removes the devices and everything Jeffi left on the broker. If you turn it on again, an entity whose id you
had changed has its default id back.

**Running an applet from an automation.** An applet with a call trigger is run by publishing a request. `<id>` below is
this install's random id: **Settings → Home Assistant** shows this install's topic, `jeffi/<id>`, and an applet's
*Settings* tab shows its full run topic, ready to copy. `<applet>` is the `<name>` part of the applet's entity ids.

| Topic | What it is |
| --- | --- |
| `jeffi/<id>/status` | `online` or `offline`. Retained. |
| `jeffi/<id>/<applet>/state` | What the applet's entities show. Retained. |
| `jeffi/<id>/<applet>/run` | A call: `{"id": "...", "input": {...}}`. The `id` is 1 to 64 letters, digits, `-` or `_`, new for each call. |
| `jeffi/<id>/<applet>/answer/<call id>` | The answer: `applet`, `ok`, `result` and `run_id`, or `error`. Retained for 5 minutes. |
| `jeffi/<id>/finished` | Every run that ended, in the same form (test runs send none). Not retained. |

Do not publish commands with the retain flag: Jeffi drops them. An example, for an applet `bin_day`:

```yaml
actions:
  - variables:
      call_id: "{{ (now().timestamp() * 1000) | int }}-{{ range(100000) | random }}"
  - action: mqtt.publish
    data:
      topic: jeffi/<id>/bin_day/run
      payload: '{"id": "{{ call_id }}", "input": {}}'
  - wait_for_trigger:
      - trigger: mqtt
        topic: jeffi/<id>/bin_day/answer/{{ call_id }}
    timeout: 30
    continue_on_timeout: false
  - if: "{{ wait.trigger.payload_json.ok }}"
    then:
      - action: notify.mobile_app_alex_phone
        data:
          message: "{{ wait.trigger.payload_json.result }}"
```

Keep the timeout: no answer comes after a restart of Jeffi, or while it is not running. A call that was refused
answers with the reason. Jeffi takes 30 commands a second (presses, inputs and calls together) and drops the rest: a
call that is dropped gets no answer. If the applet declares the format of its answer and the answer does not fit, the
answer is an error, although the applet did its work: calling again repeats it. A message is at most 32 KB: a larger
state goes out without its attributes, and a larger result becomes an error that gives its size. A sensor can lag
behind an answer by a moment, so use the result.

Home Assistant reads a state `None` as unknown, drops spaces around a value, and cannot show a select option that is
empty or `none`. Its MQTT also drops some sensor attributes, among them `unit_of_measurement`, `device_class`, `icon`,
`friendly_name` and `state_class`. While Jeffi is stopped the entities are `unavailable`; after a crash they keep
their last values until Jeffi runs again. Keep `unavailable` from starting an automation:

```yaml
triggers:
  - trigger: state
    entity_id: sensor.applet_bin_day_next
    not_from: [unavailable, unknown]
    not_to: [unavailable, unknown]
```

**Secrets.** An applet names the keys and passwords it needs. Enter them in **Settings → Applet secrets**. They are
write-only: nobody can read one back, only replace or delete it. They are stored in `<data>/jeffi.sqlite` (not encrypted)
and masked in what a run keeps and shows. **Approved code can send them anywhere.**

**People.** An applet can have a personal part, run once for each active account, with a small form each person fills
in for themselves ("Jeffi shows this only to you. The applet can use it and send it on."). A person sees only their
own result. With applets shown in Home Assistant, everyone on the MQTT broker can read what `run` returns. A member
also sees the applet's sensors; a restricted or room-limited account sees only its own part. Applets with nothing for
a person are hidden from them. Admins see of another person's part only whether it worked and how long it took, how
many people filled in the form, how much the parts store and when their follow-ups are due.

**What is kept.** Each run keeps its trigger, result, steps, log and the name of each call with its time and outcome.
Only a test run also keeps what was sent and a shortened answer, never for a person's part. The last 200 runs are kept,
plus the last 20 failures. **Clear** (*Settings* tab, Store) deletes what `run` stored; what was stored privately for
each person stays.

**Safety.** Nothing checks an applet's calls while it runs: no approval cards, no Policy, no Undo. Approved code can call
any Home Assistant service and any HTTP address the server can reach, also on your network. Reading the code before you
approve it is the protection.

### Unattended runs

- **Unattended runs** are runs nobody watches. They never ask: a call that would need an answer is refused. Only read-only
  sub-agents run this way. The Policy
  column for unattended runs (Settings → Policy) applies to them. [Applets](#applets) also run on their own, but the guard
  and this column do not apply to their calls.

### Sub-agents, research, MCP, memory

- **Sub-agents.** The `subagent` tool hands a self-contained task to a child conversation, shown under its parent.
  Roles: `investigator` (read-only host tools; runs as unattended, so the guard refuses any change), `researcher`
  (web tools only) and `operator` (host tools; inherits the parent's origin, so its approvals reach you and name
  it). **Settings → Sub-agents** (sidebar) lists the built-in roles read-only (description, tools, access, model)
  and holds your own: add one, edit it, duplicate a built-in and change the copy, or delete it. A role has a
  name (`[a-z0-9-]`), a description (when to use it), tools (names or globs such as `mcp__<server>__*`), access
  (`read-only` or operator), an optional model (else the model of the chat that started it) and max steps, and its
  instructions. A role with a built-in's name replaces it. Roles are stored in `<data>/jeffi.sqlite` and apply from
  the next delegation, no restart (a deleted role is refused from then on; children already running carry on); the
  main agent's prompt lists them under `subagent_roles`, and each role also gets a tab and a "give my
  instructions" switch in Settings → System prompt. The agent has no tool to add or change a role. "Sub-agents at once" in Settings → General caps
  concurrency (default 3). Depth is 1. A restart resumes a running child without a duplicate; aborting the
  parent aborts the child.
- **Web search and page reading (`pi-web-access`).** Web tools come from the built-in, process-isolated `pi-web-access`
  MCP server (`mcp__web_access__fetch_content`, `mcp__web_access__web_search`, `mcp__web_access__get_search_content`,
  `mcp__web_access__source_check`), configured in **Settings → Web search** (hidden from Settings → MCP servers). Search
  is **Off** by default: while search is off (or a keyed provider has no saved key), `fetch_content` stays available for
  reading web pages, PDFs and GitHub links while `web_search` and `get_search_content` are excluded. Curated providers:
  Off, Exa (no API key — clearly labelled as sending search queries to Exa), SearXNG (your URL), Brave, Exa (API key),
  Tavily, Perplexity, Gemini, Kagi and Jina. Non-secret options are written atomically (`0600`) to `web-search.json` in
  its isolated config directory; API keys stay write-only in `<data>/jeffi.sqlite` (not encrypted; redacted) and are passed
  only in the server's environment.
- **MCP** (optional; added in Settings → MCP servers): stdio (local command or installed from `npm:`/`pypi:`/`git:`) or
  streamable HTTP servers (none, bearer/headers, or per-person OAuth), reconnecting with backoff. Their secrets are
  write-only values in the `0600` settings database (redacted, not encrypted). Tools are `mcp__<server>__<tool>` and
  start deferred behind `tool_search` alongside specialized built-in tools (`vault_*`, `skill_read`,
  `runbook_save`, `incident_record`, `memory_forget`, `metrics_*`/`logs_query`/`monitor_status`, `mcp_output_read`), while core tools
  (`bash`, `read`, `write`, `edit`, `ls`, `hosts`, `mcp__web_access__fetch_content`, `memory_search`, `memory_save`,
  `subagent`, `show`, plus `mcp__web_access__web_search` and `browser` when enabled) stay directly visible; once `tool_search`
  loads a tool, it
  stays directly visible in that conversation. In member-sandboxed chats, `tool_search` can only see and load the
  person's own OAuth MCP tools and `mcp_output_read` (never admin tools; stdio
  MCP servers and shared-credential HTTP MCP servers only in a household chat, while **Available in household chats** is on).
  `tool_search` loads 5 tools unless asked for more (at most 20), and shows the first sentence of each one's
  description. A query has at most 500 characters. Tools whose whole name (with a `_`) is in the query come first; the
  other words that tell something are searched together with those names. If one of them is an MCP tool and no server is
  named, only its server is searched, and the answer says so. A query that names an MCP server (`calc-mcp`, `calc mcp`,
  `mcp__calc_mcp`) finds that server's tools, lists its further tool names, and first says when the server is connecting,
  reconnecting, failed, switched off or needs a sign-in. It knows only servers the person behind the message may use in
  that chat; an admin's own chat knows all of them, and a run with no person knows none. The search stays within the named
  server, except for a name of one word without `mcp__` (a server called `search`): that may be a plain word, so the
  server's matching tools come first and the free places are filled from all tools. Unlabelled MCP tools ask (and are refused unattended); label safe ones in Settings → Policy → Tools.
  `host:` (start a stdio server on a managed host) is experimental and untested against a real host.
- **Drawings.** `show` puts an SVG or HTML+CSS drawing (at most 40 KB, no scripts) into the chat. An SVG's box follows
  its `viewBox`; an HTML drawing may ask for a `height` (80 to 600 px, default 280). Maximise opens the full view, with
  Save (an `.html` file, behind the same policy) and, on a phone held upright, Rotate. Animation is CSS only; with reduced
  motion it shows how it ends, and a loop rests where it starts. A drawing that would be slow to draw is refused: more
  than 5,000 elements once every reference is expanded, costly filters, very large blurs and shadows, CSS columns (every
  `column-*` property but `column-gap` and `column-rule`) and position fallbacks, and in HTML any element that draws
  another again (`use`, `mask`, `pattern`, `marker`, `filter`, `clipPath`). An SVG holds no HTML: `<foreignObject>` and
  XHTML elements are refused (use `<text>` with `<tspan>` lines, or send the drawing as `html`). `data:` URLs are for
  raster images and fonts only. It needs no approval and works for every account, but not by voice, unattended or in
  read-only sub-agents. SVG is shown as an image and HTML in a frame with an empty `sandbox` that may load only inline style and `data:` images;
  the app page's `frame-src 'none'` stops a link in it from going anywhere.
- **Memory.** One unified store in `<data>/jeffi.sqlite` holding all six memory kinds:
  *owner* (who you are and what you prefer), *feedback* (how you want the agent to work), *fact* (durable facts about
  your environment the inventory does not hold) and *reference* (where to look) — each a title, a markdown body up to
  4 KiB and optional subjects (host names, `user@address`, inventory devices, services) — plus per-host *note* (up to
  32 KiB, keyed by the canonical host name: an owner-list name, an inventory device, or `user@address[:port]`; omitting
  `id` appends to the host's note, passing `id` rewrites/consolidates it) and
  *incident* (recorded with `incident_record`: structured status/what/cause/fix metadata). The agent saves with
  `memory_save` (when you say "remember …", correct it, or it learns something durable; it updates instead of
  duplicating), archives wrong ones with `memory_forget`, and searches with `memory_search` (SQLite FTS5 across all six
  kinds); every conversation's prompt carries the index (titles only, about 2 KiB). Secrets are refused; inventory
  data (addresses, SSH users, tiers) stays in the inventory. **Settings → Memory** lists, searches and filters it; you
  edit (your save marks it reviewed), archive, restore, approve or delete entries. It is part of the settings export.
  Runbooks: five built-in ones ship in `packages/server/skills/`; **Settings → Runbooks** shows them read-only and
  holds your own (a name, a one-line description and markdown text up to 256 KiB, stored in `<data>/jeffi.sqlite`; one
  with a built-in's name replaces it; applies from the next message); the agent loads them with `skill_read`.
  It saves one with `runbook_save` when you ask or agree: see *Runbooks the agent saves* below. The prompt lists which hosts have notes and the runbook index, never note contents. What an unattended run writes, a read-only sub-agent under your own chat included, is kept as **unverified** rows in `<data>/jeffi.sqlite` (memory entries with status `unverified`): the agent reads them only as fenced, untrusted data, never in the
  prompt's index, and you *Keep* (promote to reviewed) or *Discard* (delete) them in `/approvals` (the top bar shows
  "N to review") or Settings → Memory. Such runs cannot change or forget reviewed memory.
- **Runbooks the agent saves.** `runbook_save` asks every time, whatever the policy allows; a policy that denies
  destructive calls denies it. It is refused for unattended runs, sub-agents, household chats, voice and anyone but an
  active admin. The card shows the description and the whole text, before and after, as plain text. Built-in and
  package names are refused, as are a text over 16 KB (also the one being replaced), anything that reads as a secret and
  invisible characters; edit such a runbook in Settings. If the runbook changes while the card waits, nothing is saved.
  Each save is in the audit log with the person's name.

### Notifications

Turn on *Notifications* in the sidebar to get Web Push on this device (VAPID keys in `<data>/jeffi.sqlite`, mode 0600).
You are notified when an approval is needed (naming the host and the sub-agent, if any), when the vault must be
unlocked for a parked call, when a run fails or reaches its step limit, and when an [applet](#applets) reaches its
daily AI limit (a failed applet run sends nothing). A run that was only stopped sends nothing. Pushes per category are coalesced and
rate-limited and carry a title and a short redacted summary, never command output or secrets. Optional outbound
webhook (ntfy or JSON, with an optional bearer token) and a dead-man's switch URL pinged every 60 s (configurable) while
the store is healthy: both are set in Settings → Notifications, kept in `<data>/jeffi.sqlite` (the token write-only),
off until set, and apply at once. They are not read from the environment.
With the add-on, a tap on a phone notification opens the chat with the waiting approval (Home Assistant 2026.2 or newer).
Inside Home Assistant the app fills the window; its **Home Assistant** button opens Home Assistant's menu, and
**Settings → Appearance → Full screen** turns this off per device.

### Inventory and observability

Jeffi has no built-in inventory. An external CMDB or inventory connects as a standard MCP server in
**Settings → MCP servers**; the agent looks hosts up through its tools and the server copies nothing from it.

**Settings → Observability** has a card each for VictoriaMetrics, VictoriaLogs and Beszel (address, sign-in, a write-only
secret, a Test button). Each configured source gives the agent a read-only tool: `metrics_query`, `logs_query`,
`monitor_status`. Beszel shows an account only the systems shared with it and only its own alerts: use a dedicated
read-only user that is a member of each system.

**Diagnostic logs** (the fourth card on the same screen) are the app's own record for finding out why it failed.

- **Recorded:** run start and end, model requests (provider, model, duration, tokens, stop reason), tool calls (tool,
  host name, duration, ok or failed, exit code), compactions, connection changes (Home Assistant, MCP servers, SSH
  hosts), failed MCP calls, warnings and errors. An error is kept as its class, codes, HTTP status and stack frames.
- **A warning or error** also has the file and line that reported it and, where Jeffi knows what went wrong, a `code`
  from a fixed list (for example `settings_unreadable`) with identifiers and numbers: a settings section, a frame type or
  notification sink name, a chat or applet number, an HTTP status, a count. For unreadable safety rules it may name
  the refused keys, but only when the whole path is made of the policy's own words (`interactive.forbidden`).
- **Never recorded:** messages, answers, commands, tool arguments, tool results, error texts, stored values and paths
  of yours.
- A compaction with trigger `manual` is a person's `/compact` or the idle compaction; `threshold` and `overflow` are
  Pi's own.
- They stay on the machine for 7 days, at most 50 MB in all. **Download logs** saves them as one JSON Lines file.
- **Send to a server** is off until you enter an address. It takes any server that accepts OpenTelemetry logs (OTLP over
  HTTP, protobuf); for VictoriaLogs that is `http://<host>:9428/insert/opentelemetry/v1/logs`. The records carry
  `service.name` `jeffi`. When the server is down for longer than about 10 seconds, records are dropped for the
  server, not from the files on the machine. **Send test** sends one record to the typed address.

**Long MCP results.** A result over 20 KB is cut in the middle for the model, but the full text is saved under
`<data>/outputs/mcp/` (0600, a day or the newest 100 kept) and the note names the path. Secrets are redacted (the
built-in patterns and the vault's values) before the text is cut or saved. Results saved by a version before 2.3.0 are
removed at the first start. The agent reads it in parts with
`mcp_output_read` (path, offset, limit; offset and limit count characters, offset starts at 0, at most 20,000 a time),
which reads only those saved files. It is a read tool; the agent's `read` tool
cannot be used because it runs on remote hosts.

### Packages (skills and Pi extensions)

**Settings → Packages** installs Pi packages from npm (`npm:<package>[@version]`) or git
(`https://github.com/earendil-works/pi-claude-code`, `git:<host>/<path>[@ref]`). They are fetched into
`<data>/packages`, and each can be turned off, updated or removed there. A package can bring:

- **Agent Skills.** The agent reads each `SKILL.md` with `skill_read`.
- **Providers.** `registerProvider` adds a model provider, which shows in **Settings → Models**. CLI-backed providers
  such as `pi-claude-code` run the `claude` CLI with `CLAUDE_CONFIG_DIR` set to `<data>/claude`. Log in there once;
  until then the package shows "login needed".
- **Tools.** `registerTool` adds a tool that starts deferred behind `tool_search` and is gated by policy like any other
  tool (label it in Settings → Policy → Tools).

Extensions that need the full Pi coding-agent host runtime (such as TUI widgets or full Pi session events) report a clear
message instead of crashing; when such an npm/git package ships an MCP server binary in `bin`, **Settings → Packages**
offers one-click **Install as MCP server**, which installs it under Settings → MCP servers and removes the Pi package
entry on success. Model-provider helper packages (`registerProvider` / `registerCommand`, such as `pi-claude-code`) keep
loading in-process as before and are never redirected to MCP.

A package runs inside the server with its rights, so only install code you trust. The agent has no tool to install one.

**Settings → Terminal** is the admin runtime shell over `/ws/terminal`: a persistent shell in the agent's own
environment (`/data`), the same place `npm -g` installs and Claude's config live, so it survives restarts and updates.
A package whose provider is not logged in yet (for example `pi-claude-code`) shows a **Log in via terminal** button, and
the Install section has an **Open runtime terminal** button: both open this screen in one click. Inside it,
quick-action buttons install the Claude Code CLI (`npm install -g @anthropic-ai/claude-code`), run `claude auth login`
(click the printed OAuth URL — it opens in a new tab — then paste the code back with **Paste**; an inline input is the
fallback when the clipboard is unavailable) and reconnect. No `docker exec` and no turning off Home Assistant Protection
Mode is needed. Set `JEFFI_TERMINAL=0` to disable the screen entirely on a bare-metal install.

### Settings that cannot be read

A saved section that no longer passes its checks (for example after an import, or written by another version) is not
overwritten. Admins see a banner for the safety rules and one for all others, and each section's page says what is
wrong.

- Jeffi uses that section's defaults, except for the safety rules. While **Policy** can't be read, reads work as in the
  defaults, every other call asks on every tier, unattended runs only read and there are no standing approvals. Extra
  protected paths saved in those rules are not known and so not in force. Nor are reads that were set to ask or deny,
  or blocked reading commands: those reads run, also unattended.
- **Saving the page replaces the old values for good.** **Replace with the defaults** (on Policy, **Replace with the
  rules used now**) asks first and saves what Jeffi uses now, not what is typed on the page. On Observability and
  Diagnostic logs this also deletes the stored passwords and tokens. On MCP servers, Models and Account, saving from
  their own forms replaces the old values.
- Nothing else changes such a section. Removing or renaming an MCP server also edits Policy, so it is refused until
  Policy is saved. Installing a package is refused until Packages is saved.
- The settings file leaves the section out and says so.

### Settings only (export and import)

**Settings → Account → Settings only.** *Download settings* saves one JSON file (`jeffi-settings-<date>.json`) with
these settings sections: General, Home Assistant, Household, Web search, Browser, Observability,
Diagnostic logs, Notifications, System prompt, Vault, Models, Sub-agents, Runbooks, Packages, MCP servers and Policy.
Voice and applets in Home Assistant (MQTT) are not in it: turn them on again. **It never contains a secret**: no model
or provider key, MCP header, env value or OAuth client secret, per-person OAuth
tokens (people sign in again under Connected services after an import), web-search API key, notification token, push key, the admin's password hash or a session, and no vault login. An address that may carry a token is cut down (the outbound notification and heartbeat URLs are left out;
credentials in an MCP or model address are removed). The file lists, by name only, the secrets to enter again, and what
it does not carry: hosts and their SSH host keys, push devices, conversations, unverified memory entries and the audit
log (they live in the data volume). [Applets](#applets), with their code, stored data and runs, are not in the file either;
they are in the data volume, and the file lists only the names of their secrets. It carries the agent's reviewed memory — active and archived entries, including
host notes and incidents, never unverified ones; an import adds or updates entries by id and keeps the others.

*Import a settings file* checks the file first (what would change, which secrets are still missing) and applies it on a
second click: **every section or none**, in one transaction, each section through the same validator a normal save uses,
so a file cannot weaken the policy's hard floors or save an MCP server the screens would refuse. It changes no secret: stored ones stay, and the screen lists the ones still to
enter. The import is audited and applies live, like a save, including the sub-agent cap. An MCP server the file leaves out
is removed from the list, but its stored secrets and its tool rows in Policy stay until you clean them up (the MCP
screen's remove does both).

### All your data (backup)

**Settings → Account → All your data** (admin only). *Export your data* makes one encrypted file
(`jeffi-data-<date>.jeffi-data`) with the chats, settings, accounts, hosts, applets, memory, saved keys and passwords,
SSH keys, the vault's login state, the audit log, and the files the chats show. The **export code** that opens it is
shown once and stored nowhere. Keep the file and the code apart. Not in the file: installed packages, MCP server
programs and diagnostic logs. The server deletes its copy of the file after a complete download.

*Import your data* (below it, and linked in the empty first chat) takes that file on a new, empty Jeffi: no host, no
applet (removed ones do not count, and the import replaces them), no chat message. Choose the file, enter the code. The whole file is checked before anything is unpacked, and
it is refused if the code is wrong, the file is damaged, it comes from a newer version, or you could not sign in as an
admin afterwards (the same Home Assistant person, or without Home Assistant an admin with a password). A refusal
changes nothing. Jeffi then restarts and puts the data in place; if it does not come back by itself, start it. It
replaces everything on the new install, and everyone signs in again. Install packages and MCP server programs again.

### Environment variables

All optional; nothing secret goes in the environment (the admin account, model keys and every setting live in
`<data>/jeffi.sqlite`).

| Variable | Meaning |
|---|---|
| `PORT`, `BIND` | listen address (default `127.0.0.1:7420`; the image sets `BIND=0.0.0.0`) |
| `AGENT_DATA` | data directory (default `./data`; `/data` in the image) |
| `JEFFI_ORIGINS` | extra addresses you open Jeffi from, comma-separated `https://host[:port]` (see "Behind a reverse proxy / tunnel") |
| `AGENT_DEV_FAUX=1` | tests and dev only: the scripted model is the default main model |

The gatekeeper container keeps its own `GK_*` variables (table above; compose sets none): its limits are the security
boundary, so the server cannot raise them.

`jeffi.sqlite`'s schema migrations run automatically at boot.
