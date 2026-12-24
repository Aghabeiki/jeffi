/**
 * Browser sessions, one per conversation, started on demand. Caps: `maxSessions` at once, `idleMs` without use,
 * `maxLifetimeMs` per browser (also enforced inside the container, so a browser outlives a crashed server by at most
 * that). On start-up every container this server instance left behind is removed; on close every browser is stopped.
 */
import { join, resolve } from "node:path";
import type { BrowserBackend } from "./backend.ts";
import type { BrowserConfig } from "./config.ts";
import { type BrowserLocale, DEFAULT_LOCALE } from "./locale.ts";
import type { BrowserSessionInfo, FillOutcome } from "@jeffi/shared/protocol";
import { type OwnerFillDeps, OwnerFills } from "./owner-fill.ts";
import { PasskeyGuard, type PasskeyGuardOptions } from "./passkey-guard.ts";
import { BrowserRefusal } from "./actions.ts";
import { BrowserSession } from "./session.ts";

export interface ManagerOptions {
	config: BrowserConfig;
	dataDir: string;
	/** Where containers come from (backend.ts): the Docker CLI or the gatekeeper. */
	backend: BrowserBackend;
	/** The owner's clock and language, asked at each start (Home Assistant may connect after the server boots). Default UTC / en-US. */
	locale?: () => BrowserLocale;
	now?: () => number;
	log?: (line: string) => void;
	/** How often idle/lifetime limits are checked (tests shorten it). */
	sweepMs?: number;
	/** What the passkey guard and the owner's "Fill from vault" need from the vault and the owner's approvals, asked at each use; undefined: the vault is off. */
	vaultAccess?: () => { vault: PasskeyGuardOptions["vault"] & OwnerFillDeps["vault"]; prompts: OwnerFillDeps["prompts"] } | undefined;
}

export class BrowserManager {
	readonly config: BrowserConfig;
	readonly backend: BrowserBackend;
	readonly #options: ManagerOptions;
	readonly #sessions = new Map<string, BrowserSession>();
	readonly #starting = new Map<string, Promise<BrowserSession>>();
	readonly #guards = new Map<string, PasskeyGuard>();
	/** The owner's "Fill from vault" requests, and what the agent is told of them (owner-fill.ts). */
	readonly fills: OwnerFills;
	/** One secret per browser, for as long as it runs: every guard of it (vault off, then on) re-arms the page wrapper with it. */
	readonly #secrets = new WeakMap<BrowserSession, { secret: string; slot: string }>();
	/** Guard starts and stops, one at a time (the vault can be turned on and off quickly). */
	#syncing: Promise<void> = Promise.resolve();
	readonly #listeners = new Set<() => void>();
	readonly #now: () => number;
	#timer: ReturnType<typeof setInterval> | undefined;
	#closed = false;
	#available: string | undefined | null = null;
	/** The reconcile (leftover reap) that succeeded or is running; cleared when the backend could not be asked. */
	#reconciled: Promise<number | undefined> | undefined;

