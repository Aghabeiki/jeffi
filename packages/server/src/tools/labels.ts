/**
 * Guard classes for the server's own non-host tools. In production they are locked rows of the policy's tools table
 * (src/config/policy.ts): compiled ahead of the owner's entries, so no exact name or glob in Settings → Policy changes
 * them (labelling `vault_add` read would let it run unattended). Without these the guard would
 * class each of them `unknown` (ask interactive, deny unattended).
 *
 * None of these tools takes a `host` argument the gate would resolve to a tier: memory tools name the host `subject`
 * (notes' `subjects[0]`) or `hosts` (incidents), so a write to the agent's own data never resolves a host tier.
 *
 * Risk of `read` labels on MCP tools (Settings → Policy → Tools, `mcp__<server>__<tool>: read`): a `read` label lets the
 * tool run without asking, including in unattended runs, and the guard cannot see where an MCP
 * server sends its arguments. A tool that is "read" for the server's data can still carry text out (a search query, an
 * issue lookup by an attacker-chosen string, a URL to fetch). Label an MCP tool `read` only when its server talks to
 * nothing outside the owner's control (or the owner accepts unattended queries to it, such as the built-in `web_access`
 * server when a search provider is chosen); otherwise leave it unlabelled (asks interactive, denied unattended).
 */
import type { CommandClass } from "@jeffi/shared/protocol";

export const DEFAULT_TOOL_LABELS: Readonly<Record<string, CommandClass>> = {
	// Delegation itself changes nothing; the child's own calls go through the guard.
	subagent: "read",
	tool_search: "read",
	// Reads back a saved full MCP result (only files the server itself saved under <data>/outputs/mcp).
	mcp_output_read: "read",
	// General memory (src/memory/memory-store.ts): the agent's own data, never a host — host notes (`memory_save`
	// with kind "note") and incidents are memory entries too. Secrets are refused, and unattended runs write unverified
	// entries only; memory_forget only archives (the owner can restore it).
	memory_search: "read",
	memory_save: "read",
	memory_forget: "read",
	skill_read: "read",
	// Writes a standing instruction to the agent: always asked, only of an admin's own chat (guard/actor.ts).
	runbook_save: "destructive",
	incident_record: "read",
	// Applets (src/applets/tools.ts): a draft changes nothing until an admin approves it in the app; the rest read, and
	// a try runs a version with made-up surroundings (src/applets/trial.ts), so nothing is sent or changed.
	applet_draft: "read",
	applet_edit: "read",
	applet_try: "read",
	applet_list: "read",
	applet_read: "read",
	applet_runs: "read",
	// Reads the calling primary chat's own episodes (scoped to the conversation and its owner by the tool itself; the
	// actor sandbox allows it only in a person's private chat: guard/actor.ts).
	episode_recall: "read",
	// Shows a drawing in the chat (src/tools/show.ts): nothing runs, nothing is sent.
	show: "read",
	// Vault (src/vault): names and field names only.
	vault_list: "read",
	// Store a secret: write with no host ⇒ the strictest tier ⇒ asks. The gate also forces a per-use approval.
	vault_add: "write",
	vault_ssh_new: "write",
	// Runs a command with secrets; the gate also classifies its command as `bash` on the host and keeps the stricter
	// verdict, so a label can never lift a stricter command.
	vault_run: "dynamic",
	// sudo with a vault password: the gate also classifies its command as `bash` and asks per use.
	vault_sudo: "dynamic",
	// Browser (src/browser): the tool itself reads; each action is also judged as `browser.<action>` (src/browser/labels.ts:
	// click/type/press/select/upload/eval/dialog/fill_* are write and ask once per page origin, fills per use).
	browser: "read",
};
