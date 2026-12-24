/**
 * The trust cache of every SSH endpoint, in the server's database `<data>/jeffi.sqlite` (the owner's hosts and the direct
 * targets alike; the owner's hosts' inventory — names, tiers, tags — lives in the `hosts` table, src/hosts/store.ts):
 *
 *   - trusted_keys:  the host-key lines the owner confirmed, per address:port (public data; ssh reads the file generated from it,
 *                    `<data>/ssh/known_hosts` under the canonical alias `jeffi-t-<hash of address:port>`);
 *   - target_logins: which credential worked for user@address:port: `agent-key`, `vault-key:<item id>` or
 *                    `vault-password:<item id>`, and the item's name for people. Never a secret value.
 *
 * Settings → Hosts lists it ("Trusted host keys", the endpoints no owner's host owns) and forgets an address:port (its
 * keys and every login on it).
 */
import type { DatabaseSync } from "node:sqlite";
import { SettingsDb, transaction } from "../store/db.ts";
import { targetKeyAlias } from "./target.ts";
import { canonicalAddress } from "@jeffi/shared/protocol";

export interface TrustedKey {
	address: string;
	port: number;
	keyLines: string[];
	fingerprints: string[];
	createdAt: number;
}

export interface TargetLogin {
	user: string;
	address: string;
	port: number;
	/** `agent-key`, `vault-key:<item id>` or `vault-password:<item id>`. */
	credential: string;
	label: string;
	updatedAt: number;
}

export const CREDENTIAL = /^(agent-key|vault-key:[^\s]{1,200}|vault-password:[^\s]{1,200})$/;

const list = (text: string): string[] => {
	try {
		const v = JSON.parse(text) as unknown;
		return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
	} catch {
		return [];
	}
};

type KeyRow = { address: string; port: number; key_lines: string; fingerprints: string; created_at: number };
type LoginRow = { user: string; address: string; port: number; credential: string; label: string; updated_at: number };

/**
 * Every key line under its canonical alias, however it was stored: the leading token (a `jeffi-<name>` line copied
 * from elsewhere, the canonical one, anything else) becomes `targetKeyAlias(address, port)`.
 */
export function normalizeLines(address: string, port: number, lines: readonly string[]): string[] {
	const alias = targetKeyAlias(address, port);
	return lines.map((line) => {
		const parts = line.trim().split(/\s+/);
		return parts.length >= 3 ? `${alias} ${parts[1]} ${parts[2]}` : line;
	});
}

export class TrustStore {
	readonly #handle: SettingsDb | undefined;
	readonly #db: DatabaseSync;

	/** A data dir (opens the shared `<data>/jeffi.sqlite`) or an already open connection (shared with the settings store). */
	constructor(source: string | DatabaseSync) {
		const attached = SettingsDb.attach(source);
		this.#handle = attached.handle;
		this.#db = attached.db;
	}

