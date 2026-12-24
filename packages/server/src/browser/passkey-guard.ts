/**
 * The page guard: catches the page's own WebAuthn request and holds it until the owner approves this one use (built on
 * this browser's one CDP connection).
 *
 * A passkey wrapper (passkey-shim.ts) is installed in every page and iframe target the browser has: tabs, popups, new
 * tabs, cross-site iframes (browser-level and per-page auto-attach with `waitForDebuggerOnStart`, so no page script runs
 * before the wrapper; every paused target is resumed on every path). Whatever starts a `navigator.credentials.get`
 * (the owner's click in the live view, the agent's click, a page that asks on load, passkey autofill) is held, and then:
 *
 *   the origin is the browser's own (the execution context's) -> the rpId is the page's requested one when it is the host
 *   or a parent domain of it, else the host (`rpIdFor`) -> the vault must be unlocked (the live view says when
 *   it waits for that) -> every passkey in the WHOLE vault (not only the shared folders) for exactly that rpId, narrowed to
 *   the credentials the page allowed, one candidate per credential -> none: the page gets a NotAllowedError and no card;
 *   else the owner gets an approval card (src/approvals/live.ts), picks one if several, and approves or denies -> passkey.ts
 *   loads that credential into a throwaway virtual authenticator, the held call runs natively, the page's own `done` (or the
 *   browser's assertion) ends the window, and the key and the authenticator are gone again on every path (success, error,
 *   timeout, navigation, tab closed, browser stop). `verify` re-checks every tab before an agent action that can start a
 *   sign-in; a tab that could not be guarded is logged (`[passkeys] ...`) and reported (`unavailable`).
 *
 * One request at a time per browser, and a denied one pauses further requests for a while (a page cannot spam cards).
 * `create` (registering a passkey) is refused in the page at once: Jeffi does not store new passkeys.
 *
 * Lifecycle: `start` returns once the targets that already exist are set up (the first navigation cannot beat the wrapper);
 * `stop` (the browser ended, or the vault was turned off while it runs) withdraws what is held and takes the guard out
 * of the targets again: the wrapper is switched off, its script removed, and `Runtime` disabled. `Runtime.enable` is
 * therefore on only while the vault is on and a guard runs; the agent waits for a held request through `outcome`.
 *
 * Honest limits: the wrapper stops normal page code, not a page that kept the native function from a pristine realm
 * (without a loaded credential the authenticator is empty, so such a call fails; during an approved window the page
 * could call the native function itself, once, for its own origin). A frame whose origin differs from its target's URL
 * (a same-site iframe inside a page) is not served. Enabling `Runtime` on guarded targets is what delivers the wrapper's
 * report, and it is the one thing the rest of the browser avoids (a bot-detection fingerprint): the guard therefore
 * only runs while the vault is on.
 */
import { VaultError } from "../vault/bw.ts";
import { attachTarget, type CdpResult } from "./cdp.ts";
import { rpIdFor } from "../vault/passkeys.ts";
import type { VaultService } from "../vault/service.ts";
import type { LivePromptPort } from "../approvals/live.ts";
import type { CdpConnection } from "./cdp.ts";
import { currentOrigin, type PasskeyConn, passkeySignIn, requireOrigin } from "./passkey.ts";
import { fillSiteText } from "./fill.ts";
import { hostOf, reason, releaseTargets, remember, STEP_MS, type Target } from "./passkey-targets.ts";
import { parseShimMessage, shimProbe, shimSource, type ShimNames } from "./passkey-shim.ts";
import { BrowserRefusal } from "./actions.ts";

