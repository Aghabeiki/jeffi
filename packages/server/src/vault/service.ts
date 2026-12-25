/**
 * The vault: Bitwarden through `bw serve`, unlocked only by the owner's master password from the web UI, locked after
 * idle time and on every restart (the unlocked state lives in one `bw serve` process and nowhere else). Agent access is
 * scoped to the configured folders; nothing a caller names reaches Bitwarden except through a scoped lookup (the one exception: a page's passkeys and saved logins are looked up in the whole vault, each use approved by the owner).
 *
 * Values leave this class only through `readField()` / `sshKey()` (used inside tool execution, after the durable gate
 * approved the call) and are added to the `SecretMask` before they are handed out.
 */
import { BwServe, bwEnvironment, bwStatus, NOT_LOGGED_IN, VaultError } from "./bw.ts";
import type { VaultConfig } from "./config.ts";
import { type BwItem, type BwList, extractPrivateKey, fieldNames, fieldValue, kindOf, publicKeyFromPrivate, publicKeyFingerprint } from "./items.ts";
import { SecretMask } from "./mask.ts";
import { type CdpCredential, candidatesIn, credentialOf, labelDuplicates, type PasskeyCandidate, toCdpCredential } from "./passkeys.ts";
import { type LoginCandidate, loginCandidatesIn } from "./logins.ts";
import { type LoadedIdentity, SshAgentPool } from "./ssh-agent.ts";
import { reportProblem } from "../diagnostics/problem.ts";

export type VaultState = "locked" | "unlocked";

export interface VaultItemRef {
	id: string;
	name: string;
	folder: string;
	kind: string;
	fields: string[];
	/** For SSH key items: the public key's fingerprint. */
	fingerprint?: string;
}

export interface VaultServiceOptions {
	config: VaultConfig;
	/** The mask values are added to (shared across reconfigurations; default a new one). */
	mask?: SecretMask;
	/** Environment bw starts from (filtered by bwEnvironment); default process.env. */
	env?: NodeJS.ProcessEnv;
	ssh?: SshAgentPool;
	now?: () => number;
	/** Where `bw serve`'s private directory goes (tests). */
	runtimeDir?: string;
	/** The server log for background failures (default: console.warn). */
	log?: (line: string, error?: unknown) => void;
}

