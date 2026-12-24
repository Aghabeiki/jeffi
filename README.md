# Jeffi

One agent for your home and the servers behind it, that asks before it acts.

Jeffi is a chat on your phone or computer that can read and control [Home Assistant](https://www.home-assistant.io/),
and, if you want, look after the machines in your homelab over SSH. It runs on your own hardware, as a Home Assistant OS
add-on or as a Docker image, with the AI model you choose.

Jeffi is a new project. It is **not** an official Home Assistant project and is not endorsed by it.

![Jeffi waits for a yes or a no before it unlocks the front door](docs/images/approval.png)

## What makes it different

- **Approvals are enforced by code, not by a prompt.** Every tool call of the agent passes a guard before it runs. With
  the default policy, reading runs at once and a change to your home or to a production server waits for your answer.
  You can answer "don't ask again for a while". Calls made directly to locks, alarms and garage, door and gate covers
  are still asked about every time; a scene, script or group that moves one is covered by your answer. An admin can
  tune the policy.
- **Roles for each person at home.** Admins can do everything. Members control the home, in the rooms you pick.
  Restricted accounts see only the rooms and kinds of device you allow. Chats are private unless shared.
- **Undo.** A change the agent makes to automations, scripts, scenes, entity settings or dashboards shows what changed
  and has a one-tap Undo. Switching a device or running a command on a server has no Undo.

## What it can do

- Answer questions about your home, control devices, and write and fix automations.
- Work as an Assist voice agent, and send an approval asked by voice to your phone.
- Write small programs for you ("applets") that run on a schedule or on an event, after you approve their code.
- Check and repair servers over SSH, use MCP servers you add, a Bitwarden vault and a remote browser. All optional.

## Pictures

All made with invented data.

| Household roles | An applet |
|---|---|
| ![Settings for the people at home, with rooms per person](docs/images/household.png) | ![A morning brief applet with its steps and its last run](docs/images/applet.png) |

| On a phone | A shared chat, full screen |
|---|---|
| <img src="docs/images/phone.png" alt="The front door approval on a phone" width="260"> | ![A chat shared by two people at home](docs/images/full-screen.png) |

If you add servers, a command that changes one waits for your answer too:

![A database command on a production server waits for a yes or a no](docs/images/server-approval.png)

## What you need

- Home Assistant OS on a 64-bit machine (`amd64` or `aarch64`). For notifications about approvals you need Home
  Assistant 2026.2 or newer.
- A key for an AI model provider, or a local model with a compatible API. A provider may charge you for use.

Without Home Assistant OS you can run it with Docker; see [the reference](docs/REFERENCE.md#with-docker-the-production-shape).

## Install

1. In Home Assistant open **Settings → Add-ons → Add-on Store → ⋮ → Repositories** (newer versions call add-ons
   "Apps") and add `https://github.com/Aghabeiki/jeffi`.
2. Install **Jeffi** and start it.
3. Click **Open web UI**. The first Home Assistant owner who opens it becomes the admin.
4. Under **Settings → Models**, save your model key or add your local model. Then just ask.

The add-on page, [jeffi/DOCS.md](jeffi/DOCS.md), covers the sidebar panel, phone access and options. For voice, ask
Jeffi to set up its Home Assistant integration.

With Docker, the first person who opens Jeffi creates the admin account, so do that right after the first start. Locked
out? Run `node packages/server/src/main.ts reset-admin` where Jeffi runs ([details](docs/REFERENCE.md#locked-out-reset-admin)).

## Privacy and safety

**Where your data is.** Chats, settings and keys are stored on your machine, in the add-on's data folder. Home Assistant
includes that folder in its backups. Keys are **not encrypted** there, so protect your backups.

**What leaves your home.** To answer you, Jeffi sends the conversation to the model provider you chose. That includes
what it reads for you: names and states of devices, command output, and camera pictures when you ask for them. Web
search is off until you turn it on. Servers, tools and packages you add receive what Jeffi sends them.

**The limits, plainly.**

- Jeffi can act on your home and your machines. Read an approval before you say yes.
- No check catches everything. A guard that reads commands can misjudge one, and an AI model can be wrong or be misled
  by text it reads on a web page or in a tool result.
- **Applets are not guarded.** Once you approve an applet's code and start it, its calls run without asking. Read the
  code first.
- Packages you install run with Jeffi's rights. Install only code you trust.
- The optional remote browser can reach the network of the machine it runs on.
- This is a new project. Keep backups, and give it only the access you are willing to lose control of.

The guard, the vault and the browser are described in detail in [the reference](docs/REFERENCE.md). Found a security
problem? See [SECURITY.md](SECURITY.md).

## More

- [Reference](docs/REFERENCE.md): every part and setting.
- [Developing](docs/DEVELOPING.md): build, test and release.
- [Contributing](CONTRIBUTING.md) and [changelog](CHANGELOG.md).

License: [Apache-2.0](LICENSE).
