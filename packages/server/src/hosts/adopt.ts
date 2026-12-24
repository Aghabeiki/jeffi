/**
 * A machine the owner approved on a first-contact card is a host like any other: the approval stores it in the hosts
 * database (source `owner-chat`, shown as "approved in chat") with the key and login the card confirmed. Settings → Hosts
 * then edits, re-tiers and removes it, and the agent's `user@address` resolves to it. This module only decides what the
 * record is; the host manager (manager.ts `adoptTarget`) writes it and clears the login row the record replaces.
 */
import { type HostTier, hostIdentity } from "@jeffi/shared/protocol";
import { HOST_NAME, type HostRecord, type HostStore, TIERS } from "./store.ts";
import type { TargetLogin, TrustStore } from "./trust.ts";

/**
 * The record's `identity` for a remembered login: `none` (the server's own key), `vault:<item id>` or `vault-password:<item id>`.
 * The vault item's id is the identity: it is stable (names repeat, change and may carry stray whitespace) and the vault
 * resolves ids like names. The name is only for display, read from the unlocked vault.
 */
export function identityOf(login: Pick<TargetLogin, "credential">): string {
	const [kind, id = ""] = login.credential.split(/:(.*)/s);
	return kind === "vault-key" ? hostIdentity("vault", id) : kind === "vault-password" ? hostIdentity("password", id) : "none";
}

/** A host name for `address[:port]`: letters, digits, `.`, `_`, `-` only (an IPv6 address loses its colons), numbered when taken. */
export function adoptedName(address: string, port: number, taken: (name: string) => boolean): string {
	const base = `${address}${port === 22 ? "" : `-${port}`}`.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 56) || "host";
	let name = base;
	for (let n = 2; taken(name) && n < 1000; n++) name = `${base}-${n}`;
	if (!HOST_NAME.test(name) || taken(name)) throw new Error(`no free host name for ${address}:${port}`);
	return name;
}

/**
 * The stored record for a remembered login. The tier is the one the card showed, `unclassified` included: the machine is
 * judged as the strictest tier (no tier-scoped allow applies) until the owner picks one in Settings → Hosts.
 */
export function adoptionRecord(login: TargetLogin, tier: string, name: string, now: number = Date.now()): HostRecord {
	return {
		name,
		address: login.address,
		port: login.port,
		user: login.user,
		tier: TIERS.includes(tier as HostTier) ? (tier as HostTier) : "unclassified",
		identity: identityOf(login),
		agentKeyReads: false,
		tags: [],
		source: "owner-chat",
		createdAt: now,
		updatedAt: now,
	};
}

/** Why an adoption failed, for the log: a store problem names only its fields (`address, user`), never a value. */
export function redactedReason(error: unknown): string {
	const message = (error as Error)?.message ?? String(error);
	if (!/^[a-z ]+:/i.test(message)) return "the record could not be stored";
	return message.split(/;\s*/).map((part) => part.split(":")[0]).join(", ").slice(0, 120);
}

/**
 * The transaction of `HostManager.adoptTarget`: reads SQLite (not memory) and writes the host row and the login removal
 * together, so a crash or a second daemon on the data dir leaves either both or neither, and repeating it is harmless.
 * Undefined: nothing to adopt. `fresh` is false when a host of the list already covered the login (it is only cleaned up).
 */
export function adoptLogin(store: HostStore, trust: TrustStore, at: { user: string; address: string; port: number }, tier: string): { record: HostRecord; fresh: boolean } | undefined {
	return store.transaction((): { record: HostRecord; fresh: boolean } | undefined => {
			const login = trust.login(at.user, at.address, at.port);
			if (login === undefined) return undefined;
			const there = store.at(login.address, login.port);
			const covering = there.find((r) => r.user === undefined || r.user === login.user);
			if (covering !== undefined) {
				trust.forgetLogin(login.user, login.address, login.port);
				return { record: covering, fresh: false };
			}
			// The owner's own host says who logs in there; a machine approved in chat for one user may be approved for another.
			if (there.some((r) => r.source !== "owner-chat") || trust.key(login.address, login.port) === undefined) return undefined;
			const record = adoptionRecord(login, tier, adoptedName(login.address, login.port, (name) => store.get(name) !== undefined));
			store.insert(record);
			trust.forgetLogin(login.user, login.address, login.port);
			return { record, fresh: true };
	});
}
