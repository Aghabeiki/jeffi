/**
 * Settings → Vault: the owner turns the Bitwarden vault on, picks the Bitwarden server, logs the CLI in with a personal
 * API key or with email + master password (+ two-step / new-device code), unlocks/locks it (the existing `vault_unlock` / `vault_lock` frames) and sets the policy (folders the agent
 * may see, idle auto-lock, SSH key lifetime), from the authenticated UI. The model has no tool for any of this.
 *
 * The API key (client_id + client_secret) is write-only: it goes to one `bw login --apikey` child's environment and is
 * never stored, logged or sent back.
 */

/** Which Bitwarden server bw talks to. `us`: bitwarden.com, `eu`: bitwarden.eu, `custom`: self-hosted (Vaultwarden). */
export type VaultServerKind = "us" | "eu" | "custom";

export interface VaultServerChoice {
	kind: VaultServerKind;
	/** Only for `custom`: the https base URL of the server. */
	url?: string;
}

/**
 * Settings → Vault is the `vault` section of the generic settings RPC (settings-protocol.ts): `values` are what is stored
 * (these four fields and the server the owner picked), `meta` is `VaultSettingsMeta` (what bw says right now).
 */
export interface VaultSettingsValues {
	/** The vault is on: its tools and prompt rules are offered to the agent. */
	enabled: boolean;
	/** Bitwarden folders the agent may see and use; new items go to the first. Empty: the agent sees nothing. */
	folders: string[];
	/** Auto-lock after this many minutes without vault use. */
	idleMinutes: number;
	/** How long a privileged SSH key stays loaded in the server's ssh-agent, in minutes. */
	sshTtlMinutes: number;
	/** The server the owner picked (applied with `bw config server` while logged out); absent: never picked, bw keeps its own. */
	server?: VaultServerChoice;
}

/** The part of the vault view that is not stored: bw's facts and the log in in progress. */
export interface VaultSettingsMeta {
	/** The server in effect: the owner's pick, else the one bw reports. */
	server: VaultServerChoice;
	/** The Bitwarden CLI as the server finds it. */
	bw: { installed: boolean; version?: string };
	/** bw's login state: unauthenticated (not logged in), locked, unlocked, or unknown (bw missing / not answering). */
	account: { status: "unauthenticated" | "locked" | "unlocked" | "unknown"; email?: string; serverUrl?: string };
	/** The last account action's error (fixed text, never secret). */
	lastError?: string;
	/** An email + master password log in waiting for a code (bw is waiting at its prompt). */
	pendingLogin?: VaultPendingLogin;
}

/** Bitwarden two-step providers offered in the UI: 0 authenticator app, 1 email, 3 YubiKey OTP. */
export type VaultTwoFactorMethod = 0 | 1 | 3;

/** The two-step providers (Bitwarden's numbers): `label` for the UI's list, `name` for inside a sentence (the audit line); the one table the server and the web share. */
export const VAULT_TWO_FACTOR_METHODS: readonly { value: VaultTwoFactorMethod; label: string; name: string }[] = [
	{ value: 0, label: "Authenticator app", name: "authenticator app" },
	{ value: 1, label: "Email", name: "email" },
	{ value: 3, label: "YubiKey OTP", name: "YubiKey OTP" },
];

export interface VaultPendingLogin {
	/** `two_factor`: the code of `method`; `new_device`: the one-time code Bitwarden emailed for a new device. */
	kind: "two_factor" | "new_device";
	method: VaultTwoFactorMethod;
	email: string;
	/** bw is stopped at this time (server time) if no code arrives. */
	expiresAt: number;
}

/** The ack data of `vault_login_password` / `vault_login_code`. */
export type VaultLoginStep = { step: "done" } | { step: "code"; kind: "two_factor" | "new_device" };

/** The screen's view: the stored values with the live facts (`server` is the one in effect). */
export type VaultSettingsView = Omit<VaultSettingsValues, "server"> & VaultSettingsMeta;

