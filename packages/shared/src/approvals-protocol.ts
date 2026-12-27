/** Approvals: a pending request for a risky call, the first-contact details, standing grants and the review queue. */
import type { CommandClass, GuardVerdict, HostKeyInfo, Json, TargetTier } from "./protocol.ts";
import type { VaultApproval } from "./vault-protocol.ts";

export type ApprovalDecision = "allow_once" | "allow_conversation" | "deny";

/** How a token of a formatted shell command is coloured (the card maps each kind to a `--ansi-*` or text token). */
export type ShellTokenKind = "program" | "option" | "string" | "path" | "operator" | "expansion" | "plain";

/** A piece of one line; the texts of a line, joined, are the line (separating spaces and indentation are inside them). */
export interface ShellToken {
	text: string;
	kind: ShellTokenKind;
}

/** A shell command laid out for people: one simple command per line, `|` `&&` `||` `;` opening continuation lines. Redacted. */
export interface FormattedShell {
	lines: ShellToken[][];
}

export interface ApprovalRequest {
	/** Opaque; echo it in the `approve` frame. */
	id: string;
	conversationId: string;
	callId: string;
	tool: string;
	host?: string;
	tier?: TargetTier;
	/** What will run, already redacted: the command line, or `path` for file tools. */
	summary: string;
	/** `summary` laid out as lines and tokens, for bash, vault_run and vault_sudo (the web shows it in place of the plain text when it has several lines). */
	formatted?: FormattedShell;
	/**
	 * Home Assistant calls (`ha_control`, `ha_config`) only, fixed when the server first asked; absent on older requests.
	 * The card then shows the whole call from `arguments`, not the shortened `summary`.
	 */
	home?: HomeApproval;
	/** What the call changes, made by the server from what is there now; redacted and bounded. */
	changes?: ApprovalChange[];
	/** A long text in `changes` had to be shortened. */
	changesCut?: boolean;
	/** Full arguments for the detail view, redacted. */
	arguments: Json;
	verdict: GuardVerdict;
	createdAt: number;
	expiresAt: number;
	requestedBy?: number;
	/** Set when a subagent asks: its role and the conversation that delegated to it. */
	subagent?: { role: string; parentConversationId: string };
	/** Set when the call uses a vault secret: what, and whether only `allow_once`/`deny` apply. */
	vault?: VaultApproval;
	/**
	 * Which SSH identity the call will run with, set when the host has two (the server's own key as the observer, and a vault key) or
	 * for vault_run. `privileged`: the vault key, usually a more powerful user; `observer`: the everyday on-disk key.
	 */
	identity?: { kind: "observer" | "privileged"; user?: string; item?: string };
	/**
	 * Whether "don't ask again" (`allow_conversation`) is offered: for `minutes` (ending earlier when the owner is idle in
	 * the conversation), or `run`: only for the rest of this run (privileged-identity calls).
	 * Absent: not offered (destructive calls, per-use vault secrets); `allow_conversation` is then treated as once.
	 */
	grant?: {
		minutes: number;
		scope: "timed" | "run";
		/** It also ends after this many minutes without the owner's activity in the conversation (policy grants.idleMinutes). */
		idleMinutes?: number;
	};
	/**
	 * A `browser` call that acts on a page: the action, the page origin it acts on (a standing approval then covers
	 * interacting with that origin), and the element it targets (`e42 button "Delete"`), as far as known.
	 */
	browser?: { action: string; origin: string; target?: string };
	/**
	 * First contact with a direct target (`user@address[:port]` not yet known): the host key(s) it presented (unless that
	 * address already has a trusted key) and the credentials the server will try. Approving confirms the key, lets the server
	 * remember the credential that works, and runs the call. Never a standing approval.
	 */
	firstContact?: FirstContactApproval;
}

/** One changed place: where it is, what was there (absent: nothing) and what comes there (absent: it goes). */
export interface ApprovalChange {
	where: string;
	before?: string;
	after?: string;
	/** Shown for completeness: it stays as it is. */
	unchanged?: true;
}

/** A Home Assistant call in words. */
export interface HomeApproval {
	/**
	 * What will happen, made by the server from the arguments the guard judged and Home Assistant's own names; redacted.
	 * Absent when the server does not understand every part of the call.
	 */
	line?: string;
	/** Why the call is asked about every time: it can reach a lock, alarm or door (`security`), it deletes (`delete`), or it messages a phone (`message`). */
	always?: "security" | "delete" | "message";
}

/** One credential the server may log in with: never a secret, only what it is and where it is kept. */
export interface CredentialChoice {
	/** `agent-key`, `vault-key:<item id>` or `vault-password:<item id>`. */
	id: string;
	/** For people: "Jeffi's own SSH key", "vault SSH key \"web-1\"", "vault password \"web-1 root\" (user root)". */
	label: string;
}

/** What a first-contact approval shows. */
export interface FirstContactApproval {
	/** user@address:port, as the call will use it. */
	target: string;
	user: string;
	address: string;
	port: number;
	tier: TargetTier;
	/** The key(s) the address presented now, ED25519 first; empty when `keyKnown`. */
	keys: HostKeyInfo[];
	/** The address already has a key the owner confirmed (a new login on a known server): nothing to compare. */
	keyKnown: boolean;
	/** Other addresses (or hosts on the owner's list) that presented the same key before. */
	sameKeyAs?: string[];
	/** Tried in this order after approval; the first that logs in is remembered for user@address:port. */
	credentials: CredentialChoice[];
	/** Several vault items match: the owner picks one (sent as `choice` with the answer); it is tried after the server's key. */
	choices?: CredentialChoice[];
	/** Why vault items were not looked at (vault off, locked, no folders), when they were not. */
	vaultNote?: string;
	/** The vault item NAME (or id) the agent passed as `credential`: tried first (shown as "named by the agent"). */
	agentCredential?: string;
}

/** A standing approval the owner gave ("don't ask again"), shown with its remaining time and a revoke action. */
export interface GrantInfo {
	id: string;
	conversationId: string;
	tool: string;
	host?: string;
	class: CommandClass;
	createdAt: number;
	/** When it stops applying: its time limit, or the owner's inactivity in the conversation, whichever is first. */
	expiresAt: number;
	/** Its time limit (policy grants.minutes after it was given). `expiresAt` earlier than this: the idle limit is nearer. */
	limitAt?: number;
	/** It ends after this many minutes without the owner's activity in the conversation (policy grants.idleMinutes). */
	idleMinutes?: number;
	/** Limited to the run it was given in. */
	runOnly?: boolean;
	grantedBy?: number;
}

/** Something an unattended run wrote to memory, quarantined until the owner promotes or discards it. */
export interface ReviewItem {
	id: string;
	/** `memory`: an unverified memory entry (memory-protocol.ts); keeping it makes it active. */
	kind: "note" | "incident" | "memory";
	/** The note's host, or the incident's first host. */
	host?: string;
	/** Short title: the incident title, or the note's first line. */
	title: string;
	/** The full text (untrusted: written by a run that read data from outside). */
	text: string;
	/** The conversation that wrote it. */
	conversationId?: string;
	at: number;
}
