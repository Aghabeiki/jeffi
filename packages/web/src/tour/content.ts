/**
 * Words of the guided tour and the "Get started" checklist, in one place so they are easy to edit.
 *
 * Tour steps: `targets` are CSS selectors tried in order; the first one present on screen is spotlighted. When none
 * is (no approval pending, no approval waiting, …) the card is shown in the middle of the screen instead.
 * `sidebar: true` opens the sidebar first (the drawer on a phone). Keep `body` to one or two plain sentences; `details`
 * are optional short extra lines.
 *
 * Numbers below (60 min, 15 min, 30 min, tier behaviour) are the server's defaults; Settings → Policy and General can change them.
 */

export interface TourStep {
	id: string;
	title: string;
	body: string;
	details?: readonly string[];
	targets: readonly string[];
	sidebar?: boolean;
}

export const TOUR_STEPS: readonly TourStep[] = [
	{
		id: "chat",
		title: "Chat with your ops agent",
		body: "Ask in plain words, like “why is the API slow?”. The agent can investigate (read logs, check disks and services), fix things once you approve each change, and keep watching your machines for you.",
		targets: ["[data-tour=composer]"],
	},
	{
		id: "hosts",
		title: "Hosts",
		body: "A host is a machine the agent can SSH into and run commands on. The list starts empty: add one in Settings → Hosts, or ask in chat and approve the agent's card, confirming its host key (SSH fingerprint) either way.",
		details: [
			"Each host has a tier. prod and staging: every change asks you first. lab: routine changes run without asking.",
			"On every tier reading is allowed and risky commands (deleting, rebooting) always ask. New hosts are prod unless you say otherwise.",
			"Hosts are stored by Jeffi, not in a config file: tap a host (or Hosts in the menu) to edit its address, user, tier or identity, or remove it.",
		],
		targets: ["[data-tour=hosts]"],
		sidebar: true,
	},
	{
		id: "approvals",
		title: "Approval cards",
		body: "Before the agent changes anything it stops and shows a card with the exact command. Press Yes to run it, or No and add a note telling the agent what to do instead.",
		details: [
			"“Don't ask again” lets the same kind of call run for 60 minutes, and ends early after 15 minutes without you. It is never offered for risky commands or vault secrets.",
			"A card nobody answers expires after 30 minutes and nothing runs.",
		],
		targets: [".approval-active"],
	},
	{
		id: "vault",
		title: "Vault",
		body: "Keep SSH keys and passwords in your Bitwarden vault: the agent can use them, but the AI model never sees them. Turn it on in Settings → Vault, and unlock it after each restart.",
		details: ["Once the vault is set up its lock state shows in the menu, above Settings."],
		targets: ["[data-tour=vault]", "[data-tour=settings]"],
		sidebar: true,
	},
	{
		id: "settings",
		title: "Settings: everything else",
		body: "The Settings button at the bottom of the menu opens one dialog with every setting, in groups: Home, Agent, Safety, Homelab and You. Each setting applies the moment you save, with no restart, and is kept in Jeffi's own database.",
		details: [
			"Agent: General (name, step limit, approval timeout), Models (pick the AI model, or add your own endpoint), System prompt, Sub-agents and Runbooks (your own specialist roles and procedures).",
			"Home: Home Assistant and Household. Homelab: Hosts, MCP servers (extra tools such as your inventory or CMDB), the Vault, Web search, Browser and Notifications.",
		],
		targets: ["[data-tour=settings]"],
		sidebar: true,
	},
	{
		id: "policy",
		title: "Policy",
		body: "Settings → Policy decides what the agent may do on its own, what asks you first and what is refused, per host tier, plus the class of each MCP tool; changes apply to the next call. The safety floors stay locked: secrets are never touched and unattended runs never change anything.",
		details: ["MCP tools get a class here: read (only looks), write (changes something, asks first) or destructive (hard to undo, always asks)."],
		targets: ["[data-tour=settings]"],
		sidebar: true,
	},
	{
		id: "account",
		title: "Account, backup and appearance",
		body: "The first person to open Jeffi creates the admin account; after that you log in with it. Settings → Account changes the password and exports every setting as one file (no secrets) that you can import into a fresh Jeffi; Settings → Appearance picks the theme.",
		details: ["Locked out? Run reset-admin on the server (README)."],
		targets: ["[data-tour=settings]"],
		sidebar: true,
	},
	{
		id: "chat-menu",
		title: "Chat menu",
		body: "Each chat has a ⋯ menu: Rename it, or Archive it to tidy the list. Archived chats are kept, and you can restore them any time.",
		details: ["Replay this tour any time with /tour, or from Get started in the sidebar."],
		targets: ["[data-tour=conv-menu]"],
		sidebar: true,
	},
];

export type ChecklistId = "model" | "mcp" | "vault" | "hosts" | "notifications";

export interface ChecklistCopy {
	title: string;
	/** Shown while not done. */
	todo: string;
	/** Shown when done. */
	done: string;
	/** The "do this" button. */
	action: string;
}

export const CHECKLIST_COPY: Record<ChecklistId, ChecklistCopy> = {
	model: {
		title: "Pick a model",
		todo: "No model is set up yet, so messages can't be answered.",
		done: "A model is ready.",
		action: "Open Models",
	},
	mcp: {
		title: "Connect an MCP server",
		todo: "Optional: connect your inventory or other tools.",
		done: "An MCP server is connected.",
		action: "Open MCP servers",
	},
	vault: {
		title: "Set up the vault",
		todo: "Keep SSH keys and passwords in Bitwarden, out of the model's sight.",
		done: "The vault is set up and unlocked.",
		action: "Open Vault",
	},
	hosts: {
		title: "Add a host",
		todo: "Name machines in Settings → Hosts, or just ask in chat with an address, e.g. “run uptime on ops@10.0.0.5”, and approve its host key once.",
		done: "At least one host is in the inventory.",
		action: "Show hosts",
	},
	notifications: {
		title: "Turn on notifications",
		todo: "Get approvals and alerts on this device (Settings → Notifications).",
		done: "Notifications are on for this device.",
		action: "Open Notifications",
	},
};

/** Extra lines for states between "to do" and "done". */
export const CHECKLIST_STATE_TEXT = {
	vaultLocked: "Set up, but locked: unlock it so the agent can use it (needed after every restart).",
	vaultUnlock: "Unlock",
	pushUnavailable: "Not available in this browser.",
	pushDenied: "Blocked in this browser's settings.",
	pushNeedsInstall: "Add Jeffi to the home screen first, then turn them on there.",
} as const;

export const GET_STARTED = {
	title: "Get started",
	allDone: "All set. You can come back here any time from Get started in the sidebar.",
	takeTour: "Take the tour",
	hide: "Hide",
} as const;
