# Changelog

Versions are `major.minor.patch`: a patch fixes, a minor adds, a major needs you to do something.

## 2.5.1

- An applet's AI step now fails with the reason when the answer is cut off or empty, or the request is too large for the model.
- With no thinking level chosen, applets no longer switch the model's thinking off.
- The thinking menu now offers "max" for models that have it.
- Custom endpoints offer only the levels the server reports (OpenRouter style and llama.cpp). Connect each endpoint once more so that Jeffi reads them.
- You can type a custom model's thinking levels yourself, under its limits.
- On a custom endpoint whose model can switch thinking off, a chat with no level chosen now switches it off.
- A saved level a model no longer offers is shown as such, and you can clear it.
- A settings import now checks the limits of custom models.
- Summaries of long chats no longer fail because the model's thinking used up their room.
- Chats on models with a small context window are no longer summarized over and over.
- Models under 32,000 tokens of context are marked as too small for chats, and a chat on one is no longer summarized during a run.
- For idle chats, "At least % full" now counts only the room beside the prompt and tools.
- Updated the Pi libraries, the Bitwarden CLI and the base of the `gatekeeper-ssh` image.
- A run that ends without an answer now says why in plain words, and a stop no longer looks like an error.

## 2.5.0

- Jeffi can try any saved version of an applet, not only a draft, and says which one ran.
- A try can start from a copy of what the applet stored, with known secrets hidden. The real data is not changed.
- Jeffi can change parts of an applet instead of writing it again. Saving what is saved already makes no new draft.
- Every run of a try now shows its result, also in a long list of runs.
- Jeffi can send a notification to a phone, so you can test one. It asks you before each message.
- Closing the browser through the gatekeeper is done only when the browser is really gone.
- Locks, alarms and garage doors are asked about each time, however the call is written.

## 2.4.0

- The images for the browser (`gatekeeper`, `gatekeeper-ssh`, `browser`) now also have the version as their tag, and the
  Swarm files name it. An update shows, and from 2.4.0 on you can go back to an older version. The tag `1` stays the
  newest.
- If you sync the Swarm file from this repository, change the branch from `main` to `stable`. It moves to a release only
  once its images are published.
- Applet runs have limits on what they keep and hand over, and on format checks, so Jeffi stays responsive.
- Tool search loads the tools you name first, and shows the first sentence of each description.
- Jeffi can try an applet draft with made-up answers before you approve it, to find mistakes. Nothing leaves Jeffi, and
  a try runs apart from the rest of Jeffi.
- In applet runs, secrets are hidden in a whole text before it is cut.

## 2.3.0

- Changing an automation, script, scene or dashboard no longer loses what Jeffi could not see. A long dashboard or a
  hidden password stays as it is: Jeffi changes only the parts it means to.
- The approval card shows what changes, before and after. Removals come first, and a long list says how much there is
  to read. A change of more than 50 places is refused, so nothing is approved that the card does not show.
- Secrets are hidden more thoroughly: in lists, under plural names, and in every part of a Home Assistant item.
- Many edits of a large dashboard no longer hold up Jeffi while the approval card is made.
- MCP results saved before the update are removed once.
- Jeffi can list your dashboards and create an empty one.
- Items defined in YAML are now refused with the reason, instead of being created a second time.
- A long MCP result can now be read to the end, also when it is one very long line. Before, parts were lost while the
  agent was told it had read everything.
- Tool search finds the right server: name an MCP server and its tools are found first. If that server is not connected,
  switched off or needs a sign-in, the answer says so. It loads 5 tools at a time instead of 8.
- MCP tools whose description starts with an empty line no longer look blank in search.
- A deleted applet, or one rejected before any approval, now stays for 30 days under **Recently removed** on the Applets
  page. Restore it there, or delete it now. The agent can see what was removed.
- Applets know the local time: `ctx.local` and `tools.time.local(at)`, with summer time handled.
- The agent sees the names of what an applet stored, which were hidden before. The same now for follow-ups, buttons
  and inputs.
- Jeffi can save a runbook when you ask for one. You read the whole text and approve it first.
- The approval card no longer marks the joiners that Persian and Indic words are spelled with.
- Numbers of AI tokens, such as `dailyAiTokens`, are no longer hidden as secrets.
- Fewer wrong "similar entry" hints when Jeffi saves a memory.
- A chat no longer stops following new messages by itself while it is still loading.
- A browser on another machine starts and stops reliably when that machine is slow. For this, update the
  `gatekeeper-ssh` image there too.

## 2.2.0

- **Continue in private** in the ⋯ menu of a household chat makes a private copy for you to go on in. The household chat
  stays as it is. Messages other people wrote keep their name, and the agent treats them as background, not as requests.

## 2.1.0

- A tool's output now takes at most a few rows in the chat, also when it is one very long line. Click to see all of it;
  **collapse** stays in reach while you read, and brings you back to the call.
- On a phone, a long command above its output is cut to three rows. Tap it to see all of it.
- Tables in an answer have a **Copy** button. They paste as a real table into a document or spreadsheet, and as Markdown
  elsewhere.
- Opening an output while the answer is still being written no longer makes the chat jump to the end.

## 2.0.0

### If you use the Jeffi integration

The integration is gone. Do this in order:

1. In Home Assistant, remove the Jeffi integration under **Settings → Devices & services**.
2. Delete the folder `config/custom_components/jeffi`.
3. Restart Home Assistant.
4. Update Jeffi.
5. If you want applets in Home Assistant, set up MQTT there and turn them on in Jeffi's **Settings → Home Assistant**.
   If you want voice, turn it on in **Settings → Voice**.
6. Set device and entity names, changed entity ids and rooms again. In automations, choose the device again where you
   picked a Jeffi device. Change automations that call `jeffi.run_applet` or `jeffi.get_applet_result` to the MQTT call
   in the reference, and ones that listen for the event `jeffi_applet_finished` to the topic `jeffi/<id>/finished`.

### Changes

- Applets now show in Home Assistant over MQTT. This needs Home Assistant's MQTT integration and is off until you turn
  it on. Everyone on the broker can then read and control them. Applets that wait for another applet go on working.
- Voice for room speakers now uses Home Assistant's own Wyoming integration. It is off until you turn it on, and needs
  the Home Assistant app and Home Assistant 2026.6 or newer.
- Voice on a phone and in the Docker image is gone. Old "Voice Assist" chats stay in the list.
- A speaker now switches lights and other devices in its own room without asking, never locks, alarms or garage doors.
- Voice no longer shows cameras, history or traces of what is not exposed to Assist.
- A speaker can't approve. What needs approval waits for an admin; the person who spoke is no longer asked on
  their phone.
- Signing in through Home Assistant on the direct port now works on new installs, where Home Assistant uses port 80.
- Coming back to an open page in Home Assistant no longer shows an error right away.
- A call you denied, or whose question expired, no longer runs when the rules became looser while it waited.
- On machines reached over plain SSH, a command's output no longer sometimes ends with a stray "Killed" line.
- Safety rules saved with a class that no longer exists are cleaned up at the start, so your own rules apply again.
  A tool that had that class now asks.
- When saved safety rules can't be read, Jeffi no longer falls back to the defaults. It asks before every change, offers
  no "don't ask again", and unattended runs only read.
- Admins now see a banner when any saved settings can't be read. The settings page says what is wrong, and saving it
  replaces the old values. Nothing else overwrites them.
- Diagnostic logs now say more about warnings and errors: a fixed code, and the class and place of the error.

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
