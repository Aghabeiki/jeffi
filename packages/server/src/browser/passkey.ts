/**
 * The one load-sign-cleanup path of a vault passkey. The page
 * guard (passkey-guard.ts) calls it once the owner approved this one use of one vault item for one origin; the guard's
 * `trigger` lets the page's own, held `navigator.credentials.get` run.
 *
 * The credential exists in the browser only inside one bounded window that this function owns:
 *   check the tab is still on the approved origin -> load the credential into a throwaway virtual authenticator ->
 *   `trigger` (the page's own `navigator.credentials.get` then signs) -> the browser's `credentialAsserted` ends the
 *   window at once (presence simulation off, credential and authenticator removed) -> only then let the page settle.
 *   Cleanup runs on every path: success, error, timeout, tab closed, connection lost, navigation to another origin, a
 *   registration attempt. If the authenticator cannot be removed on a live tab the tab is closed, so nothing stays
 *   armed (a closed tab is never settled).
 *
 * - The origin is the one the owner approved; the tab's URL as CDP reports it must equal it before the vault is read
 *   and again right before the key is added, and a main-frame navigation to any other origin ends the window. Only a
 *   passkey whose rpId is exactly the page's host is loaded (vault/passkeys.ts); the browser serves a credential only
 *   to a page asking for exactly that rpId.
 * - The private key goes from the vault to `WebAuthn.addCredential` and nowhere else; every failure is fixed text (a
 *   protocol error could echo a request), and no CDP event's params are kept (`credentialAsserted` carries the key).
 * - The window is armed on the target (CDP session) whose page asked: a tab, a popup or a cross-site iframe. A frame
 *   whose origin differs from its target's URL (a same-site iframe inside a page) fails the origin check: not served.
 * - Presence simulation is off while the key is loaded and only switched on right before `trigger`, after the
 *   `credentialAdded` / `credentialAsserted` listeners exist, so the key cannot sign before it is watched.
 */
import { VaultError } from "../vault/bw.ts";
import type { VaultService } from "../vault/service.ts";
import { rpIdFor } from "../vault/passkeys.ts";
import { BrowserRefusal } from "./actions.ts";

/** The slice of CdpConnection this needs (tests pass a fake). */
export interface PasskeyConn {
	send(method: string, params?: Record<string, unknown>, sessionId?: string, timeoutMs?: number): Promise<unknown>;
	on(method: string, listener: (params: Record<string, unknown>, sessionId: string | undefined) => void): () => void;
	onClose(listener: () => void): () => void;
}

export interface PasskeyOptions {
	conn: PasskeyConn;
	/** The target the page asked from, and its CDP session: the authenticator lives there. */
	tab: { targetId: string; sessionId: string };
	vault: Pick<VaultService, "passkey">;
	/** The rpId the page asked for (`rpIdFor`): only a credential for exactly it is loaded. */
	rpId: string;
	/** The vault item and the exact credential in it (the approval named them). */
	item: string;
	credential: string;
	/** The origin the owner approved; the tab must be on it throughout. */
	origin: string;
	/** Lets the page's held `navigator.credentials.get` run natively; called once the key is loaded and watched. */
	trigger: () => Promise<void>;
	/** Runs after a successful, fully cleaned-up assertion (let the page settle); optional. */
	settle?: () => Promise<void>;
	/** Aborted when the page gives up on its call (or leaves): ends the window at once. */
	stop?: AbortSignal;
	/** The page's own report that its native `get` finished (true: it signed in): ends the window at once, like the browser's `credentialAsserted`. */
	done?: Promise<boolean>;
	/** How long the page may take to finish the assertion; default 120 s. */
	timeoutMs?: number;
}

const STEP_MS = 5_000;
const CLEANUP_MS = 3_000;
const DEFAULT_WAIT_MS = 120_000;
/** One passkey window per browser at a time: the authenticator is per tab, the outcome belongs to one call. */
const active = new WeakSet<object>();

type Reason = "asserted" | "registered" | "moved" | "tab" | "closed" | "timeout" | "page";

export async function passkeySignIn(options: PasskeyOptions): Promise<{ text: string; origin: string }> {
	// Taken before the first await: two calls in the same tick cannot both pass.
	if (active.has(options.conn)) throw new BrowserRefusal("another passkey sign-in is in progress in this browser");
	active.add(options.conn);
	try {
		return await signIn(options);
	} finally {
		active.delete(options.conn);
	}
}

