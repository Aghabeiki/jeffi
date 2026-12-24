# Changelog

## 1.0.0

First release of Jeffi.

- A web chat on desktop and phone, as a Home Assistant OS add-on or a Docker image.
- Home Assistant tools to read and control the home and to change its configuration, with Undo for configuration changes.
- A guard that asks for approval before changes, enforced in code, with a policy you can tune and a redacted audit log.
- Household roles (admin, member, restricted) with private and shared chats, and sign-in with Home Assistant.
- An Assist conversation agent through the included integration, with approvals handed to your phone.
- Applets: small programs the agent writes, which run after an admin approves and starts them.
- Optional: servers over SSH, MCP servers, a Bitwarden vault, sub-agents, memory, packages, observability sources and a
  remote browser.
- Export and import of all data: one encrypted file with everything an install keeps, which a new, empty install
  takes (Settings → Account).