export interface PasskeyGuardOptions {
	conn: PasskeyConn & Pick<CdpConnection, "waitFor">;
	conversationId: string;
	/** The browser's passkey secret (random, one per browser, the same for every guard of it): authorises re-arming the page wrapper. */
	secret: string;
	/** The random `window` property the wrapper's re-arm function sits on (one per browser, like the secret). */
	slot: string;
	vault: Pick<VaultService, "unlocked" | "onChange" | "passkeyCandidates" | "passkey">;
	/** The server log (lines are prefixed `[passkeys]`): every refusal and every target that could not be guarded. */
	log?: (line: string) => void;
	prompts: LivePromptPort;
	/** The state the live view shows changed. */
	onChange: () => void;
	/** How long the key may stay loaded after the approval (default 120 s). */
	windowMs?: number;
	/** How long a held request waits for the owner to unlock the vault (default 2 min). */
	unlockWaitMs?: number;
	/** How long further requests are refused after the owner denied one (default 5 s). */
	cooldownMs?: number;
	now?: () => number;
}

type Phase = "locked" | "approval" | "window";

/** One held page request. */
interface Held {
	sessionId: string;
	contextId: number;
	id: string;
	abort: AbortController;
	phase: Phase;
	answered: boolean;
	/** The page was let run natively: only then does its `done` count. */
	granted: boolean;
	/** The page's `done` (true: its native call signed in) ends the window. */
	finish: (ok: boolean) => void;
	done: Promise<boolean>;
}

const PROBE_MS = 800;
const VERIFY_MS = 2_500;
const MAX_NOTICES = 20;
const MAX_CONTEXTS = 2_000;
/** Fixed text the page and the agent get; never a protocol error (it could echo a request). */
const UNAVAILABLE = "passkeys are unavailable in this tab";

export class PasskeyGuard {
	readonly #o: PasskeyGuardOptions;
	readonly #names: ShimNames;
	readonly #targets = new Map<string, Target>();
	readonly #byTarget = new Map<string, string>();
	readonly #contexts = new Map<string, string>();
	/** Sessions already set up, and page calls already taken (`target:id`): one target can be seen through two sessions. */
	readonly #seen = new Set<string>();
	readonly #calls = new Set<string>();
	readonly #notices: string[] = [];
	readonly #offs: (() => void)[] = [];
	/** Kept until the end of `stop`: a target that attaches meanwhile (frozen at start) must still be resumed. */
	#offAttach: (() => void) | undefined;
	/** Target setups in flight: `start` waits for the ones that began before it returned. */
	readonly #setups = new Set<Promise<void>>();
	#held: Held | undefined;
	/** The held request's whole run (vault wait, card, window): what `outcome` waits for. */
	#running: Promise<void> | undefined;
	#coolUntil = 0;
	#stopped = false;

	constructor(options: PasskeyGuardOptions) {
		this.#o = options;
		this.#names = { secret: options.secret, slot: options.slot, bind: `__pk${crypto.randomUUID().replaceAll("-", "")}`, res: `__pk${crypto.randomUUID().replaceAll("-", "")}` };
	}

	/** Attach to every target, and keep guarding new ones. */
	static async start(options: PasskeyGuardOptions): Promise<PasskeyGuard> {
		const guard = new PasskeyGuard(options);
		guard.#listen();
		await options.conn.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, undefined, STEP_MS);
		// a setup can start the next one (an iframe of a page): wait until none is left
		while (guard.#setups.size > 0) await Promise.all([...guard.#setups]);
		return guard;
	}

	/** What the live view shows: waiting for the vault to be unlocked, or for the owner's answer. */
	state(): "locked" | "approval" | undefined {
		const phase = this.#held?.phase;
		return phase === "locked" || phase === "approval" ? phase : undefined;
	}

	/** What happened to the page's requests since the last call (each once): the agent hears it with its next action's result. */
	takeNotices(): string[] {
		return this.#notices.splice(0);
	}

	/** Whether a page's request is held right now (the agent's actions wait for it: see `outcome`). */
	pending(): boolean {
		return this.#running !== undefined;
	}