async function signIn(options: PasskeyOptions): Promise<{ text: string; origin: string }> {
	const { conn, tab, vault, origin } = options;
	await requireOrigin(conn, tab.targetId, origin);
	const site = rpIdFor(origin, options.rpId);
	if (!site.ok) throw new BrowserRefusal(site.why);

	let enabled = false;
	let authenticatorId: string | undefined;
	let credentialSent = false;
	let grant: Awaited<ReturnType<VaultService["passkey"]>> | undefined;
	let signCount: number | undefined;
	let cleaned = true;
	let failed = false;
	const stops: (() => void)[] = [];
	const ended = endOf(conn, tab, origin, options.timeoutMs ?? DEFAULT_WAIT_MS, stops, (params) => {
		// The browser reported the assertion: the key has done its one job, stop it signing anything else right now.
		const credential = params.credential as { signCount?: unknown } | undefined;
		if (typeof credential?.signCount === "number") signCount = credential.signCount;
		if (authenticatorId !== undefined) void conn.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId, enabled: false }, tab.sessionId, CLEANUP_MS).catch(() => undefined);
	});
	void options.done?.then((ok) => ended.finish(ok ? "asserted" : "page"));
	const stop = options.stop;
	if (stop !== undefined) {
		const onStop = () => ended.finish("page");
		if (stop.aborted) onStop();
		else {
			stop.addEventListener("abort", onStop, { once: true });
			stops.push(() => stop.removeEventListener("abort", onStop));
		}
	}
	try {
		grant = await vault.passkey(site.rpId, options.item, options.credential);
		await requireOrigin(conn, tab.targetId, origin);
		ended.check();
		enabled = true;
		await conn.send("WebAuthn.enable", { enableUI: false }, tab.sessionId, STEP_MS);
		const added = (await conn.send("WebAuthn.addVirtualAuthenticator", { options: AUTHENTICATOR }, tab.sessionId, STEP_MS)) as { authenticatorId?: string };
		authenticatorId = added.authenticatorId;
		// Last look before the key is in the browser: the tab must still be on the approved origin.
		await requireOrigin(conn, tab.targetId, origin);
		ended.check();
		credentialSent = true;
		await conn.send("WebAuthn.addCredential", { authenticatorId, credential: grant.credential }, tab.sessionId, STEP_MS);
		// Only now: a `credentialAdded` after this is the page registering a new passkey, not our own credential.
		stops.push(conn.on("WebAuthn.credentialAdded", (_params, sessionId) => sessionId === tab.sessionId && ended.finish("registered")));
		ended.check();
		// The authenticator signs by itself only from here: the listeners above already watch for the outcome.
		await conn.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId, enabled: true }, tab.sessionId, STEP_MS);
		ended.check();
		await options.trigger();
		await ended.result;
		ended.check();
	} catch (error) {
		signCount = undefined;
		failed = true;
		if (error instanceof BrowserRefusal || error instanceof VaultError) throw error;
		// Never the protocol's text: it could echo the credential.
		throw new BrowserRefusal("could not use the passkey safely; nothing was kept in the browser");
	} finally {
		for (const stop of stops) stop();
		if (enabled) {
			// The order matters: read the counter, then remove the credential, clear, remove the authenticator, disable.
			if (credentialSent && !failed && signCount === undefined && ended.reason() === "asserted") signCount = await readCounter(conn, tab.sessionId, authenticatorId, grant!.credential.credentialId);
			cleaned = await cleanup(conn, tab.sessionId, authenticatorId, credentialSent ? grant?.credential.credentialId : undefined);
		}
		// An authenticator that could not be removed on a tab that is still there would leave the key armed: close the tab.
		const closing = !cleaned && ended.live();
		if (closing) await conn.send("Target.closeTarget", { targetId: tab.targetId }, undefined, CLEANUP_MS).catch(() => undefined);
		const asserted = ended.reason() === "asserted";
		if (asserted && !closing && cleaned) await options.settle?.().catch(() => undefined);
		await grant?.finish(asserted ? signCount : undefined);
	}
	// No item name: the lookup is the whole vault, and an item outside the shared folders is not the agent's to know.
	return { text: `Signed in to ${origin} with a vault passkey. The key is not shown to you.`, origin };
}

/** Virtual authenticator that approves presence and verification by itself: the owner's approval was the gate's. */
const AUTHENTICATOR = { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: false };

export async function currentOrigin(conn: PasskeyConn, targetId: string): Promise<string> {
	try {
		const { targetInfo } = (await conn.send("Target.getTargetInfo", { targetId }, undefined, STEP_MS)) as { targetInfo?: { url?: string } };
		const { origin } = new URL(targetInfo?.url ?? "");
		if (origin === "null") throw new Error("opaque origin");
		return origin;
	} catch {
		throw new BrowserRefusal("the page has no usable origin");
	}
}

