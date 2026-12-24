/**
 * The vault, wired: the bw-serve service, the unlock-wait registry, the gate hooks, the tools, the masking guard, and
 * Settings → Vault (on/off, policy, Bitwarden server, API-key or email + master password login).
 *
 * The runtime always exists, so everything that captures it at boot (the masking guard, the gate, the browser, the
 * privileged-identity provider) follows the live state. "Enabled" comes from the `vault` settings section (Settings →
 * Vault). Turning it on or off applies to the next turn without a restart: the `jeffi-vault-tools` extension is replaced in place (it keeps its slot before
 * the gate), the prompt's vault rules follow `enabled`, and the gate's vault hooks refuse vault tools while it is off.
 * See docs/REFERENCE.md "Vault" and src/vault/gate.ts.
 */
import type { GuardVerdict, VaultLoginStep, VaultPendingLogin, VaultServerChoice, VaultSettingsMeta, VaultSettingsValues, VaultStatus, VaultTwoFactorMethod } from "@jeffi/shared/protocol";
import { VAULT_SERVER_URLS } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineExtension, type Extension, type Harness, type Registry } from "@earendil-works/pi-durable";
import type { GateVaultHooks } from "../approvals/gate.ts";
import type { Guard } from "../guard/types.ts";
import type { HostManager } from "../hosts/manager.ts";
import { NOT_SET_UP, VaultError, vaultRuntimeRoot } from "./bw.ts";
import type { FirstContactVault } from "../hosts/first-contact.ts";
import { startPasswordSession } from "../hosts/password.ts";
import { type BwAccountStatus, BwAdmin } from "./bw-admin.ts";
import { BwPasswordLogin, LOGIN_ERRORS } from "./bw-login.ts";
import type { VaultConfig } from "./config.ts";
import { createVaultGateHooks } from "./gate.ts";
import { maskingGuard, SecretMask } from "./mask.ts";
import { VaultService } from "./service.ts";
import { uiAppDataDir, VAULT_SECTION } from "./settings.ts";
import type { SshAgentPool } from "./ssh-agent.ts";
import { SettingsStore } from "../store/settings.ts";
import { createVaultTools } from "./tools.ts";
import { VaultWaits } from "./waits.ts";

export { NOT_SET_UP, VaultError } from "./bw.ts";
export { VaultService } from "./service.ts";

export const VAULT_EXTENSION = "jeffi-vault-tools";

export interface VaultRuntimeOptions {
	dataDir: string;
	/** The shared settings store (the daemon passes its one SettingsStore); absent: opened from `dataDir`. */
	settings?: SettingsStore;
	/** The bw binary for a vault set up in the UI: `bw` on PATH (tests override it). Never from the UI. */
	bwPath?: string;
	/** bw's app data dir for a vault set up in the UI: `<data>/bw` (tests override it). */
	appDataDir?: string;
	/** Environment bw starts from (filtered); default process.env. */
	env?: NodeJS.ProcessEnv;
	/** Where `bw serve`'s private directory goes (tests). */
	runtimeDir?: string;
	ssh?: SshAgentPool;
}

export class VaultRuntime {
	readonly service: VaultService;
	readonly hosts: HostManager;
	readonly #settings: SettingsStore;
	/** True when this runtime opened its own handle (a string dataDir); an injected SettingsStore is closed by its owner. */
	readonly #ownsSettings: boolean;
	readonly bw: BwAdmin;
	readonly mask = new SecretMask();
	readonly #options: VaultRuntimeOptions;
	readonly #env: NodeJS.ProcessEnv;
	#enabled = false;
	#registry: Registry | undefined;
	#waits: VaultWaits | undefined;
	readonly #listeners = new Set<() => void>();
	readonly #settingsListeners = new Set<() => void>();
	#statusJson = "";
	#bwInfo: { installed: boolean; version?: string; account: BwAccountStatus } | undefined;
	#lastError: string | undefined;
	#busy: Promise<unknown> = Promise.resolve();
	/** An email + master password log in waiting for the owner's code (outside #serial: status must keep working). */
	#pending: { login: BwPasswordLogin; info: VaultPendingLogin } | undefined;
	/** Test seam: shorter waits for the email + password log in (bw-login.ts defaults: 90 s per step, 5 min total). */
	loginTimeouts: { stepTimeoutMs?: number; totalTimeoutMs?: number } = {};