	constructor(options: ManagerOptions) {
		this.#options = options;
		this.config = options.config;
		this.backend = options.backend;
		this.#now = options.now ?? Date.now;
		this.fills = new OwnerFills({ deps: () => options.vaultAccess?.(), onChange: () => this.#emit(), ...(options.now === undefined ? {} : { now: options.now }) });
	}

	/**
	 * Remove what an earlier server left (reap, or the gatekeeper's list + stop) and start the idle sweep. A backend that
	 * cannot be reached yet (the gatekeeper starting after the server) is reconciled on the first contact that works instead.
	 */
	async start(): Promise<number> {
		const removed = (await this.#reconcile(false)) ?? 0;
		if (this.#timer !== undefined) clearInterval(this.#timer);
		this.#timer = setInterval(() => void this.sweep(), this.#options.sweepMs ?? 15_000);
		this.#timer.unref();
		return removed;
	}

	/** The backend now points elsewhere (another mode or host): what was learned about the old one no longer holds. */
	backendMoved(): void {
		this.#available = null;
		this.#reconciled = undefined;
	}

	/** One reconcile at a time, and only until one succeeded. */
	#reconcile(late: boolean): Promise<number | undefined> {
		this.#reconciled ??= this.backend.reconcile().then(
			(removed) => {
				if (removed === undefined) this.#reconciled = undefined;
				else if (late && removed > 0) this.#options.log?.(`browser: removed ${removed} leftover container(s)`);
				return removed;
			},
			() => {
				this.#reconciled = undefined;
				return undefined;
			},
		);
		return this.#reconciled;
	}

	/**
	 * Why browsers cannot start right now, or undefined (cached once it worked). Asked again on every start until it
	 * works; the first time it does, leftovers are reconciled before any browser starts.
	 */
	async unavailable(): Promise<string | undefined> {
		if (this.#available === undefined) return undefined;
		let why = await this.backend.unavailable();
		if (why === undefined && (await this.#reconcile(true)) === undefined) why = "could not list its leftover browsers; will retry";
		this.#available = why;
		return why;
	}

	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	get(conversationId: string): BrowserSession | undefined {
		const session = this.#sessions.get(conversationId);
		return session?.stopped === false ? session : undefined;
	}

	status(): BrowserSessionInfo[] {
		return [...this.#sessions.values()]
			.filter((s) => !s.stopped)
			.map((s) => {
				const tab = s.tabs.get(s.currentTarget);
				return {
					conversationId: s.conversationId,
					url: tab?.url ?? "",
					title: tab?.title ?? "",
					startedAt: s.startedAt,
					lastUsedAt: s.lastUsedAt,
					tabs: s.tabs.size,
					stopsAt: Math.min(s.lastUsedAt + this.config.idleMs, s.startedAt + this.config.maxLifetimeMs),
					screen: s.screen,
					paused: s.fence.paused,
					ownerControl: s.ownerControl,
					...this.#passkeyState(s.conversationId),
					...this.#fillState(s),
				};
			});
	}

	/** The conversation's passkey guard (its notices tell the agent what happened to a page's request), if one runs. */
	passkeys(conversationId: string): PasskeyGuard | undefined {
		return this.#guards.get(conversationId);
	}

	#fillState(session: BrowserSession): { fill?: "approval"; fillResult?: FillOutcome; fillUnavailable?: string } {
		const state = this.fills.state(session.conversationId);
		const result = this.fills.result(session.conversationId);
		const why = this.fills.unavailable(session);
		return { ...(state === undefined ? {} : { fill: state }), ...(result === undefined ? {} : { fillResult: result }), ...(why === undefined ? {} : { fillUnavailable: why }) };
	}

	/** The owner's "Fill from vault" in a conversation's browser (owner-fill.ts). */
	fill(conversationId: string): FillOutcome {
		const session = this.get(conversationId);
		if (session === undefined) return { outcome: "refused", text: "No browser is running in this conversation." };
		session.touch();
		return this.fills.start(session);
	}

	#passkeyState(conversationId: string): { passkey?: "locked" | "approval"; passkeyProblem?: string } {
		const guard = this.#guards.get(conversationId);
		const state = guard?.state();
		const problem = guard?.unavailable();
		return { ...(state === undefined ? {} : { passkey: state }), ...(problem === undefined ? {} : { passkeyProblem: problem }) };
	}

	/** The page guard of a started browser: holds the page's WebAuthn requests for the owner (passkey-guard.ts). */
	async #guard(session: BrowserSession): Promise<void> {
		const deps = this.#options.vaultAccess?.();
		if (this.#guards.has(session.conversationId) || session.stopped) return;
		if (deps === undefined) return this.#options.log?.(`browser: passkey guard off for conversation ${session.conversationId} (the vault is off, or its approvals are not wired)`);
		const anchor = this.#secrets.get(session) ?? { secret: crypto.randomUUID(), slot: `__pk${crypto.randomUUID().replaceAll("-", "")}` };
		this.#secrets.set(session, anchor);
		const guard = await PasskeyGuard.start({ ...deps, ...anchor, conn: session.conn, conversationId: session.conversationId, onChange: () => this.#emit(), ...(this.#options.log === undefined ? {} : { log: this.#options.log }) });
		// the browser ended or the vault went off while the guard was starting: nothing may stay armed
		if (session.stopped || this.#closed || this.#options.vaultAccess?.() === undefined) return void (await guard.stop());
		this.#guards.set(session.conversationId, guard);
		this.#options.log?.(`browser: passkey guard on for conversation ${session.conversationId}`);
		session.onEnd(() => {
			void guard.stop();
			if (this.#guards.get(session.conversationId) === guard) this.#guards.delete(session.conversationId);
		});
	}

	/**
	 * The vault was turned on or off: running browsers get a guard (on) or lose theirs (off) at once, so `Runtime` is only
	 * enabled in them while there is a vault to ask. Browsers that start later read the same switch.
	 */
	syncPasskeys(): Promise<void> {
		this.#syncing = this.#syncing.then(async () => {
			const on = this.#options.vaultAccess?.() !== undefined;
			for (const session of [...this.#sessions.values()]) {
				if (session.stopped || this.#closed) continue;
				const guard = this.#guards.get(session.conversationId);
				if (!on) this.fills.end(session.conversationId);
				if (guard !== undefined && !on) {
					this.#guards.delete(session.conversationId);
					await guard.stop();
				} else if (guard === undefined && on) {
					await this.#guard(session).catch((error: Error) => this.#options.log?.(`browser: passkey guard not started (${error.message})`));
				}
			}
			this.#emit();
		});
		return this.#syncing;
	}

	/** The conversation's browser, started if needed. */
	async ensure(conversationId: string): Promise<{ session: BrowserSession; started: boolean }> {
		if (this.#closed) throw new BrowserRefusal("Jeffi is shutting down");
		const current = this.get(conversationId);
		if (current !== undefined) {
			current.touch();
			return { session: current, started: false };
		}
		let starting = this.#starting.get(conversationId);
		if (starting === undefined) {
			starting = this.#start(conversationId).finally(() => this.#starting.delete(conversationId));
			this.#starting.set(conversationId, starting);
		}
		return { session: await starting, started: true };
	}

	async #start(conversationId: string): Promise<BrowserSession> {
		// Runs synchronously from ensure() before this start is recorded in #starting: every entry there is another one.
		const running = [...this.#sessions.values()].filter((s) => !s.stopped).length + this.#starting.size;
		if (running >= this.config.maxSessions) {
			const others = [...this.#sessions.values()].filter((s) => !s.stopped).map((s) => s.conversationId);
			throw new BrowserRefusal(
				`${this.config.maxSessions} browser${this.config.maxSessions === 1 ? " is" : "s are"} already running (browser.maxSessions; conversation${others.length === 1 ? "" : "s"} ${others.join(", ")}). Stop one, or wait for it to go idle.`,
			);
		}
		const why = await this.unavailable();
		if (why !== undefined) throw new BrowserRefusal(`the browser is not available: ${why}`);
		const session = await BrowserSession.start({
			conversationId,
			config: this.config,
			backend: this.backend,
			dirs: await this.backend.prepare(conversationId, this.#options.locale?.() ?? DEFAULT_LOCALE),
			shotsDir: join(resolve(this.#options.dataDir), "browser", conversationId, "shots"),
			...(this.#options.now === undefined ? {} : { now: this.#options.now }),
			onChange: () => this.#emit(),
			...(this.#options.log === undefined ? {} : { log: this.#options.log }),
		});
		if (this.#closed) {
			await session.stop();
			throw new BrowserRefusal("Jeffi is shutting down");
		}
		await this.#guard(session).catch((error: Error) => this.#options.log?.(`browser: passkey guard not started (${error.message})`));
		this.#sessions.set(conversationId, session);
		session.onEnd(() => {
			this.fills.end(conversationId);
			if (this.#sessions.get(conversationId) === session) this.#sessions.delete(conversationId);
			this.#emit();
		});
		this.#options.log?.(`browser started for conversation ${conversationId} (${session.name})`);
		this.#emit();
		return session;
	}

	async stop(conversationId: string): Promise<boolean> {
		const session = this.#sessions.get(conversationId);
		if (session === undefined) return false;
		this.#sessions.delete(conversationId);
		await session.stop();
		this.#emit();
		return true;
	}

	/** Stop browsers past their idle time or lifetime. */
	async sweep(): Promise<void> {
		const now = this.#now();
		for (const session of [...this.#sessions.values()]) {
			if (session.stopped) {
				this.#sessions.delete(session.conversationId);
				continue;
			}
			const idle = now - session.lastUsedAt >= this.config.idleMs;
			const old = now - session.startedAt >= this.config.maxLifetimeMs;
			if (idle || old) {
				this.#options.log?.(`browser for conversation ${session.conversationId} stopped (${old ? "lifetime cap" : "idle"})`);
				await this.stop(session.conversationId);
			}
		}
	}

	/** Stop every running browser (the owner turned the browser off). */
	async stopAll(): Promise<void> {
		await Promise.allSettled([...this.#starting.values()]);
		for (const id of [...this.#sessions.keys()]) await this.stop(id).catch(() => undefined);
	}

	async close(): Promise<void> {
		this.#closed = true;
		if (this.#timer !== undefined) clearInterval(this.#timer);
		await Promise.allSettled([...this.#starting.values()]);
		await Promise.allSettled([...this.#sessions.values()].map((s) => s.stop()));
		this.#sessions.clear();
		this.#listeners.clear();
	}

	#emit(): void {
		for (const listener of this.#listeners) {
			try {
				listener();
			} catch (error) {
				console.error("[browser] listener failed:", (error as Error).message);
			}
		}
	}
}