	/**
	 * Wait until the held request has ended (signed in, denied, expired, refused): its notice is then ready for the agent.
	 * Bounded by the request's own limits (unlock wait, approval expiry, the signing window); `signal` cancels the wait only.
	 * `graceMs`: how long to wait for a request an action may have just started (0: only a request already held).
	 */
	async outcome(signal?: AbortSignal, graceMs = 0): Promise<boolean> {
		// An action that can start a sign-in (a click) gets a moment: the page's request may arrive just after it returned.
		if (this.#running === undefined && graceMs > 0 && signal?.aborted !== true) await new Promise((resolve) => setTimeout(resolve, graceMs));
		const running = this.#running;
		if (running === undefined || signal?.aborted === true) return false;
		await new Promise<void>((resolve) => {
			const end = () => {
				signal?.removeEventListener("abort", end);
				resolve();
			};
			signal?.addEventListener("abort", end, { once: true });
			void running.then(end);
		});
		return true;
	}

	/**
	 * The browser is going away, or the vault was turned off: withdraw what is held, stop listening, and take the wrapper
	 * out of the targets (best effort, bounded; nothing to do on a closed connection). Idempotent.
	 */
	async stop(): Promise<void> {
		if (this.#stopped) return;
		this.#stopped = true;
		this.#held?.abort.abort();
		await this.#running?.catch(() => undefined); // the signing window removes its virtual authenticator and key before the pages go native
		const { conn } = this.#o;
		// Setups and checks in flight finish first (they issue no arming step any more, and resume what is paused); the
		// listeners stay until then, so every context they arm is known and gets switched off below.
		while (this.#setups.size > 0) await Promise.allSettled([...this.#setups]);
		for (const off of this.#offs.splice(0)) off();
		await releaseTargets(conn, this.#names, this.#targets, this.#contexts);
		this.#offAttach?.();
		this.#offAttach = undefined;
		this.#targets.clear();
		this.#contexts.clear();
	}

	#listen(): void {
		const { conn } = this.#o;
		const on = (method: string, handler: (params: CdpResult, sessionId: string | undefined) => void) => this.#offs.push(conn.on(method, handler));
		this.#offAttach = conn.on("Target.attachedToTarget", (p, sid) => this.#attached(p, sid));
		on("Target.detachedFromTarget", (p) => this.#detached(String(p.sessionId)));
		on("Runtime.executionContextCreated", (p, sid) => this.#contextCreated(sid, p.context));
		on("Runtime.executionContextDestroyed", (p, sid) => this.#contextGone(sid, p.executionContextId));
		on("Runtime.executionContextsCleared", (_p, sid) => this.#contextsCleared(sid));
		on("Page.frameNavigated", (p, sid) => {
			const frame = p.frame as { parentId?: string; url?: unknown } | undefined;
			const target = sid === undefined ? undefined : this.#targets.get(sid);
			if (target !== undefined && frame?.parentId === undefined && typeof frame?.url === "string") target.url = frame.url; // for the host in the "unavailable" note
		});
		on("Runtime.bindingCalled", (p, sid) => this.#binding(p, sid));
		on("Page.loadEventFired", (_p, sid) => {
			const target = sid === undefined ? undefined : this.#targets.get(sid);
			if (sid !== undefined && target !== undefined) void this.#check(sid, target);
		});
		this.#offs.push(conn.onClose(() => void this.stop()));
	}

	// ------------------------------------------------------------------ targets

	#attached(params: CdpResult, parentSessionId: string | undefined): void {
		this.#adopt(String(params.sessionId), (params.targetInfo ?? {}) as { type?: string; targetId?: string; url?: string }, params.waitingForDebugger === true, parentSessionId);
	}

	/** A session we were attached to (by auto-attach, or by `verify`): set it up once. */
	#adopt(sessionId: string, info: { type?: string; targetId?: string; url?: string }, paused: boolean, parentSessionId?: string): void {
		if (this.#seen.has(sessionId)) return;
		remember(this.#seen, sessionId);
		const targetId = String(info.targetId ?? sessionId);
		const type = String(info.type ?? "");
		const known = this.#byTarget.get(targetId);
		// A target first seen by the browser-level auto-attach has no parent yet: the page-level attach names it.
		if (known !== undefined && parentSessionId !== undefined) {
			const existing = this.#targets.get(known);
			if (existing !== undefined) existing.parentSessionId ??= parentSessionId;
		}
		const guarded = !this.#stopped && (type === "page" || type === "iframe") && known === undefined;
		let target: Target | undefined;
		if (guarded) {
			target = { targetId, type, url: String(info.url ?? ""), ...(parentSessionId === undefined ? {} : { parentSessionId }), ready: false, done: Promise.resolve(), scripts: [] };
			this.#targets.set(sessionId, target);
			this.#byTarget.set(targetId, sessionId);
		}
		const setup = this.#setup(sessionId, target, paused).finally(() => this.#setups.delete(setup));
		this.#setups.add(setup);
		if (target !== undefined) target.done = setup;
	}

	/**
	 * Setup: a target that waits for the debugger (a popup without an opener, `target=_blank`) answers no
	 * `Runtime.*` command until it is resumed, so its commands are queued and the resume goes right behind them; any other
	 * target gets its commands one after the other, then the resume. Every target is resumed (workers too), or it would
	 * stay frozen. A step that fails leaves a fixed-text `problem` (never the protocol's words) and a log line.
	 */
	async #setup(sessionId: string, target: Target | undefined, paused: boolean): Promise<void> {
		const { conn } = this.#o;
		let failure: string | undefined;
		const run = (method: string, params: Record<string, unknown>) =>
			this.#step(sessionId, target, method, params).then(
				() => undefined,
				(error: unknown) => (failure ??= reason(method, error)),
			);
		const resume = () => conn.send("Runtime.runIfWaitingForDebugger", {}, sessionId, STEP_MS).then(() => undefined, () => undefined); // The target can detach while the resume is in flight.
		const steps = target === undefined || this.#stopped ? [] : this.#steps();
		if (paused) await Promise.all([...steps.map(([method, params]) => run(method, params)), resume()]);
		else {
			for (const [method, params] of steps) if (!this.#stopped) await run(method, params); // once stopped, nothing arms any more
			await resume();
		}
		if (target === undefined) return;
		target.problem = failure;
		target.ready = failure === undefined;
		if (failure !== undefined) this.#notGuarded(target);
	}

	/** One protocol step on a target; the wrapper's script identifier is kept to remove it again. */
	async #step(sessionId: string, target: Target | undefined, method: string, params: Record<string, unknown>): Promise<void> {
		if (this.#stopped) return; // a stopped guard arms nothing (its own cleanup does not come through here)
		const result = (await this.#o.conn.send(method, params, sessionId, STEP_MS)) as { identifier?: unknown } | undefined;
		if (method === "Page.addScriptToEvaluateOnNewDocument" && target !== undefined && typeof result?.identifier === "string") target.scripts.push(result.identifier);
	}

	#notGuarded(target: Target): void {
		this.#log(`${target.type} target ${target.targetId.slice(0, 8)} is not guarded: ${target.problem}`);
		this.#o.onChange(); // the live view shows it
	}

	#log(line: string): void {
		this.#o.log?.(`[passkeys] ${line}`);
	}

	#steps(): [string, Record<string, unknown>][] {
		return [
			["Runtime.enable", {}],
			["Runtime.addBinding", { name: this.#names.bind }],
			["Page.enable", {}],
			["Page.addScriptToEvaluateOnNewDocument", { source: shimSource(this.#names), runImmediately: true }],
			["Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }],
		];
	}

	#detached(sessionId: string): void {
		const target = this.#targets.get(sessionId);
		if (target === undefined) return;
		this.#targets.delete(sessionId);
		if (this.#byTarget.get(target.targetId) === sessionId) this.#byTarget.delete(target.targetId);
		this.#contextsCleared(sessionId);
		if (this.#held?.sessionId === sessionId) this.#held.abort.abort();
	}

	/**
	 * Guard state of one target (`checkTab`): re-run a failed setup, probe the main world, install the
	 * wrapper again if it is native. Bounded; a busy page keeps its state; never throws.
	 */
	#check(sessionId: string, target: Target): Promise<void> {
		const run = this.#checkNow(sessionId, target).finally(() => this.#setups.delete(run));
		this.#setups.add(run); // `stop` waits for it, so it cannot arm after the cleanup
		return run;
	}

	async #checkNow(sessionId: string, target: Target): Promise<void> {
		await target.done;
		if (this.#stopped) return;
		const { conn } = this.#o;
		const probe = async () => ((await conn.send("Runtime.evaluate", { expression: shimProbe(this.#names), returnByValue: true }, sessionId, PROBE_MS)) as { result?: { value?: unknown } }).result?.value;
		const was = target.problem;
		try {
			if (!target.ready) await this.#setup(sessionId, target, false);
			const setupFailed = target.problem;
			let verdict = await probe();
			if (verdict === "native") {
				// the shim took the binding off `window` when it ran: only a fresh add puts it back for the script below
				await this.#step(sessionId, target, "Runtime.removeBinding", { name: this.#names.bind });
				await this.#step(sessionId, target, "Runtime.addBinding", { name: this.#names.bind });
				// runImmediately runs in every frame of the page (and removes the raw binding there), unlike one Runtime.evaluate
				await this.#step(sessionId, target, "Page.addScriptToEvaluateOnNewDocument", { source: shimSource(this.#names), runImmediately: true });
				verdict = await probe();
			}
			target.problem = setupFailed ?? (verdict === "ok" || verdict === "na" ? undefined : "the page's passkey hook could not be installed");
			target.ready = target.problem === undefined;
			if (was !== undefined && target.problem === undefined) this.#o.onChange(); // the live view drops the note
		} catch (error) {
			if (/timed out/i.test(String((error as Error)?.message))) return; // a busy page (an alert, a hung script): its state stays as it was
			target.problem = reason("the check", error);
			target.ready = false;
		}
		if (target.problem !== undefined) this.#notGuarded(target);
	}

	/**
	 * Before an action that can start a sign-in (`verify`): every page and iframe target is attached, set up and
	 * wrapped; what is not gets repaired. Bounded (`timeoutMs`), never throws.
	 */
	async verify(timeoutMs = VERIFY_MS): Promise<void> {
		if (this.#stopped) return;
		const { conn } = this.#o;
		const work = (async () => {
			// the page sessions' own auto-attach may still be running: let it finish, so no second session is attached to its iframes
			await Promise.all([...this.#setups]);
			const found = (await conn.send("Target.getTargets", {}, undefined, STEP_MS)) as { targetInfos?: { targetId?: string; type?: string; url?: string }[] };
			if (this.#stopped) return;
			const list = (Array.isArray(found.targetInfos) ? found.targetInfos : []).filter((t) => t?.type === "page" || t?.type === "iframe");
			await Promise.all(
				list.map(async (info) => {
					try {
						let sessionId = this.#byTarget.get(String(info.targetId));
						if (sessionId === undefined || !this.#targets.has(sessionId)) {
							// never attached to (or the attach was lost): attach now; the attach event runs the setup
							const attached = await attachTarget(conn, String(info.targetId), STEP_MS);
							if (attached === undefined) return;
							sessionId = attached;
							// the attach event normally arrived before the reply; if not, wait for it (bounded), no polling
							if (!this.#seen.has(sessionId)) await conn.waitFor("Target.attachedToTarget", { filter: (p) => p.sessionId === sessionId, timeoutMs: 500 }).catch(() => undefined);
							this.#adopt(sessionId, info, false);
							await Promise.all([...this.#setups]);
						}
						const target = this.#targets.get(sessionId);
						if (target === undefined) return;
						if (typeof info.url === "string" && info.url !== "") target.url = info.url;
						await this.#check(sessionId, target);
					} catch {
						// intentional: one target that vanished mid-check must not stop the others.
					}
				}),
			);
		})();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([work, new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
		} catch (error) {
			this.#log(`checking the browser's tabs failed: ${reason("Target.getTargets", error)}`);
		} finally {
			clearTimeout(timer);
		}
	}

	/** "passkeys unavailable in this tab: <why> (<host>)" while a target is not guarded; undefined otherwise. */
	unavailable(): string | undefined {
		const out = new Set<string>();
		for (const target of this.#targets.values()) {
			if (target.problem === undefined) continue;
			const host = hostOf(target.url);
			out.add(`passkeys unavailable in this tab: ${target.problem}${host === "" ? "" : ` (${host})`}`);
		}
		return out.size === 0 ? undefined : [...out].join("; ");
	}

	// ------------------------------------------------------------------ contexts (the browser's own word for an origin)

	#contextCreated(sessionId: string | undefined, context: { id?: unknown; origin?: unknown } | undefined): void {
		if (sessionId === undefined || typeof context?.id !== "number" || typeof context.origin !== "string") return;
		const key = `${sessionId}:${context.id}`;
		if (this.#contexts.size >= MAX_CONTEXTS && !this.#contexts.has(key)) this.#contexts.delete(this.#contexts.keys().next().value!);
		this.#contexts.set(key, context.origin);
	}

	#contextGone(sessionId: string | undefined, contextId: unknown): void {
		if (sessionId === undefined) return;
		this.#contexts.delete(`${sessionId}:${contextId}`);
		if (this.#held?.sessionId === sessionId && this.#held.contextId === contextId) this.#held.abort.abort();
	}

	#contextsCleared(sessionId: string | undefined): void {
		for (const key of [...this.#contexts.keys()]) if (key.startsWith(`${sessionId}:`)) this.#contexts.delete(key);
		if (sessionId !== undefined && this.#held?.sessionId === sessionId) this.#held?.abort.abort();
	}

	// ------------------------------------------------------------------ the page's requests

	#binding(params: CdpResult, sessionId: string | undefined): void {
		if (params.name !== this.#names.bind || sessionId === undefined || this.#stopped) return; // a request that arrives while stopping is released by the switch-off
		const message = parseShimMessage(params.payload);
		if (message === undefined) return;
		const target = this.#targets.get(sessionId);
		const request = { sessionId, contextId: Number(params.executionContextId), id: message.id };
		if (target === undefined) {
			// a page we do not guard answers through a wrapper we installed: never leave its call hanging
			if (message.op === "get") {
				this.#log(`a page asked for a passkey from a session that is not guarded; refused`);
				void this.#refuse(request, UNAVAILABLE);
			}
			return;
		}
		const held = this.#held;
		const mine = held !== undefined && held.id === message.id && held.sessionId === sessionId;
		if (message.op === "create") {
			this.#log(`${hostOf(target.url)}: a page tried to register a new passkey; refused`);
			return this.#note("a page tried to register a new passkey; refused (Jeffi does not store new passkeys)");
		}
		if (message.op === "abort") return mine ? held.abort.abort() : undefined;
		// The page's own report ends the window (`done`): signed in, or it gave up. Only for the call that was let run.
		if (message.op === "done") return mine && held.granted ? held.finish(message.ok) : mine && !message.ok ? held.abort.abort() : undefined;
		// Two sessions on one target can report one call: the first wins.
		const key = `${target.targetId}:${message.id}`;
		if (this.#calls.has(key)) return;
		remember(this.#calls, key);
		void this.#serve(target, { ...request, rpId: message.rpId, allow: message.allow }).catch(() => this.#refuse(request, "the passkey sign-in failed"));
	}

	async #serve(target: Target, request: { sessionId: string; contextId: number; id: string; rpId: string | null; allow: string[] }): Promise<void> {
		const refuse = (text: string, notice = true) => {
			this.#log(`${hostOf(target.url) || "a page"}: passkey request refused: ${text}`);
			return this.#refuse(request, text, notice);
		};
		if (!target.ready) return refuse(UNAVAILABLE + (target.problem === undefined ? "" : ` (${target.problem})`));
		const origin = this.#contexts.get(`${request.sessionId}:${request.contextId}`);
		if (origin === undefined) return refuse("the page origin is unknown");
		const site = rpIdFor(origin, request.rpId);
		if (!site.ok) return refuse(site.why);
		if (this.#held !== undefined) return refuse("another passkey request is already in progress in this browser");
		if (this.#now() < this.#coolUntil) return refuse("a passkey sign-in was just denied; try again in a moment", false);
		this.#log(`${site.host} asked for a passkey (rpId ${site.rpId}${request.allow.length > 0 ? `, ${request.allow.length} allowed credential(s)` : ""})`);
		let finish!: (ok: boolean) => void;
		const done = new Promise<boolean>((resolve) => (finish = resolve));
		const held: Held = { sessionId: request.sessionId, contextId: request.contextId, id: request.id, abort: new AbortController(), phase: "locked", answered: false, granted: false, finish, done };
		this.#held = held;
		const running = this.#run(held, target, { origin, host: site.host, rpId: site.rpId, allow: request.allow.map((a) => Buffer.from(a, "base64")) });
		this.#running = running;
		await running;
	}

	async #run(held: Held, target: Target, site: Site): Promise<void> {
		try {
			await this.#decide(held, target, site);
		} catch (error) {
			const text = error instanceof BrowserRefusal || error instanceof VaultError ? error.message : "the passkey sign-in failed";
			this.#log(`${site.host}: passkey request refused: ${text}`);
			this.#note(text);
			await this.#answer(held, false, text);
		} finally {
			this.#held = undefined;
			this.#running = undefined;
			this.#o.onChange();
		}
	}

	/** Vault -> candidates -> owner -> the one load-sign-cleanup window. Throws a refusal with the text the page and the agent get. */
	async #decide(held: Held, target: Target, site: Site): Promise<void> {
		const { vault, prompts, conversationId } = this.#o;
		this.#setPhase(held, "locked");
		await this.#untilUnlocked(held.abort.signal);
		const candidates = await vault.passkeyCandidates(site.rpId, site.allow);
		if (candidates.length === 0) throw new BrowserRefusal(`no passkey for ${site.rpId} in the vault${site.allow.length > 0 ? " (among the credentials the page named)" : ""}`);
		// The frame's origin is the browser's; the card must not be shown for a page that is no longer (or never was) there.
		await requireOrigin(this.#o.conn, target.targetId, site.origin);
		// A frame of another site: the card names the page that embeds it too, as the browser reports it (never the page).
		const top = await this.#topPage(target);
		this.#setPhase(held, "approval");
		const other = site.rpId === site.host ? "" : ` (passkey domain ${site.rpId})`;
		const answer = await prompts.ask(
			{
				conversationId,
				tool: "browser.passkey",
				summary: `Sign in to ${fillSiteText(site.host, top === undefined ? undefined : hostOf(top.origin))}${other} with a vault passkey`,
				arguments: { origin: site.origin, rpId: site.rpId, ...(top === undefined ? {} : { topOrigin: top.origin }) },
				verdict: { action: "ask", class: "write", rule: "browser.passkey", reason: "Every use of a vault passkey needs your approval." },
				vault: {
					action: "passkey",
					text: candidates.length === 1 ? `Use the passkey "${candidates[0]!.label}" of vault item "${candidates[0]!.itemName}" for ${site.rpId}.` : `Pick the passkey to use for ${site.rpId}.`,
					items: candidates.map((c) => c.label),
					// The pick travels as the candidate's position: a credential id can be long, and answers with a long `choice` are dropped.
					...(candidates.length > 1 ? { choices: candidates.map((c, i) => ({ id: String(i), label: c.label })) } : {}),
					perUse: true,
				},
				browser: { action: "passkey", origin: site.origin },
			},
			held.abort.signal,
		);
		if (answer.kind === "denied") this.#coolUntil = this.#now() + (this.#o.cooldownMs ?? 5_000);
		if (answer.kind !== "approved") throw new BrowserRefusal(REFUSED[answer.kind]);
		const picked = candidates.length === 1 ? candidates[0] : /^\d+$/.test(answer.choice ?? "") ? candidates[Number(answer.choice)] : undefined;
		if (picked === undefined) throw new BrowserRefusal("no vault passkey was picked");
		if (top !== undefined) await requireOrigin(this.#o.conn, top.targetId, top.origin);
		held.phase = "window";
		this.#o.onChange();
		if (this.#targets.get(held.sessionId) !== target) throw new BrowserRefusal("the page was closed before the sign-in finished");
		const done = await passkeySignIn({
			conn: this.#o.conn,
			tab: { targetId: target.targetId, sessionId: held.sessionId },
			vault,
			rpId: site.rpId,
			item: picked.itemId,
			credential: picked.credentialId,
			origin: site.origin,
			trigger: () => this.#answer(held, true, ""),
			stop: held.abort.signal,
			done: held.done,
			...(this.#o.windowMs === undefined ? {} : { timeoutMs: this.#o.windowMs }),
		});
		this.#log(`${site.host}: signed in with a vault passkey`);
		this.#note(done.text);
	}

	/** For an iframe target: the page at the top of its frame chain and its current origin from the browser; undefined for a page. */
	async #topPage(target: Target): Promise<{ targetId: string; origin: string } | undefined> {
		let top = target;
		for (let depth = 0; top.type === "iframe"; depth++) {
			const parent = depth < 8 && top.parentSessionId !== undefined ? this.#targets.get(top.parentSessionId) : undefined;
			if (parent === undefined) throw new BrowserRefusal("the page that embeds this frame is unknown");
			top = parent;
		}
		return top === target ? undefined : { targetId: top.targetId, origin: await currentOrigin(this.#o.conn, top.targetId) };
	}

	async #untilUnlocked(signal: AbortSignal): Promise<void> {
		const { vault, unlockWaitMs = 120_000 } = this.#o;
		if (vault.unlocked) return;
		await new Promise<void>((resolve, reject) => {
			const end = (error?: BrowserRefusal) => {
				clearTimeout(timer);
				off();
				signal.removeEventListener("abort", onAbort);
				if (error === undefined) resolve();
				else reject(error);
			};
			const onAbort = () => end(new BrowserRefusal(REFUSED.withdrawn));
			const off = vault.onChange(() => vault.unlocked && end());
			const timer = setTimeout(() => end(new BrowserRefusal("the vault stayed locked, so the passkey request was refused")), unlockWaitMs);
			signal.addEventListener("abort", onAbort, { once: true });
			if (signal.aborted) onAbort();
		});
	}

	#now(): number {
		return this.#o.now?.() ?? Date.now();
	}

	#setPhase(held: Held, phase: Phase): void {
		held.phase = phase;
		this.#o.onChange();
	}

	/** Answer the held page call (allow: run natively; else NotAllowedError with this text), once. */
	async #answer(held: Held, ok: boolean, text: string): Promise<void> {
		if (held.answered) return;
		held.answered = true;
		held.granted = ok;
		const expression = `window[${JSON.stringify(this.#names.res)}](${JSON.stringify(held.id)}, ${ok}, ${JSON.stringify(text)})`;
		await this.#o.conn.send("Runtime.evaluate", { expression, contextId: held.contextId }, held.sessionId, STEP_MS).catch(() => undefined); // The page may have navigated: its call is gone with it.
	}

	/** Refuse a request that never became the held one. */
	#refuse(request: { sessionId: string; contextId: number; id: string }, text: string, notice = true): Promise<void> {
		if (notice) this.#note(text);
		return this.#answer({ ...request, abort: new AbortController(), phase: "locked", answered: false, granted: false, finish: () => undefined, done: Promise.resolve(false) }, false, text);
	}

	#note(text: string): void {
		if (this.#notices.length >= MAX_NOTICES) this.#notices.shift();
		this.#notices.push(text);
	}
}

interface Site {
	origin: string;
	host: string;
	rpId: string;
	allow: Buffer[];
}

const REFUSED = {
	denied: "the owner denied the passkey sign-in",
	expired: "the owner did not answer the passkey request in time",
	withdrawn: "the page left or gave up before the passkey sign-in was approved",
} as const;