/** A policy change; omitted fields keep their value. */
export type VaultSettingsPatch = Partial<VaultSettingsValues>;

export type VaultSettingsClientFrame =
	/**
	 * Log bw in with a Bitwarden personal API key. Both values are used once (that child's environment only) and never
	 * stored, logged or echoed. Clients must not keep them after sending.
	 */
	| { type: "vault_login"; reqId?: string; clientId: string; clientSecret: string }
	/**
	 * Log bw in with email + master password like `bw login`, with `method` the two-step provider to use if the account
	 * has two-step login (for email, Bitwarden sends the code). The password goes to bw through a private file deleted
	 * right after bw read it; never stored, logged or echoed. Acks with a VaultLoginStep: `code` when bw waits for a
	 * two-step or new-device code (then `vault_login_code`), `done` when logged in.
	 */
	| { type: "vault_login_password"; reqId?: string; email: string; password: string; method: VaultTwoFactorMethod }
	/** The code bw waits for (written to bw's prompt, never argv). Acks with the next VaultLoginStep. */
	| { type: "vault_login_code"; reqId?: string; code: string }
	| { type: "vault_login_cancel"; reqId?: string }
	| { type: "vault_logout"; reqId?: string }
	/**
	 * The names of the folders that exist in the owner's Bitwarden vault (names only, no items), for the Policy picker.
	 * Acks with a VaultFolderNames; fails while the vault is locked.
	 */
	| { type: "vault_folders"; reqId?: string };

/** The ack data of `vault_folders`. */
export interface VaultFolderNames {
	folders: string[];
}

export const VAULT_SETTINGS_FRAME_TYPES: ReadonlySet<string> = new Set(["vault_login", "vault_login_password", "vault_login_code", "vault_login_cancel", "vault_logout", "vault_folders"]);

/** The fixed server URLs (`bw config server <url>`). */
export const VAULT_SERVER_URLS: Readonly<Record<Exclude<VaultServerKind, "custom">, string>> = {
	us: "https://vault.bitwarden.com",
	eu: "https://vault.bitwarden.eu",
};

/** What a vault-using call asks for. Item and field NAMES only, never values. */
export interface VaultApproval {
	/** privileged: run with the host's vault SSH identity; run: vault_run; add: vault_add; ssh_new: vault_ssh_new; fill: browser fill_login/fill_totp; passkey: a page asked to sign in with a vault passkey; login: the owner asked, from the live view, to fill a saved login. */
	action: "privileged" | "run" | "add" | "ssh_new" | "fill" | "passkey" | "login";
	/** One plain sentence for the owner. */
	text: string;
	/** Vault item names involved. */
	items: string[];
	/** vault_run: `$VAR ← item.field` lines; vault_add: the field names stored. */
	fields?: string[];
	/** privileged: the remote user the vault key logs in as. */
	user?: string;
	/** passkey, login: several vault items fit the page's site; the owner picks one (its id goes in `approve.choice`). */
	choices?: { id: string; label: string }[];
	/** Every use needs its own approval: `allow_conversation` is treated as `allow_once`. */
	perUse: boolean;
}

/** A call parked until the owner unlocks the vault. */
export interface VaultWait {
	id: string;
	conversationId: string;
	callId: string;
	tool: string;
	host?: string;
	/** Redacted, as in approvals. */
	summary: string;
	createdAt: number;
	/** The call gives up (and tells the model) at this time. */
	expiresAt: number;
}

/** Full vault state; `AgentInfo.vault` is its `state`. */
export interface VaultStatus {
	state: "absent" | "locked" | "unlocked";
	/** Bitwarden folders the agent may use. */
	folders: string[];
	/** Calls waiting for an unlock (the UI opens the unlock dialog when non-empty). */
	waiting: VaultWait[];
	/** When the idle timer locks the vault, while unlocked (server time). */
	lockAt?: number;
	/** Why the last unlock failed (fixed text, never secret). */
	lastError?: string;
}
