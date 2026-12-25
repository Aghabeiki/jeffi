# Changelog

Versions are `major.minor.patch`: a patch fixes, a minor adds, a major needs you to do something.

## 1.1.0

- Attach photos and text files to a message. Tap a sent picture to see it large and save it.
- Jeffi can draw in the chat: charts, tables and diagrams, with a full view and Save.
- Jeffi's icon shows what the open chat is doing: working, waiting for your answer, done or failed.
- Only simple, known commands run without asking. Unusual or complex ones now ask or are refused, so expect more
  questions. Everyday reads stay silent.
- More passwords and keys are hidden, and reading more files that hold keys now asks first.
- An admin can open an MCP server to household chats (off by default). Members then use the admin's stored login and
  approve their own calls.
- Commands now work on Linux machines whose processor has no helper, such as MIPS access points with OpenWrt. They run
  over plain SSH, with the same approvals. Reading, editing and listing files with Jeffi's own tools, `vault_sudo` and
  MCP servers do not work on such a machine.
- Editing an MCP server no longer loses a key in its address or arguments. If one stopped working after an edit, enter
  the key again.
- The text of deleted chats is now removed from the database file. Jeffi pauses shortly after a delete, longer with a
  large history.
- The image now has the open-source build of the Bitwarden command line program. The one in 1.0.0 also held parts under
  a license that does not allow passing them on.
- The licenses of everything the image ships are in `THIRD_PARTY_NOTICES.md` and linked at the bottom of Settings.
- The Home Assistant integration is 1.1.0 too and needs this version of Jeffi.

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
