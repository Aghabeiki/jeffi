---
name: jeffi-setup
description: "How to configure and extend Jeffi itself: Assist voice integration, Household roles and room permissions, mobile notifications, direct LAN/PWA sign-in, Models and Claude Code login, SSH hosts, Vault, MCP servers, Observability, and Remote Browser."
---

# Setting up and extending Jeffi

Use this when the owner asks how to set up, configure or extend Jeffi itself. Every step below is something the
owner does in the web UI (**Settings → …**) or on their Home Assistant; you explain it, and only change files or hosts
the owner asks you to (read-only first, and ask before changing anything).

## Ports

- `:7422` is the Supervisor Ingress port inside the add-on: the sidebar panel, signed in as the Home Assistant user.
- `:7424` is the add-on's host port; it maps to `:7420` inside the container (the server: web UI, WebSocket API).
  Direct LAN use, the phone PWA and the Assist integration use `:7424`.

## Direct LAN and PWA sign-in

1. Open `http://<ha-lan-ip>:7424` and choose **Sign in with Home Assistant** (OAuth2 with PKCE), or use the local
   break-glass admin account. Through the sidebar panel (Ingress) no sign-in step is needed.
2. If the browser says the origin is not allowed, add it in the add-on's **Configuration → origins** (exact
   `https://host[:port]`), then restart the add-on.
3. Add to the home screen for the PWA. Web Push needs the direct address (or a reverse proxy at `/`); inside Ingress it is unsupported.

## Home Assistant integration (applet devices and Assist voice)

The integration gives the applets their devices in Home Assistant, and is also the voice conversation agent.

1. In **Settings → Home Assistant**, create the integration token (the integration and voice Assist use it; turn Assist on for voice). Check that Home Assistant shows connected.
2. Copy EVERY file of the integration folder `custom_components/jeffi`, keeping its `translations/` subfolder, to
   `/config/custom_components/jeffi` on the Home Assistant machine; with a file missing, the integration may not
   load at all. The one exception is `brand/`: it holds only pictures, which `skill_read` cannot carry, so leave it out
   when you copy this way. The folder ships next to this runbook (also in the repository under `deploy/ha-custom-component`).
   `skill_read` of this skill without `file` ends with "Other files in this skill:", which names them all; read each
   with `skill_read` and that name as `file`. Over SSH, write them with a heredoc or `scp`; ask first.
3. Restart Home Assistant, then **Settings → Devices & services → Add integration → Jeffi**. Enter the URL
   (`http://homeassistant.local:7424`, or `http://local-jeffi:7420` from inside the add-on network) and the integration token.
   Errors: `invalid_auth` is a wrong token, `ha_disabled` means Home Assistant is off in Settings, `version_mismatch`
   means the add-on is older than 1.0.0, `cannot_connect` is the URL.
4. **Settings → Voice assistants**: pick Jeffi as the conversation agent for the voice assistant. Satellites then
   run scoped to their own room.
5. Requests that need approval go to the person's phone as an actionable `notify.mobile_app_*` notification (Voice → Phone).

## Household roles and room permissions

**Settings → Household** lists the people who signed in through Home Assistant.
- **Admin**: everything, including the homelab. **Member**: the home, within the rooms picked. **Restricted**: only the
  rooms and domains an admin granted; locks and automations are separate switches.
- Set default rooms, adjust each person, choose the phone (mobile app) that gets notifications, disable accounts, then **Save**.
  The sole active admin cannot be disabled or demoted.
- Chats are Private by default; **+ Household** starts a chat everyone can open.

## Mobile notifications

**Settings → Notifications**: register push devices (needs the direct `:7424` address) and optionally an outbound URL.
For Assist approvals, set the person's phone in **Settings → Household**.

## Models and Claude Code login

- **Settings → Models**: add a provider key, pick the model. The summary shows "set up" until a model is ready.
- Claude Code subscription: **Settings → Packages** shows `pi-claude-code` awaiting login with a **Log in via terminal**
  button. **Settings → Terminal** is a persistent shell (in `/data`): use its quick actions to install the Claude Code CLI
  and run `claude auth login`, open the printed URL, paste the code back. The login survives restarts and updates.

## Homelab (admins)

- **Settings → Hosts**: name, address, SSH user, port and tier (prod, staging, lab). Jeffi uses its own key or vault
  keys; the first contact to a host shows an approval card with the host key fingerprint. Any `user@address` also works.
- **Settings → Vault**: Bitwarden-backed vault (server URL, API key, master password, two-step if enabled). Unlock it
  to let Jeffi use SSH keys and sudo passwords by item name; it never shows secrets in chat.
- **Settings → MCP servers**: add a server (URL or command) and its tools appear via `tool_search` as `mcp__*`. An
  inventory/CMDB MCP server gives host addresses.
- **Settings → Observability**: connect up to three sources (metrics, logs, monitors) for `metrics_*`, `logs_query`, `monitor_status`.
- **Settings → Safety → Policy** controls which actions ask for approval (3 presets: Balanced, Cautious, Strict).

## Remote Browser

The add-on cannot start containers, so the browser runs on another Docker host behind an SSH-only gatekeeper.
1. **Settings → Browser**: choose **Remote gatekeeper (SSH)** and copy Jeffi's public key.
2. Swarm: `docker node update --label-add jeffi.browser=true <node>`, create the secret
   `printf '%s\n' '<public-key>' | docker secret create jeffi_gatekeeper_authorized_key -`, deploy
   `deploy/remote-browser/swarm-stack.yml` (publishes port `2225`). Compose: `deploy/remote-browser/docker-compose.yml`
   with `AUTHORIZED_KEY` and `GK_SSH_BIND` (default port 2224).
3. Copy the `[gatekeeper-ssh] host-key: ssh-ed25519 ...` line from the gatekeeper-ssh logs; enter host, port, user
   `gatekeeper` and host key in **Settings → Browser**, then enable it.
4. Restrict the port to a private network or VPN with the host firewall.

## Other

- **Settings → System prompt**, **Sub-agents** and **Runbooks** extend how the agent behaves; **Appearance** sets theme and text size on this device.