/** The tab's origin as CDP reports it must be the approved one. */
export async function requireOrigin(conn: PasskeyConn, targetId: string, approved: string): Promise<void> {
	const now = await currentOrigin(conn, targetId);
	if (now !== approved) throw new BrowserRefusal(`the page is now on ${now}, not ${approved} that was approved; nothing was loaded. Take a snapshot and try again.`);
}

const WHY: Record<Reason, string> = {
	asserted: "",
	registered: "the page tried to register a new passkey, which is not allowed here; nothing was kept in the browser",
	moved: "the page moved to another origin before the sign-in finished; nothing was kept in the browser",
	tab: "the page was closed before the sign-in finished",
	closed: "the browser connection was lost",
	page: "the page gave up on the sign-in before it finished; nothing was kept in the browser",
	timeout: "the page did not complete a passkey sign-in (it may not offer one, or the vault item's passkey does not fit)",
};

/** Why the window ended: the assertion, a registration attempt, a move to another origin, the tab going away, the connection closing, or the time limit. */
function endOf(conn: PasskeyConn, tab: { targetId: string; sessionId: string }, origin: string, timeoutMs: number, stops: (() => void)[], onAsserted: (params: Record<string, unknown>) => void) {
	let why: Reason | undefined;
	let resolve!: (r: Reason) => void;
	const result = new Promise<Reason>((r) => (resolve = r));
	const finish = (r: Reason) => {
		why ??= r;
		resolve(why);
	};
	const timer = setTimeout(() => finish("timeout"), timeoutMs);
	stops.push(
		() => clearTimeout(timer),
		conn.on("WebAuthn.credentialAsserted", (params, sessionId) => {
			if (sessionId !== tab.sessionId || why !== undefined) return;
			onAsserted(params);
			finish("asserted");
		}),
		conn.on("Page.frameNavigated", (params: { frame?: { parentId?: string; url?: string } }, sessionId) => {
			if (sessionId !== tab.sessionId || params.frame?.parentId !== undefined) return;
			if (originOf(params.frame?.url) !== origin) finish("moved");
		}),
		conn.on("Target.targetDestroyed", (params: { targetId?: string }) => params.targetId === tab.targetId && finish("tab")),
		conn.on("Target.detachedFromTarget", (params: { sessionId?: string }) => params.sessionId === tab.sessionId && finish("tab")),
		conn.onClose(() => finish("closed")),
	);
	return {
		result,
		finish,
		reason: () => why,
		/** Still a usable tab on a live connection (cleanup that failed there must close it). */
		live: () => why !== "tab" && why !== "closed",
		/** Throws the reason when the window has ended for any cause but the assertion. */
		check: () => {
			if (why !== undefined && why !== "asserted") throw new BrowserRefusal(WHY[why]);
		},
	};
}

function originOf(url: string | undefined): string | undefined {
	try {
		return new URL(url ?? "").origin;
	} catch {
		return undefined;
	}
}

/** The credential's counter after the assertion; only used to raise the stored one. */
async function readCounter(conn: PasskeyConn, sessionId: string, authenticatorId: string | undefined, credentialId: string): Promise<number | undefined> {
	try {
		const { credential } = (await conn.send("WebAuthn.getCredential", { authenticatorId, credentialId }, sessionId, CLEANUP_MS)) as { credential?: { signCount?: number } };
		return typeof credential?.signCount === "number" ? credential.signCount : undefined;
	} catch {
		return undefined; // A detached authenticator has no readable counter; cleanup still runs.
	}
}

/**
 * Remove the credential (only if it was sent), then the authenticator, then the domain: each step on its own so one
 * failure skips none. Whether the key is gone: the authenticator removed (or never made) and WebAuthn disabled.
 */
async function cleanup(conn: PasskeyConn, sessionId: string, authenticatorId: string | undefined, credentialId: string | undefined): Promise<boolean> {
	const send = async (method: string, params: Record<string, unknown>): Promise<boolean> => {
		try {
			await conn.send(method, params, sessionId, CLEANUP_MS);
			return true;
		} catch {
			return false;
		}
	};
	let gone = true;
	if (authenticatorId !== undefined) {
		if (credentialId !== undefined) await send("WebAuthn.removeCredential", { authenticatorId, credentialId });
		await send("WebAuthn.clearCredentials", { authenticatorId });
		gone = await send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });
	}
	const disabled = await send("WebAuthn.disable", {});
	return gone && disabled;
}