	/** Runs `fn` as one SQLite transaction (BEGIN IMMEDIATE .. COMMIT, ROLLBACK when it throws). Synchronous, so no other change interleaves. */
	atomically<T>(fn: () => T): T {
		return transaction(this.#db, fn);
	}

	key(address: string, port: number): TrustedKey | undefined {
		const a = canonicalAddress(address);
		if (!a.ok) return undefined;
		const row = this.#db.prepare("SELECT * FROM trusted_keys WHERE address = ? AND port = ?").get(a.address, port) as unknown as KeyRow | undefined;
		return row === undefined ? undefined : { address: row.address, port: row.port, keyLines: normalizeLines(row.address, row.port, list(row.key_lines)), fingerprints: list(row.fingerprints), createdAt: row.created_at };
	}

	keys(): TrustedKey[] {
		return (this.#db.prepare("SELECT * FROM trusted_keys ORDER BY created_at, address, port").all() as unknown as KeyRow[]).map((row) => ({
			address: row.address,
			port: row.port,
			keyLines: normalizeLines(row.address, row.port, list(row.key_lines)),
			fingerprints: list(row.fingerprints),
			createdAt: row.created_at,
		}));
	}

	/**
	 * Store confirmed keys for an address:port. Default (a first contact): replaces nothing — a key already trusted for
	 * the endpoint (another card approved first) stays. `replace: true` (an explicit owner confirmation through
	 * Settings → Hosts) replaces it.
	 */
	putKey(address: string, port: number, keyLines: readonly string[], fingerprints: readonly string[], options: number | { replace?: boolean; now?: number } = Date.now()): void {
		const a = canonicalAddress(address);
		if (!a.ok) throw new Error(a.problem);
		const replace = typeof options === "object" ? options.replace === true : false;
		const now = typeof options === "object" ? options.now ?? Date.now() : options;
		this.#db
			.prepare(
				`INSERT INTO trusted_keys (address, port, key_lines, fingerprints, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(address, port) DO ${
					replace ? "UPDATE SET key_lines = excluded.key_lines, fingerprints = excluded.fingerprints, created_at = excluded.created_at" : "NOTHING"
				}`,
			)
			.run(a.address, port, JSON.stringify(normalizeLines(a.address, port, keyLines)), JSON.stringify(fingerprints), now);
	}

	login(user: string, address: string, port: number): TargetLogin | undefined {
		const a = canonicalAddress(address);
		if (!a.ok) return undefined;
		const row = this.#db.prepare("SELECT * FROM target_logins WHERE user = ? AND address = ? AND port = ?").get(user, a.address, port) as unknown as LoginRow | undefined;
		return row === undefined ? undefined : fromLogin(row);
	}

	logins(address?: string, port?: number): TargetLogin[] {
		const rows =
			address === undefined
				? (this.#db.prepare("SELECT * FROM target_logins ORDER BY address, port, user").all() as unknown as LoginRow[])
				: (() => {
						const a = canonicalAddress(address);
						if (!a.ok) return [] as LoginRow[];
						return this.#db.prepare("SELECT * FROM target_logins WHERE address = ? AND port = ? ORDER BY user").all(a.address, port ?? 22) as unknown as LoginRow[];
					})();
		return rows.map(fromLogin);
	}

	putLogin(login: Omit<TargetLogin, "updatedAt">, now: number = Date.now()): void {
		if (!CREDENTIAL.test(login.credential)) throw new Error(`not a credential reference: ${login.credential.slice(0, 40)}`);
		const a = canonicalAddress(login.address);
		if (!a.ok) throw new Error(a.problem);
		this.#db
			.prepare("INSERT INTO target_logins (user, address, port, credential, label, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(user, address, port) DO UPDATE SET credential = excluded.credential, label = excluded.label, updated_at = excluded.updated_at")
			.run(login.user, a.address, login.port, login.credential, login.label.slice(0, 200), now);
	}

	/** Forget one remembered login (an adopted host's own record keeps the credential). True when it was there. */
	forgetLogin(user: string, address: string, port: number): boolean {
		const a = canonicalAddress(address);
		if (!a.ok) return false;
		return Number(this.#db.prepare("DELETE FROM target_logins WHERE user = ? AND address = ? AND port = ?").run(user, a.address, port).changes) > 0;
	}

	/** Forget an endpoint's keys (its remembered logins stay). True when a key was there. */
	forgetKey(address: string, port: number): boolean {
		const a = canonicalAddress(address);
		if (!a.ok) return false;
		return Number(this.#db.prepare("DELETE FROM trusted_keys WHERE address = ? AND port = ?").run(a.address, port).changes) > 0;
	}

	/** Forget an address:port: its keys and every login on it. True when something was there. */
	forget(address: string, port: number): boolean {
		const a = canonicalAddress(address);
		if (!a.ok) return false;
		const b = Number(this.#db.prepare("DELETE FROM target_logins WHERE address = ? AND port = ?").run(a.address, port).changes);
		return this.forgetKey(a.address, port) || b > 0;
	}

	/** Closes the connection this store opened itself; an injected connection is closed by its owner. */
	close(): void {
		this.#handle?.close();
	}
}

function fromLogin(row: LoginRow): TargetLogin {
	return { user: row.user, address: row.address, port: row.port, credential: row.credential, label: row.label, updatedAt: row.updated_at };
}
