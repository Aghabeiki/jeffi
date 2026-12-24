/**
 * Settings → Hosts (admin session only, over the WebSocket like every other frame). The owner's list of hosts (optional:
 * names and tiers for people without an inventory server) lives in the server's database `<data>/jeffi.sqlite`. The agent
 * has no tool to change it: it reaches any machine by `user@address[:port]`. A machine the owner approves on a
 * first-contact card becomes a host of the list (source `owner-chat`, tier `unclassified` until they pick one) that they
 * edit or remove here like any other; the trust cache (the keys they confirmed, and which credential worked) is listed by
 * `host_trust_list` and forgotten by `host_trust_forget`.
 *
 * Adding a host, or moving one to a new address/port:
 *   1. `host_scan` {address, port}: the server reads the SSH host key(s) the address presents and keeps the exact key lines
 *      under a short-lived `scanId` (ack: `HostScanAckData`). Nothing is trusted yet.
 *   2. The owner compares the fingerprint on the same screen, then `host_save` with that `scanId` and the
 *      `fingerprint` they confirmed: the server trusts exactly the scanned lines (never a fresh scan), stores the host, and it
 *      is live at once (no restart).
 * Editing tier, user, identity or notes needs no scan. Removing a host (`host_update` remove) forgets its host key.
 */
import type { HostKeyInfo, TargetTier } from "./protocol.ts";

/** `ack.data` for `host_scan`. */
export interface HostScanAckData {
	scanId: string;
	/** user@address:port that was scanned. */
	target: string;
	/** Every key presented, ED25519 first. */
	keys: HostKeyInfo[];
}

/**
 * `ack.data` for `host_vault_items`: the SSH-key items (`key`) and login items with a password (`password`) the agent's
 * vault folders hold, while unlocked. A host's identity stores the item's `id` (stable); the name is for display.
 */
export interface HostVaultItemsAckData {
	state: "absent" | "locked" | "unlocked";
	items: { id: string; name: string; kind: "key" | "password"; fingerprint?: string }[];
}

/** `ack.data` for `host_agent_key`: the server's own public SSH key (identity `none`), to put in authorized_keys. */
export interface HostAgentKeyAckData {
	publicKey?: string;
	error?: string;
}

/**
 * A host's identity, in the one string form the stored record, the `host_*` frames and the screen's list share:
 * `none` (the server's own key), `vault:<SSH-key item id>` or `vault-password:<login item id>`. Everyone reads and writes it
 * with these two functions (the editor's form holds the parts, kind + item). Two other forms exist on purpose, because
 * they say something else: the trust cache's `credential` (`agent-key`, `vault-key:<id>`, `vault-password:<id>`: which
 * credential worked for a machine, stored in the trust cache and converted to this form when a machine is adopted as a host,
 * src/hosts/adopt.ts) and the runtime `HostConfig` (`identityFile` / `vaultIdentity` / `vaultPassword`, derived from this).
 */
export type HostIdentityKind = "none" | "vault" | "password";

export function parseHostIdentity(identity: string): { kind: HostIdentityKind; item: string } {
	if (identity.startsWith("vault-password:")) return { kind: "password", item: identity.slice("vault-password:".length) };
	if (identity.startsWith("vault:")) return { kind: "vault", item: identity.slice("vault:".length) };
	return { kind: "none", item: "" };
}

export function hostIdentity(kind: HostIdentityKind, item: string): string {
	return kind === "vault" ? `vault:${item}` : kind === "password" ? `vault-password:${item}` : "none";
}

/** The editable fields of a host. */
export interface HostFields {
	address: string;
	port: number;
	user?: string;
	/** `unclassified` only stays as it is on a host approved in chat that the owner has not given a tier yet. */
	tier: TargetTier;
	/** `none` (the server's own key), `vault:<item id>` or `vault-password:<item id>` (see `parseHostIdentity`). */
	identity: string;
	/** Vault identity only: remote user for privileged calls (default `user`). */
	privilegedUser?: string;
	/** Vault identity only: reads use the server's own key as `user` (two-tier split). */
	agentKeyReads?: boolean;
	notes?: string;
	cwd?: string;
}

/** One address:port in the trust cache (`host_trust_list`): never a secret. */
export interface TrustedTargetInfo {
	address: string;
	port: number;
	/** `SHA256:...` of each confirmed key. */
	fingerprints: string[];
	createdAt: number;
	/** Which credential worked, per remote user. */
	logins: { user: string; credential: string; label: string; updatedAt: number }[];
}

/** `ack.data` for `host_trust_list`. */
/** `ack.data` of `host_save`: the saved host's name. */
export interface HostSaveAckData {
	host: string;
}

/** `ack.data` of `host_trust_forget`. */
export interface HostTrustForgetAckData {
	forgotten: true;
}

export interface HostTrustListAckData {
	targets: TrustedTargetInfo[];
}

export type HostsClientFrame =
	| { type: "host_scan"; reqId?: string; address: string; port?: number; user?: string; name?: string }
	/**
	 * Create (`create: true`) or edit a stored host. Create always, edit when address/port change: `scanId` and the
	 * `fingerprint` (`SHA256:...`) the owner confirmed, which must be one of the scanned keys.
	 */
	| { type: "host_save"; reqId?: string; name: string; create?: boolean; fields: HostFields; scanId?: string; fingerprint?: string }
	| { type: "host_vault_items"; reqId?: string }
	| { type: "host_agent_key"; reqId?: string }
	/** The trust cache: confirmed host keys and remembered credentials of direct targets. */
	| { type: "host_trust_list"; reqId?: string }
	/** Forget an address:port: its confirmed key(s) and every remembered credential; the next call is a first contact again. */
	| { type: "host_trust_forget"; reqId?: string; address: string; port: number };

export const HOSTS_FRAME_TYPES: ReadonlySet<string> = new Set(["host_scan", "host_save", "host_vault_items", "host_agent_key", "host_trust_list", "host_trust_forget"]);