const SYNC_EVERY_MS = 60_000;
/** Settings → Vault with an empty folder list: the agent sees nothing (never the whole vault). */
const NO_FOLDERS = "the owner has shared no Bitwarden folders with the agent; they can add folders in Settings → Vault";
const GUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export class VaultService {
	#config: VaultConfig;
	readonly mask: SecretMask;
	readonly ssh: SshAgentPool;
	readonly #env: NodeJS.ProcessEnv;
	readonly #now: () => number;
	readonly #runtimeDir: string | undefined;
	readonly #listeners = new Set<() => void>();
	readonly #lockListeners = new Set<() => void | Promise<void>>();
	#serve: BwServe | undefined;
	#unlocking: Promise<void> | undefined;
	#idle: ReturnType<typeof setTimeout> | undefined;
	#lockAt: number | undefined;
	#syncedAt = -Infinity;
	/** Releases for the passkey private keys masked for a sign-in in progress (dropped at `finish` or lock). */
	readonly #passkeyLeases = new Set<() => void>();
	#lastError: string | undefined;
	/** Background work that failed (`sync`, `passkey counter`): shown as the vault's error until it works again. */
	readonly #failures = new Map<string, string>();
	readonly #log: (line: string, error?: unknown) => void;
	#closed = false;

	constructor(options: VaultServiceOptions) {
		this.#config = options.config;
		this.mask = options.mask ?? new SecretMask();
		this.#env = options.env ?? process.env;
		this.ssh = options.ssh ?? new SshAgentPool();
		this.#now = options.now ?? Date.now;
		this.#runtimeDir = options.runtimeDir;
		this.#log = options.log ?? ((line, error) => reportProblem("warn", "vault_background_failed", {}, `[vault] ${line}`, error));
	}

	/** The current settings (Settings → Vault can change them while the server runs). */
	get config(): VaultConfig {
		return this.#config;
	}

	/**
	 * Apply new settings. Folders and the key lifetime apply from the next use; a new idle time re-arms the timer. A
	 * different bw binary or app data directory locks the vault (the running `bw serve` belongs to the old one).
	 */
	async reconfigure(config: VaultConfig): Promise<void> {
		const before = this.#config;
		this.#config = config;
		this.#syncedAt = -Infinity;
		if (before.bwPath !== config.bwPath || before.appDataDir !== config.appDataDir) await this.lock();
		else if (before.idleMs !== config.idleMs) this.touch();
		this.#emit();
	}

	get state(): VaultState {
		return this.#serve?.alive === true ? "unlocked" : "locked";
	}

	get unlocked(): boolean {
		return this.state === "unlocked";
	}

	/** When the idle timer locks the vault (server time), while unlocked. */
	get lockAt(): number | undefined {
		return this.unlocked ? this.#lockAt : undefined;
	}

	get lastError(): string | undefined {
		return this.#lastError ?? [...this.#failures.values()][0];
	}

	/** A background step worked (`ok`) or failed: log a new failure once, show it as the vault's error, and tell the listeners. */
	#background(what: string, error: unknown): void {
		const before = this.lastError;
		if (error === undefined) this.#failures.delete(what);
		else {
			const message = `${what} failed: ${this.mask.apply(error instanceof Error ? error.message : String(error)).slice(0, 200)}`;
			if (this.#failures.get(what) !== message) this.#log(message, error);
			this.#failures.set(what, message);
		}
		if (this.lastError !== before) this.#emit();
	}

	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Called on every lock (manual, idle, bw exit, shutdown): drop privileged connections. */
	onLock(listener: () => void | Promise<void>): () => void {
		this.#lockListeners.add(listener);
		return () => this.#lockListeners.delete(listener);
	}

	/**
	 * Unlock with the owner's master password. The password goes to bw serve's POST /unlock body only; it is not kept.
	 * Errors are VaultErrors with fixed messages.
	 */
	unlock(password: string): Promise<void> {
		if (this.#closed) return Promise.reject(new VaultError("locked", "Jeffi is shutting down"));
		if (typeof password !== "string" || password === "") return Promise.reject(new VaultError("bad_request", "the master password is empty"));
		if (this.unlocked) {
			this.touch();
			return Promise.resolve();
		}
		if (this.#unlocking !== undefined) return Promise.reject(new VaultError("bad_request", "another unlock is in progress; try again"));
		const run = async () => {
			const env = bwEnvironment(this.#env, this.config.appDataDir);
			const login = await bwStatus(this.config.bwPath, env);
			if (login.status === "missing") throw new VaultError("not_installed", "the Bitwarden CLI (bw) was not found where Jeffi runs (see Settings → Vault)");
			if (login.status === "unauthenticated") throw new VaultError("not_logged_in", NOT_LOGGED_IN);
			const serve = await BwServe.start({ bwPath: this.config.bwPath, env, ...(this.#runtimeDir === undefined ? {} : { runtimeDir: this.#runtimeDir }) });
			try {
				const status = await serve.status();
				if (status === "unauthenticated") throw new VaultError("not_logged_in", NOT_LOGGED_IN);
				if (status !== "unlocked") await serve.unlock(password);
			} catch (error) {
				await serve.kill();
				throw error;
			}
			if (this.#closed) {
				await serve.kill();
				throw new VaultError("locked", "Jeffi is shutting down");
			}
			this.#serve = serve;
			this.#syncedAt = -Infinity;
			void serve.exited.then(() => {
				if (this.#serve === serve) void this.lock();
			});
			this.#lastError = undefined;
			this.touch();
			this.#emit();
		};
		this.#unlocking = run()
			.catch((error) => {
				this.#lastError = error instanceof VaultError ? error.message : "unlock failed";
				this.#emit();
				throw error instanceof VaultError ? error : new VaultError("bw_failed", "unlock failed");
			})
			.finally(() => {
				this.#unlocking = undefined;
			});
		return this.#unlocking;
	}

	/** Lock: stop bw serve (it locks first), drop every privileged SSH key and connection and every passkey still masked for a sign-in. The mask keeps its other values. */
	async lock(): Promise<void> {
		const serve = this.#serve;
		this.#serve = undefined;
		if (this.#idle !== undefined) clearTimeout(this.#idle);
		this.#idle = undefined;
		this.#lockAt = undefined;
		this.#failures.clear();
		for (const release of [...this.#passkeyLeases]) release();
		this.#passkeyLeases.clear();
		await Promise.allSettled([serve?.kill(), this.ssh.close(), ...[...this.#lockListeners].map((l) => Promise.resolve().then(l))]);
		if (serve !== undefined) this.#emit();
	}

	async close(): Promise<void> {
		this.#closed = true;
		await this.#unlocking?.catch(() => undefined);
		await this.lock();
		this.#listeners.clear();
	}

	/** Any vault use resets the idle clock. */
	touch(): void {
		if (!this.unlocked) return;
		if (this.#idle !== undefined) clearTimeout(this.#idle);
		this.#lockAt = this.#now() + this.config.idleMs;
		this.#idle = setTimeout(() => void this.lock(), this.config.idleMs);
		this.#idle.unref?.();
	}

	// ------------------------------------------------------------------ scoped reads

	#require(): BwServe {
		const serve = this.#serve;
		if (serve === undefined || !serve.alive) throw new VaultError("locked", "the vault is locked; the owner must unlock it in the UI");
		this.touch();
		return serve;
	}

	async #sync(serve: BwServe, force = false): Promise<void> {
		if (force || this.#now() - this.#syncedAt > SYNC_EVERY_MS) {
			// A failed sync keeps bw's local copy (and is said so: the owner's other devices' changes are not here yet).
			await serve.call("/sync", "POST", undefined, 20_000).then(
				() => this.#background("sync with Bitwarden", undefined),
				(error: unknown) => this.#background("sync with Bitwarden", error),
			);
			this.#syncedAt = this.#now();
		}
	}

	async #folders(serve: BwServe): Promise<Map<string, string>> {
		await this.#sync(serve);
		const data = await serve.call<BwList<{ id?: unknown; name?: unknown }> | undefined>("/list/object/folders");
		const rows = data?.object === "list" && Array.isArray(data.data) ? data.data : [];
		const ids = new Map<string, string>();
		for (const name of this.config.folders) {
			const row = rows.find((r) => r?.name === name && typeof r.id === "string" && GUID.test(r.id));
			if (row !== undefined) ids.set(row.id as string, name);
		}
		return ids;
	}

	/**
	 * The names of the folders that exist in the owner's vault (names only), sorted. Only while unlocked (the owner's
	 * Settings → Vault picker; never offered to the agent).
	 */
	async folderNames(serve: BwServe = this.#require()): Promise<string[]> {
		await this.#sync(serve);
		const data = await serve.call<BwList<{ id?: unknown; name?: unknown }> | undefined>("/list/object/folders");
		const rows = data?.object === "list" && Array.isArray(data.data) ? data.data : [];
		const names = rows.filter((r) => typeof r?.id === "string" && GUID.test(r.id) && typeof r.name === "string" && r.name !== "").map((r) => r.name as string);
		return [...new Set(names)].sort((a, b) => a.localeCompare(b));
	}

	/** Every item in the configured folders, raw. */
	async #items(serve: BwServe): Promise<{ item: BwItem; folder: string }[]> {
		if (this.config.folders.length === 0) throw new VaultError("not_found", NO_FOLDERS);
		const folders = await this.#folders(serve);
		if (folders.size === 0) {
			const real = await this.folderNames(serve).catch(() => undefined);
			const count = real === undefined ? "" : ` (the vault has ${real.length} folder${real.length === 1 ? "" : "s"})`;
			throw new VaultError("not_found", `none of the configured vault folders (${this.config.folders.join(", ")}) exist in Bitwarden${count}; the owner can pick existing folders in Settings → Vault → Policy, or create these and move the agent's items there`);
		}
		const out: { item: BwItem; folder: string }[] = [];
		for (const [id, folder] of folders) {
			const data = await serve.call<BwList<BwItem> | undefined>(`/list/object/items?folderid=${encodeURIComponent(id)}`);
			const rows: BwItem[] = data?.object === "list" && Array.isArray(data.data) ? data.data : [];
			for (const item of rows) if (item?.folderId === id && typeof item.id === "string" && typeof item.name === "string") out.push({ item, folder });
		}
		return out;
	}

	/** Names and field names only. */
	async list(): Promise<VaultItemRef[]> {
		const serve = this.#require();
		return (await this.#items(serve)).map(({ item, folder }) => ref(item, folder));
	}

	/** One scoped item by exact name or id; ambiguous names are refused. */
	async #find(selector: string): Promise<{ item: BwItem; folder: string }> {
		const serve = this.#require();
		const rows = await this.#items(serve);
		const byId = rows.find((r) => r.item.id === selector);
		if (byId !== undefined) return byId;
		const matches = rows.filter((r) => r.item.name === selector);
		if (matches.length > 1) throw new VaultError("bad_request", `more than one vault item is named "${selector}"; use its id from vault_list`);
		const row = matches[0];
		if (row === undefined) throw new VaultError("not_found", `no item "${selector}" in the vault folders (${this.config.folders.join(", ")})`);
		return row;
	}

	/** A field's value, added to the mask before it is returned. */
	async readField(selector: string, field: string): Promise<string> {
		const { item } = await this.#find(selector);
		const value = fieldValue(item, field);
		if (value === undefined) throw new VaultError("not_found", `item "${item.name}" has no field "${field}" (fields: ${fieldNames(item).join(", ") || "none"})`);
		this.mask.add([value]);
		return value;
	}

	/**
	 * A login item of the WHOLE vault (by id or exact name, the way passkeys are: a site's saved login is
	 * looked up everywhere, not only in the shared folders) for the browser's fill (src/browser/fill.ts): username, password,
	 * TOTP secret and the saved URIs. Every use is approved by the owner and must fit the page's origin. The password and
	 * TOTP secret are added to the mask before they are returned; the username is not.
	 */
	async login(selector: string): Promise<{ name: string; username?: string; password: string; totp?: string; uris: { uri?: unknown; match?: unknown }[] }> {
		const serve = this.#require();
		await this.#sync(serve);
		const rows = (await this.#wholeVault(serve)).filter((i) => Number(i.type) === 1);
		const matches = rows.some((i) => i.id === selector) ? rows.filter((i) => i.id === selector) : rows.filter((i) => i.name === selector);
		if (matches.length > 1) throw new VaultError("bad_request", `more than one vault login is named "${selector}"; use its id`);
		const item = matches[0];
		if (item === undefined) throw new VaultError("not_found", `no login "${selector}" in the vault`);
		const password = fieldValue(item, "password");
		if (password === undefined) throw new VaultError("bad_request", `vault item "${item.name}" is not a login with a password`);
		const totp = typeof item.login?.totp === "string" && item.login.totp ? (item.login.totp as string) : undefined;
		this.mask.add(totp === undefined ? [password] : [password, totp]);
		const username = fieldValue(item, "username");
		const uris = Array.isArray(item.login?.uris) ? (item.login.uris as { uri?: unknown; match?: unknown }[]) : [];
		return { name: String(item.name), password, uris, ...(username === undefined ? {} : { username }), ...(totp === undefined ? {} : { totp }) };
	}

	/** Names and ids only: every login of the whole vault saved for `origin` (Bitwarden's URI rules, exact host first), for the owner's fill card. `pageUrl` is the frame's full URL. */
	async loginCandidates(pageUrl: string): Promise<LoginCandidate[]> {
		const serve = this.#require();
		await this.#sync(serve);
		const first = loginCandidatesIn(await this.#wholeVault(serve), pageUrl);
		// Nothing fits and the last sync is old: the login may have just been added (like passkeyCandidates).
		if (first.length > 0 || this.#now() - this.#syncedAt < 5_000) return first;
		await this.#sync(serve, true);
		return loginCandidatesIn(await this.#wholeVault(serve), pageUrl);
	}

	/** Every item of the whole vault, raw (passkeys and site logins: a page's passkey or login is looked up everywhere, not just in the shared folders). */
	async #wholeVault(serve: BwServe): Promise<BwItem[]> {
		const data = await serve.call<BwList<BwItem> | undefined>("/list/object/items");
		const rows: BwItem[] = data?.object === "list" && Array.isArray(data.data) ? data.data : [];
		return rows.filter((item) => typeof item?.id === "string" && typeof item.name === "string" && !item.deletedDate);
	}

	/**
	 * Names and ids only: every passkey in the whole vault whose rpId is exactly `rpId` (narrowed to `allow`, the credential
	 * ids the page named), one candidate per credential, for the page guard's approval card. Syncs if stale; when nothing
	 * fits and the last sync is older than 5 s, syncs once more and looks again (the passkey may have just been added).
	 */
	async passkeyCandidates(rpId: string, allow?: Buffer[]): Promise<PasskeyCandidate[]> {
		const serve = this.#require();
		const look = async () => labelDuplicates((await this.#wholeVault(serve)).flatMap((item) => candidatesIn(item, rpId, allow)));
		await this.#sync(serve);
		const first = await look();
		if (first.length > 0 || this.#now() - this.#syncedAt < 5_000) return first;
		await this.#sync(serve, true);
		return look();
	}

	/**
	 * The passkey `credentialId` of vault item `itemId` (any folder) for a page whose rpId is `rpId`, for
	 * browser/passkey.ts (both from `passkeyCandidates`). Only a credential for exactly that rpId is loaded. The private
	 * key is masked in every form it travels in, but only until `finish` (or the next lock) releases it; `finish` also
	 * raises the stored sign counter.
	 */
	async passkey(rpId: string, itemId: string, credentialId: string): Promise<{ itemName: string; credential: CdpCredential; finish: (signCount?: number) => Promise<void> }> {
		const serve = this.#require();
		const item = await serve.call<BwItem | undefined>(`/object/item/${encodeURIComponent(itemId)}`).catch(() => undefined);
		const candidate = item === undefined || item?.deletedDate ? undefined : candidatesIn(item, rpId).find((c) => c.credentialId === credentialId);
		if (candidate === undefined) throw new VaultError("not_found", `that passkey is no longer in the vault for ${rpId}`);
		const stored = item === undefined ? undefined : credentialOf(item, candidate);
		if (stored === undefined) throw new VaultError("not_found", `that passkey is no longer in the vault for ${rpId}`);
		const credential = toCdpCredential(stored);
		const release = this.mask.lease([stored.keyValue ?? "", credential.privateKey]);
		this.#passkeyLeases.add(release);
		return {
			itemName: candidate.itemName,
			credential,
			finish: async (signCount) => {
				credential.privateKey = "";
				release();
				this.#passkeyLeases.delete(release);
				if (candidate.counter > 0 && signCount !== undefined && signCount > candidate.counter) await this.#raisePasskeyCounter(candidate, signCount);
			},
		};
	}

	/**
	 * Chrome counts up from the loaded value; without this write-back the next use would repeat it and a strict relying
	 * party would reject it as a clone. Syncs first and reads the whole item as Bitwarden has it now (so an edit made
	 * elsewhere is kept), changes only this credential's counter, and tries once more when the write is refused.
	 */
	async #raisePasskeyCounter(candidate: PasskeyCandidate, signCount: number): Promise<void> {
		const path = `/object/item/${encodeURIComponent(candidate.itemId)}`;
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				const serve = this.#require();
				await this.#sync(serve, true);
				const fresh = await serve.call<BwItem>(path);
				const cred = credentialOf(fresh, candidate);
				if (cred === undefined || Number.parseInt(String(cred.counter ?? "0"), 10) >= signCount) return;
				cred.counter = String(signCount);
				await serve.call(path, "PUT", fresh);
				this.#background("saving the passkey's sign counter", undefined);
				return;
			} catch (error) {
				// The sign-in already worked; a missed counter only matters to relying parties that enforce it, and the next use retries.
				if (attempt === 1) this.#background("saving the passkey's sign counter", error);
			}
		}
	}

	/** Load an SSH key item into the server's ssh-agent (or reuse it while its lifetime lasts). */
	async sshIdentity(selector: string): Promise<LoadedIdentity> {
		const current = this.ssh.get(selector);
		if (current !== undefined && current.expiresAt - this.#now() > 30_000) {
			this.touch();
			return current;
		}
		const { item } = await this.#find(selector);
		const key = extractPrivateKey(item);
		if (key === undefined) throw new VaultError("bad_request", `vault item "${item.name}" holds no SSH private key`);
		this.mask.add([key.privateKey]);
		const publicKey = key.publicKey ?? publicKeyFromPrivate(key.privateKey);
		if (publicKey === undefined) throw new VaultError("bad_request", `vault item "${item.name}" has no public key and it cannot be derived; store the public key in the item`);
		return this.ssh.load(selector, key.privateKey, publicKey, this.config.sshTtlMs);
	}

	/**
	 * Items that may log in to a direct target (src/hosts/first-contact.ts), names and ids only: SSH keys and logins with a
	 * password, in the shared folders, whose name, notes or URI names the target's address (as a whole word: 10.0.0.1 is not
	 * 10.0.0.12) or address:port. A login whose username is set and is another user is left out.
	 */
	async targetCandidates(target: { user: string; address: string; port: number }): Promise<{ id: string; name: string; kind: "key" | "password" }[]> {
		const serve = this.#require();
		const rows = await this.#items(serve);
		const out: { id: string; name: string; kind: "key" | "password" }[] = [];
		for (const { item } of rows) {
			const words = new Set<string>();
			const add = (text: unknown) => {
				if (typeof text !== "string") return;
				for (const w of text.toLowerCase().split(/[^a-z0-9.:[\]_-]+/)) if (w !== "") words.add(w.replace(/^\[|\]$/g, "").replace(/\.$/, ""));
			};
			add(item.name);
			add(item.notes);
			for (const u of Array.isArray(item?.login?.uris) ? item.login.uris : []) {
				const uri = typeof u?.uri === "string" ? u.uri : "";
				add(uri);
				try {
					add(new URL(uri.includes("://") ? uri : `ssh://${uri}`).hostname);
				} catch {
					// not a URL
				}
			}
			const address = target.address.toLowerCase();
			const hit = words.has(address) || words.has(`${address}:${target.port}`) || (address.includes(":") && words.has(`[${address}]:${target.port}`));
			if (!hit) continue;
			if (extractPrivateKey(item) !== undefined) out.push({ id: String(item.id), name: String(item.name), kind: "key" });
			else if (Number(item?.type) === 1 && fieldValue(item, "password") !== undefined) {
				const username = fieldValue(item, "username");
				if (username === undefined || username === target.user) out.push({ id: String(item.id), name: String(item.name), kind: "password" });
			}
		}
		return out;
	}

	/**
	 * The item an agent names to log in as `user`, by exact name or id, in the shared folders only. On failure, why, with the
	 * names (never values) of the items in the shared folders that could log in as that user.
	 */
	async loginCredential(selector: string, user: string): Promise<{ ok: { id: string; name: string; kind: "key" | "password" } } | { error: "not_found" | "ambiguous" | "wrong_user" | "not_a_login"; usable: string[]; username?: string }> {
		const serve = this.#require();
		const rows = await this.#items(serve);
		const usableAs = (item: BwItem): "key" | "password" | undefined => {
			if (extractPrivateKey(item) !== undefined) return "key";
			if (Number(item?.type) === 1 && fieldValue(item, "password") !== undefined) {
				const username = fieldValue(item, "username");
				if (username === undefined || username === "" || username === user) return "password";
			}
			return undefined;
		};
		const usable = rows.filter(({ item }) => usableAs(item) !== undefined).map(({ item }) => String(item.name)).slice(0, 20);
		const byId = rows.filter((r) => r.item.id === selector);
		const matches = byId.length === 1 ? byId : rows.filter((r) => r.item.name === selector);
		if (matches.length === 0) return { error: "not_found", usable };
		if (matches.length > 1) return { error: "ambiguous", usable };
		const item = matches[0]!.item;
		const kind = usableAs(item);
		if (kind !== undefined) return { ok: { id: String(item.id), name: String(item.name), kind } };
		if (Number(item?.type) === 1 && fieldValue(item, "password") !== undefined) {
			const username = fieldValue(item, "username");
			return { error: "wrong_user", usable, ...(username === undefined ? {} : { username }) };
		}
		return { error: "not_a_login", usable };
	}

	/** Create an item in the first configured folder. Returns its id and name. */
	async create(item: Record<string, unknown>): Promise<{ id: string; name: string }> {
		const serve = this.#require();
		if (this.config.folders.length === 0) throw new VaultError("not_found", NO_FOLDERS);
		const folders = await this.#folders(serve);
		const first = [...folders.entries()].find(([, name]) => name === this.config.folders[0])?.[0];
		if (first === undefined) throw new VaultError("not_found", `the vault folder "${this.config.folders[0]}" (where new items go) does not exist; create it first`);
		const data = await serve.call<{ id?: unknown; name?: unknown } | undefined>("/object/item", "POST", { ...item, folderId: first, organizationId: null, collectionIds: null });
		if (typeof data?.id !== "string") throw new VaultError("bw_failed", "Bitwarden did not return the new item");
		this.#syncedAt = -Infinity;
		return { id: data.id, name: String(data.name ?? item.name) };
	}

	#emit(): void {
		for (const listener of this.#listeners) {
			try {
				listener();
			} catch (error) {
				console.error("vault listener failed:", error);
			}
		}
	}
}

function ref(item: BwItem, folder: string): VaultItemRef {
	const fields = fieldNames(item);
	const pub = typeof item?.sshKey?.publicKey === "string" && item.sshKey.publicKey ? item.sshKey.publicKey : undefined;
	return {
		id: String(item.id),
		name: String(item.name),
		folder,
		kind: kindOf(item),
		fields,
		...(pub === undefined ? {} : { fingerprint: publicKeyFingerprint(pub) }),
	};
}

export { VaultError };