	constructor(hosts: HostManager, options: VaultRuntimeOptions) {
		this.#options = options;
		this.#env = options.env ?? process.env;
		this.hosts = hosts;
		this.#ownsSettings = options.settings === undefined;
		this.#settings = options.settings ?? SettingsStore.open(options.dataDir);
		for (const warning of this.#settings.warnings) console.warn(`[vault] ${warning}`);
		const effective = this.#effective();
		this.#enabled = effective.enabled;
		this.service = new VaultService({
			config: effective.config,
			mask: this.mask,
			env: this.#env,
			...(options.runtimeDir === undefined ? {} : { runtimeDir: options.runtimeDir }),
			...(options.ssh === undefined ? {} : { ssh: options.ssh }),
		});
		this.bw = new BwAdmin({ bwPath: () => this.service.config.bwPath, appDataDir: () => this.service.config.appDataDir, env: this.#env });
		hosts.setPrivilegedProvider(async (host, target) => {
			if (!this.#enabled) throw new VaultError("locked", NOT_SET_UP);
			if (host.vaultPassword !== undefined) {
				// A vault login's password, used once for a connection master (src/hosts/password.ts); masked like every vault value.
				const password = await this.service.readField(host.vaultPassword, "password");
				const session = await startPasswordSession(target, password, { runtimeDir: await vaultRuntimeRoot(this.#options.runtimeDir) });
				return { ssh: session.ssh, expiresAt: Date.now() + this.service.config.sshTtlMs, close: () => void session.close() };
			}
			if (host.vaultIdentity === undefined) throw new Error(`host ${host.name} has no vault identity`);
			return this.service.sshIdentity(host.vaultIdentity);
		});
		this.service.onLock(() => hosts.closePrivileged());
		this.service.onChange(() => {
			if (this.service.unlocked) void this.#waits?.release().catch((error) => console.error("[vault] waking parked calls failed:", (error as Error).message));
			this.#emit();
		});
	}

	/** First contact's view of the vault (src/hosts/first-contact.ts): its state and the items matching a target, names only. */
	firstContactVault(): FirstContactVault {
		return {
			state: () => (!this.#enabled ? "off" : this.service.unlocked ? "unlocked" : "locked"),
			candidates: (target) => this.service.targetCandidates(target),
			credential: (selector, user) => this.service.loginCredential(selector, user),
		};
	}

	/** On: its tools and prompt rules are offered, and the owner can unlock it. */
	get enabled(): boolean {
		return this.#enabled;
	}

	/** A copy of the stored policy, so nothing holds the store's cached object. */
	#stored(): VaultSettingsValues {
		return structuredClone(this.#settings.value(VAULT_SECTION));
	}

	#effective(): { enabled: boolean; config: VaultConfig } {
		const s = this.#stored();
		const config: VaultConfig = {
			bwPath: this.#options.bwPath ?? "bw",
			folders: s.folders,
			idleMs: s.idleMinutes * 60_000,
			sshTtlMs: s.sshTtlMinutes * 60_000,
			appDataDir: uiAppDataDir(this.#options.dataDir, this.#options.appDataDir),
		};
		return { enabled: s.enabled, config };
	}

	/** The guard every sink uses: injected vault values are masked before the guard's own redaction. */
	wrapGuard(guard: Guard): Guard {
		return maskingGuard(guard, this.mask);
	}

	/** The tools extension for the current state: the vault tools when on, an empty one (same name, same slot) when off. */
	extension(): Extension {
		return defineExtension({ name: VAULT_EXTENSION, tools: this.#enabled ? createVaultTools(this.service, this.hosts) : [] });
	}

	/** Install the tools extension (call before the gate is installed, so its slot is before the gate). */
	install(registry: Registry): void {
		this.#registry = registry;
		registry.install(this.extension());
	}

	/** The gate hooks: the vault's own while on; while off, vault tools are refused with the "not set up" text. */
	gateHooks(): GateVaultHooks {
		const inner = createVaultGateHooks(this.service);
		return {
			unlocked: () => this.#enabled && this.service.unlocked,
			maskArgs: (tool, args) => inner.maskArgs(tool, args),
			need: (input) => {
				if (this.#enabled) return inner.need(input);
				if (!input.tool.startsWith("vault_")) return undefined;
				const verdict: GuardVerdict = { action: "deny", class: input.verdict.class, rule: "vault.not-set-up", reason: `${NOT_SET_UP[0]!.toUpperCase()}${NOT_SET_UP.slice(1)}.`, hint: "Tell the owner; do not retry." };
				return { verdict };
			},
		};
	}

	/** After the Harness opened: find calls already parked on the unlock (they survive restarts). */
	async start(harness: Harness, context: Context = BACKGROUND_CONTEXT): Promise<void> {
		const waits = new VaultWaits(harness);
		waits.onChange(() => this.#emit());
		await waits.start(context);
		this.#waits = waits;
		void this.refreshBw().catch(() => undefined);
	}

	status(): VaultStatus {
		if (!this.#enabled) return { state: "absent", folders: [], waiting: this.#waits?.list() ?? [] };
		const lockAt = this.service.lockAt;
		const lastError = this.service.lastError;
		return {
			state: this.service.state,
			folders: [...this.service.config.folders],
			waiting: this.#waits?.list() ?? [],
			...(lockAt === undefined ? {} : { lockAt }),
			...(lastError === undefined ? {} : { lastError }),
		};
	}

	/** Called when `status()` may have changed (deduplicated). */
	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Called when `settingsView()` may have changed. */
	onSettingsChange(listener: () => void): () => void {
		this.#settingsListeners.add(listener);
		return () => this.#settingsListeners.delete(listener);
	}

	unlock(password: string): Promise<void> {
		if (!this.#enabled) return Promise.reject(new VaultError("bad_request", NOT_SET_UP));
		return this.service.unlock(password);
	}

	lock(): Promise<void> {
		return this.service.lock();
	}

	// ------------------------------------------------------------------ Settings → Vault

	/** The part of the Settings → Vault view that is not stored (the section's `meta`); bw facts come from the last `refreshBw()`. */
	settingsMeta(): VaultSettingsMeta {
		const s = this.#stored();
		const info = this.#bwInfo;
		const account = info?.account;
		const accountStatus = this.#enabled && this.service.unlocked ? "unlocked" : account === undefined || account.status === "missing" ? "unknown" : account.status === "unlocked" ? "locked" : account.status;
		return {
			server: s.server ?? serverFromUrl(account?.serverUrl),
			bw: { installed: info?.installed ?? false, ...(info?.version === undefined ? {} : { version: info.version }) },
			account: { status: accountStatus, ...(account?.userEmail ? { email: account.userEmail } : {}), ...(account?.serverUrl ? { serverUrl: account.serverUrl } : {}) },
			...(this.#lastError === undefined ? {} : { lastError: this.#lastError }),
			...(this.#pending?.login.alive ? { pendingLogin: { ...this.#pending.info } } : {}),
		};
	}

	/** Ask bw for its version and login state (about a second each); then notify. */
	async refreshBw(): Promise<void> {
		const version = await this.bw.version();
		const account = version === undefined ? ({ status: "missing" } as BwAccountStatus) : await this.bw.status();
		this.#bwInfo = { installed: version !== undefined || (account.status !== "missing" && account.status !== "unknown"), ...(version === undefined ? {} : { version }), account };
		this.#emitSettings();
	}

	/**
	 * Apply what the settings section now holds (the generic settings save has stored it): bw takes a new server only
	 * while logged out (logged in, the choice applies after the next log out), then the policy goes live.
	 */
	async applySavedSettings(): Promise<void> {
		const chosen = this.#stored().server;
		if (chosen !== undefined) {
			const account = await this.bw.status().catch(() => undefined);
			if (account?.status === "unauthenticated" && serverUrl(serverFromUrl(account.serverUrl)) !== serverUrl(chosen)) {
				await this.#serial(() => this.bw.configServer(serverUrl(chosen)));
				await this.refreshBw().catch(() => undefined);
			}
		}
		await this.apply();
	}

	/** Log bw in with a personal API key (locks first). The key is used once and never kept. */
	async login(clientId: string, clientSecret: string): Promise<void> {
		this.#lastError = undefined;
		this.cancelLogin();
		try {
			await this.#serial(async () => {
				const account = await this.bw.status();
				if (account.status === "missing") throw new VaultError("not_installed", "the Bitwarden CLI (bw) is not installed where Jeffi runs");
				if (account.status === "locked" || account.status === "unlocked") throw new VaultError("bad_request", "bw is already logged in; log out first");
				await this.service.lock();
				// The server the owner picked first (only possible while logged out), then the login. Never picked: bw keeps
				// the server it already has (e.g. set by hand), so the key only goes where the owner pointed bw.
				const chosen = this.#stored().server;
				if (chosen !== undefined) await this.bw.configServer(serverUrl(chosen));
				await this.bw.loginApiKey(clientId, clientSecret);
			});
		} catch (error) {
			this.#lastError = error instanceof VaultError ? error.message : "log in failed";
			throw error instanceof VaultError ? error : new VaultError("bw_failed", "log in failed");
		} finally {
			await this.refreshBw().catch(() => undefined);
		}
	}

	/**
	 * Log bw in with email + master password (locks first), like `bw login` in a terminal: see bw-login.ts. Resolves
	 * `code` when bw waits for a two-step or new-device code (send it with `loginCode`), `done` when logged in. The
	 * password goes to bw through a private file and is not kept; the session key bw prints is never read. No unlock
	 * here: the owner unlocks afterwards, so the agent gets vault access only on that deliberate step.
	 */
	async loginPassword(email: string, password: string, method: VaultTwoFactorMethod): Promise<VaultLoginStep> {
		this.#lastError = undefined;
		this.cancelLogin(false);
		try {
			return await this.#serial(async () => {
				const account = await this.bw.status();
				if (account.status === "missing") throw new VaultError("not_installed", "the Bitwarden CLI (bw) is not installed where Jeffi runs");
				if (account.status === "locked" || account.status === "unlocked") throw new VaultError("bad_request", "bw is already logged in; log out first");
				await this.service.lock();
				const chosen = this.#stored().server;
				if (chosen !== undefined) await this.bw.configServer(serverUrl(chosen));
				const { login, step } = await BwPasswordLogin.start({
					bwPath: this.service.config.bwPath,
					env: this.bw.environment(),
					email,
					password,
					method,
					...(this.#options.runtimeDir === undefined ? {} : { runtimeDir: this.#options.runtimeDir }),
					...this.loginTimeouts,
				});
				if (step.step === "code") this.#hold(login, step.kind, email, method);
				return step;
			});
		} catch (error) {
			this.#lastError = error instanceof VaultError ? error.message : "log in failed";
			throw error instanceof VaultError ? error : new VaultError("bw_failed", "log in failed");
		} finally {
			await this.refreshBw().catch(() => undefined);
		}
	}

	/** The code the pending log in waits for; resolves with the next step. Any failure ends the log in. */
	async loginCode(code: string): Promise<VaultLoginStep> {
		const pending = this.#pending;
		if (!pending?.login.alive) throw new VaultError("bad_request", "no log in is waiting for a code; log in again");
		this.#lastError = undefined;
		try {
			const step = await pending.login.answer(code);
			if (step.step === "code") this.#hold(pending.login, step.kind, pending.info.email, pending.info.method);
			else if (this.#pending === pending) this.#pending = undefined;
			return step;
		} catch (error) {
			if (this.#pending === pending) this.#pending = undefined;
			this.#lastError = error instanceof VaultError ? error.message : "log in failed";
			throw error instanceof VaultError ? error : new VaultError("bw_failed", "log in failed");
		} finally {
			await this.refreshBw().catch(() => undefined);
		}
	}

	/** Stop a pending email + password log in (kills bw). */
	cancelLogin(notify = true): void {
		const pending = this.#pending;
		this.#pending = undefined;
		pending?.login.cancel();
		if (pending && notify) this.#emitSettings();
	}

	#hold(login: BwPasswordLogin, kind: "two_factor" | "new_device", email: string, method: VaultTwoFactorMethod): void {
		const same = this.#pending?.login === login;
		const expiresAt = same ? this.#pending!.info.expiresAt : Date.now() + (this.loginTimeouts.totalTimeoutMs ?? 5 * 60_000);
		this.#pending = { login, info: { kind, method, email, expiresAt } };
		if (!same) {
			// bw stops itself at the overall timeout: the view follows.
			void login.exited.then(() => {
				if (this.#pending?.login !== login || !login.expired) return;
				this.#pending = undefined;
				this.#lastError = LOGIN_ERRORS.expired;
				this.#emitSettings();
			});
		}
		this.#emitSettings();
	}

	async logout(): Promise<void> {
		this.#lastError = undefined;
		this.cancelLogin();
		try {
			await this.#serial(async () => {
				await this.service.lock();
				await this.bw.logout();
			});
		} catch (error) {
			this.#lastError = error instanceof VaultError ? error.message : "log out failed";
			throw error instanceof VaultError ? error : new VaultError("bw_failed", "log out failed");
		} finally {
			await this.refreshBw().catch(() => undefined);
		}
	}

	/** Re-read the effective settings and apply them: tools, policy, on/off. */
	async apply(): Promise<void> {
		const effective = this.#effective();
		const was = this.#enabled;
		if (!effective.enabled && was) await this.service.lock();
		await this.service.reconfigure(effective.config);
		this.#enabled = effective.enabled;
		if (was && !this.#enabled) {
			// Calls parked on the unlock wake up first and the gate refuses them with the "not set up" text (with the
			// tools already gone they would only see "tool not available"); then the tools go. Bounded: at most ~5 s.
			await this.#waits?.release().catch(() => undefined);
			for (let i = 0; i < 100 && (this.#waits?.list().length ?? 0) > 0 && !this.#enabled; i++) await new Promise((r) => setTimeout(r, 50));
			if (!this.#enabled) this.#registry?.install(this.extension());
		} else if (!was && this.#enabled) this.#registry?.install(this.extension());
		this.#emit();
		this.#emitSettings();
	}

	/** One account action at a time, never during an unlock. */
	#serial<T>(work: () => Promise<T>): Promise<T> {
		const next = this.#busy.then(work);
		this.#busy = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	/** Resolves once parked-call bookkeeping caught up with the latest task graph (tests). */
	settled(): Promise<void> {
		return this.#waits?.settled() ?? Promise.resolve();
	}

	/**
	 * Stop every bw this runtime started and wait until they have exited: nothing may still write into bw's data dir
	 * once close() resolves (a test, or a restart, may remove or reuse it right away).
	 */
	async close(): Promise<void> {
		const first = this.#pending?.login;
		this.cancelLogin(false);
		await first?.exited;
		// An account action in flight (e.g. a log in starting) runs to its first step; then end whatever it left.
		await this.#busy;
		const second = this.#pending?.login;
		this.cancelLogin(false);
		await second?.exited;
		await this.bw.close();
		await this.#waits?.stop().catch(() => undefined);
		await this.service.close();
		this.#listeners.clear();
		this.#settingsListeners.clear();
		if (this.#ownsSettings) this.#settings.close();
	}

	#emit(): void {
		const json = JSON.stringify(this.status());
		if (json === this.#statusJson) return;
		this.#statusJson = json;
		for (const listener of this.#listeners) {
			try {
				listener();
			} catch (error) {
				console.error("vault status listener failed:", (error as Error).message);
			}
		}
		this.#emitSettings();
	}

	#emitSettings(): void {
		for (const listener of this.#settingsListeners) {
			try {
				listener();
			} catch (error) {
				console.error("vault settings listener failed:", (error as Error).message);
			}
		}
	}
}

function serverUrl(server: VaultServerChoice): string {
	return server.kind === "custom" ? (server.url ?? "") : VAULT_SERVER_URLS[server.kind];
}

/** bw's own server (`bw status` serverUrl; null means bitwarden.com) as a choice, for a vault whose server was never picked. */
function serverFromUrl(url: string | undefined): VaultServerChoice {
	if (url === undefined || url === "") return { kind: "us" };
	const plain = url.replace(/\/+$/, "");
	if (plain === VAULT_SERVER_URLS.us) return { kind: "us" };
	if (plain === VAULT_SERVER_URLS.eu) return { kind: "eu" };
	return { kind: "custom", url: plain };
}
