# Jeffi (Home Assistant OS add-on)

Runs Jeffi (the web app and the WebSocket API) as a Home Assistant OS add-on on port 7424 by default (container port 7420). The
add-on is the unchanged server image: no Docker API access, no privileged mode. Its data (settings database,
Bitwarden CLI state, browser files) lives in the add-on's `/data`, which Home Assistant includes in its backups.

## Install

1. In Home Assistant open **Settings → Add-ons → Add-on Store → ⋮ → Repositories** (newer versions call add-ons
   "Apps") and add `https://github.com/Aghabeiki/jeffi`.
2. Install **Jeffi** from the store and start it.
3. Open the web UI and save an AI model key, or add your local model, under **Settings → Models**.

Jeffi is not an official Home Assistant project. To build the image yourself or install it as a local add-on, see
[docs/DEVELOPING.md](https://github.com/Aghabeiki/jeffi/blob/main/docs/DEVELOPING.md).

## First start

Start it and click **OPEN WEB UI** (or turn on **Show in sidebar** for a **Jeffi** panel): the UI opens through
Home Assistant Ingress, signed in to Home Assistant, also through a Home Assistant reached over https (for example a
Cloudflare Tunnel). On Home Assistant OS the first Home Assistant owner who opens
Ingress becomes the admin automatically; a standalone Docker install asks you to create the admin account on the first
visit.

Host port 7424 stays published too: open `http://<ha-lan-ip>:7424` directly on the LAN. Remove the port mapping in the add-on's **Network** section to allow Ingress only.
Web Push notifications need the direct address (or a reverse proxy at `/`); inside Ingress they show as unsupported.

Inside Home Assistant the app fills the window. The **Home Assistant** button at the bottom of the app's menu opens Home
Assistant's own menu; **Settings → Appearance → Full screen** turns this off per device. A tap on a phone notification
opens the chat with the waiting approval; this needs Home Assistant 2026.2 or newer.

## Your data

**Settings → Account → All your data** (admin only) exports everything Jeffi keeps as one encrypted file, apart from
installed packages, MCP server programs and diagnostic logs. Copy the export code first: it is shown once, and the file
cannot be opened without it.

On a new Jeffi with no host, applet or chat yet, **Import your data** in the same place takes the file and the code.
Jeffi restarts, and everyone signs in again.

## What you get

- **Home Assistant first.** The add-on declares `homeassistant_api: true`, so it reaches Home Assistant through the
  Supervisor with no token to paste. Chats start from your home: entities, areas, automations, dashboards.
- **Sign-in.** Through the sidebar panel (Supervisor Ingress, internal port `7422`) you are signed in as your Home
  Assistant user with no extra step. Directly on the LAN or as a phone PWA (`http://<ha-lan-ip>:7424`) use
  **Sign in with Home Assistant** (IndieAuth/OAuth2 with PKCE). A local **break-glass admin** account always works.
- **Household roles** (Settings → Household): **Admin** (everything, including the homelab), **Member** (the home,
  within their rooms) and **Restricted** (only the rooms and domains an admin granted; locks and automations are
  separate switches). Chats are **Private** by default; **+ Household** starts a chat everyone can open. Once it
  has messages it stays shared; **Continue in private** in its `⋯` menu makes a private copy to go on in.
- **Six native Home Assistant tools:** `ha_entities`, `ha_history`, `ha_trace`, `ha_control`, `ha_camera_snapshot`
  and `ha_config`. Every `ha_config` change records the state before it, shows a diff, and offers a one-tap
  **Undo** in the chat card. It changes single parts of an automation or dashboard and keeps the rest, and the
  approval card shows what changes.
- **Runbooks.** Ask Jeffi to save a procedure as a runbook. You read the whole text and approve it first. A runbook
  is an instruction Jeffi follows later, so read it.
- **Photos, files and drawings.** Attach photos and text files to a message. Jeffi can draw charts and tables in the
  chat.
- **Voice for room speakers** (Settings → Voice, off by default; Home Assistant 2026.6 or newer). Turn it on, click
  **Add** on *Wyoming Protocol: Jeffi* under Devices & services, then create a voice assistant that uses Jeffi and
  choose it on each speaker. A speaker acts only in its own room, never on locks. It switches lights and other devices
  there without asking. It cannot approve: what needs approval waits for an admin in Jeffi.
- **Optional homelab superpowers** for admins: the SSH guard with approvals, MCP servers (HTTP with bearer/header or
  per-person OAuth sign-in, plus stdio packages installed directly from `npm:`, `pypi:` or `git:`), web search and page
  reading via the built-in `pi-web-access` MCP server, the Bitwarden vault, observability sources, and a remote browser
  behind the gatekeeper (see below). Every admin and household member can connect their own OAuth accounts under
  **Settings → Account → Connected services**.
- **Servers, plainly.** Only simple, known commands run without asking; others ask or are refused. A Linux machine whose
  processor has no helper takes commands over plain SSH.
- **Sharing and deleting.** An admin can open an MCP server to household chats; members then use its stored login.
  Deleting a chat removes its text from the database file, and Jeffi pauses shortly while it does.

## Applets

An applet is a small program that Jeffi writes for you and that then runs on its own: on a schedule, when something
changes, or when you press its button. Use it for what an automation cannot do, such as showing data from a web app or
writing a morning brief. For a simple rule, use an automation.

1. An admin asks for it in chat. Jeffi may try the draft with made-up answers first; nothing is sent.
2. The admin reads the code and approves it. Read it: nothing asks again while it runs.
3. The admin starts it under **Applets** in the sidebar, and can stop it there at any time.

A deleted or rejected applet stays for 30 days under **Recently removed** on the same page, where an admin can restore
it or delete it now.

To see applets as devices in Home Assistant, set up MQTT there and turn on **Show applets in Home Assistant (MQTT)**
in Settings → Home Assistant. Everyone who can use your MQTT broker can then read and control them. Turn it off before
you uninstall Jeffi. In Jeffi, other people in your home see only what an applet has for them. Keys and passwords go in **Settings → Applet secrets**, never in chat.

Everything else is in the [Applets section of the reference](https://github.com/Aghabeiki/jeffi/blob/main/docs/REFERENCE.md#applets).

## Claude Code inside the add-on (optional)

**Settings → Terminal** in the web UI is a persistent runtime shell in the add-on's `/data` environment: its
quick-action buttons install the Claude Code CLI and run `claude auth login` (click the printed OAuth URL, then paste
the code back — no `docker exec` and no turning off Home Assistant Protection Mode). A package awaiting its login
(`pi-claude-code`) shows a **Log in via terminal** button in **Settings → Packages**.

`/data/npm/bin` is on the add-on's `PATH` and `CLAUDE_CONFIG_DIR=/data/claude`, so a Claude Code CLI installed into
`/data/npm` and its login survive restarts, updates and Home Assistant backups (`/data/npm`, `/data/claude` and
`/data/home` persist across updates). The equivalent from the host is:

```sh
docker exec -it -u node addon_<slug> npm install --prefix /data/npm -g @anthropic-ai/claude-code
docker exec -it -u node addon_<slug> claude auth login
```

## Configuration

The add-on's **Configuration** tab has one option:

- `origins`: extra exact origins allowed to open the UI and WebSocket (for example the `https://` address of a
  reverse proxy in front of the add-on). Each entry is `https://host[:port]`; plain `http://` only for loopback or
  private IPs, `.local` names and single-label hosts. They are merged with `JEFFI_ORIGINS` and the origins set in
  Settings. Restart the add-on after changing them.

Everything else (model keys, web search provider, MCP servers and OAuth services, SSH hosts, vault) is set in
the web UI and stored in `/data/jeffi.sqlite` (owner-only mode `0600`, write-only and redacted — not encrypted). Stdio MCP
servers run in isolated child environments (`inheritEnv: false`, never inheriting `SUPERVISOR_TOKEN`) with their own
`0700` config folders under `/data/mcp/config/<name>`.

## Optional: remote browser

The add-on cannot start containers, so the browser tool runs on another Docker host behind an SSH-only gatekeeper:

- **Docker Swarm (GitOps, e.g. Arcane)**:
  1. In **Settings → Browser**, choose **Remote gatekeeper (SSH)** and copy Jeffi's public key.
  2. Once on the Swarm node (a release has `linux/amd64` and `linux/arm64` images):

     ```sh
     docker node update --label-add jeffi.browser=true <node-hostname>
     printf '%s\n' '<jeffi-public-key>' | docker secret create jeffi_gatekeeper_authorized_key -
     ```

  3. Point your GitOps Swarm sync at `deploy/remote-browser/swarm-stack.yml` on branch `stable`. It moves to a
     release once its images are published; on `main` a sync could ask for images that are not there yet.
  4. Copy `[gatekeeper-ssh] host-key: ssh-ed25519 ...` from `gatekeeper-ssh` logs and enter the host, port `2225`, user
     `gatekeeper` and host key in **Settings → Browser**.

- **Standalone Docker Compose**:
  1. On that host, build `docker/browser/build.sh`, `gatekeeper/build.sh image` and `docker/gatekeeper-ssh/build.sh`
     (or pull the prebuilt `ghcr.io/aghabeiki/jeffi/{gatekeeper,gatekeeper-ssh,browser}` images, tagged with Jeffi's version).
  2. Run `AUTHORIZED_KEY="<jeffi-public-key>" GK_SSH_BIND=<address reachable from Home Assistant>
     docker compose -f deploy/remote-browser/docker-compose.yml up -d`.
  3. Paste the `[gatekeeper-ssh] host-key: ...` line from `docker compose -f deploy/remote-browser/docker-compose.yml
     logs gatekeeper-ssh` and the host, port (`GK_SSH_PORT`, default 2224) and user `gatekeeper` into **Settings → Browser**.

The remote browser has a normal, open network on that Docker host: pages it opens can reach that host's LAN (devices,
routers, admin UIs) like any machine there, and WebSockets and WebRTC work. There is no
address filter. The containers run on an ordinary Docker bridge (`jeffi-browser-net`,
containers cannot reach each other, no IPv6). Use the images of Jeffi's own version and upgrade the server, the gatekeeper and
`gatekeeper-ssh` together; an image or gatekeeper that does not match is refused or reported with a message saying so.
