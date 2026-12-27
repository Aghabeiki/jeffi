# Privacy and safety

**Where your data is.** Chats, settings and keys are stored on your machine, in the add-on's data folder. Home Assistant
includes that folder in its backups. Keys are **not encrypted** there, so protect your backups.

**What leaves your home.** To answer you, Jeffi sends the conversation to the model provider you chose. That includes
the photos and files you attach, and what it reads for you: names and states of devices, command output, and camera
pictures when you ask for them. Web search is off until you turn it on. Servers, tools and packages you add receive what Jeffi sends them.

**Deleted chats.** Their text is removed from the database file. Notes, the audit log, earlier backups and exports may
still hold parts of it.

**The limits, plainly.**

- Jeffi can act on your home and your machines. Read an approval before you say yes.
- No check catches everything. A guard that reads commands can misjudge one, and an AI model can be wrong or be misled
  by text it reads on a web page or in a tool result.
- An admin can turn on **Available in household chats** for an MCP server. Everyone who can open household chats then
  uses it with the stored login and approves their own calls. It is off by default.
- **A runbook is an instruction to Jeffi.** Read all of it before you approve a save: it is followed later, also when
  its text came from a web page or a log.
- **A message to a phone cannot be called back.** Jeffi asks before each one; read the whole message.
- **Applets are not guarded.** Once you approve an applet's code and start it, its calls run without asking. Read the
  code first.
- **The agent can see what an applet stored** when it tries the applet with a copy of that data, without asking you.
  Secrets that Jeffi knows or recognizes are hidden first, but no such hiding catches everything. What the try shows
  goes into the chat and to your model provider.
- **A deleted applet is kept for 30 days**, with the data people stored in it. **Delete now**, under Recently removed,
  removes it at once.
- **Applets over MQTT** (off by default) have no sign-in of their own. Everyone who can use your MQTT broker can read
  what applets show and return, press their buttons, set their inputs and call them.
- Packages you install run with Jeffi's rights. Install only code you trust.
- **Voice** has no sign-in of its own. Another app on the host network, or any Home Assistant account through its API,
  can pretend to be a speaker. It can then read and control what the room has and is exposed, never locks.
  Anyone in the room, also a voice on the TV, can switch its lights, switches, fans, heating and cooling, humidifiers,
  media players, vacuums and covers without being asked. Expose to Assist only what may be switched that way.
  A garage door or gate that Home Assistant knows only as a switch looks like any other switch: do not expose it.
- The optional remote browser can reach the network of the machine it runs on.
- This is a new project. Keep backups, and give it only the access you are willing to lose control of.

The guard, the vault and the browser are described in detail in [the reference](REFERENCE.md). Found a security
problem? See [SECURITY.md](../SECURITY.md).
