/**
 * Sign-ins waiting for the provider's answer (`state` → who started it, where, and how it may complete). Kept in memory:
 * a restart cancels them, which only means the person starts again. At most 64 in all and 8 per person; each lives 10
 * minutes and is used once (`consume` removes it before anything else happens, so a replayed or raced callback finds nothing).
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { McpSignInRedirect, OAuthChallenge } from "@earendil-works/pi-mcp/oauth";

export const PENDING_TTL_MS = 600_000;
const MAX_PENDING = 64;
const MAX_PER_PERSON = 8;

/**
 * How the answer comes back: `callback` is the provider returning to this app's own route (on the listener the sign-in started
 * on); `paste` is a loopback redirect whose address the person copies back into the app.
 */
export interface PendingSignIn {
	state: string;
	server: string;
	userId: number;
	mode: "callback" | "paste";
	/** The listener the sign-in started on: the answer must come back to the same one. */
	listener: "direct" | "ingress";
	/** direct callback: the session that started it (it must still be live) and the hash of the nonce cookie. */
	sessionHash?: string;
	nonceHash?: string;
	/** The `redirectUrl` option given to `startMcpSignIn`; `completeMcpSignIn` needs the same one. */
	redirectUrl: string;
	/** The server's address when it started: a sign-in does not complete after the server moved. */
	serverUrl: string;
	/** The challenge that triggered this sign-in (step-up scope or resource metadata URL), if any. */
	challenge?: OAuthChallenge;
	authorization: McpSignInRedirect;
	expiresAt: number;
}

export const hashNonce = (nonce: string): string => createHash("sha256").update(nonce).digest("hex");

/** A cookie value equals the nonce this sign-in was started with (constant time). */
export function nonceMatches(pending: PendingSignIn, cookie: string | undefined): boolean {
	if (pending.nonceHash === undefined || cookie === undefined || cookie === "") return false;
	const given = Buffer.from(hashNonce(cookie), "hex");
	const wanted = Buffer.from(pending.nonceHash, "hex");
	return given.length === wanted.length && timingSafeEqual(given, wanted);
}

export class PendingSignIns {
	readonly #entries = new Map<string, PendingSignIn>();
	readonly #now: () => number;

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	add(entry: Omit<PendingSignIn, "expiresAt">): void {
		const now = this.#now();
		for (const [key, value] of this.#entries) if (value.expiresAt <= now) this.#entries.delete(key);
		const mine = [...this.#entries.values()].filter((p) => p.userId === entry.userId);
		for (const old of mine.slice(0, Math.max(0, mine.length - MAX_PER_PERSON + 1))) this.#entries.delete(old.state);
		while (this.#entries.size >= MAX_PENDING) this.#entries.delete(this.#entries.keys().next().value!);
		this.#entries.set(entry.state, { ...entry, expiresAt: now + PENDING_TTL_MS });
	}

	/** Take the sign-in for this `state` out of the table, once: undefined when unknown, used already or expired. */
	consume(state: string): PendingSignIn | undefined {
		const entry = this.#entries.get(state);
		this.#entries.delete(state);
		return entry !== undefined && entry.expiresAt > this.#now() ? entry : undefined;
	}

	/** Look at a sign-in without using it up (a paste attempt that fails for a mistake of the person keeps it). */
	peek(state: string): PendingSignIn | undefined {
		const entry = this.#entries.get(state);
		return entry !== undefined && entry.expiresAt > this.#now() ? entry : undefined;
	}

	/** Drop every sign-in of a server (it was removed or changed). */
	forgetServer(server: string): void {
		for (const [key, entry] of this.#entries) if (entry.server === server) this.#entries.delete(key);
	}

	/** Drop every sign-in of a person (their account was disabled or demoted). */
	forgetUser(userId: number): void {
		for (const [key, entry] of this.#entries) if (entry.userId === userId) this.#entries.delete(key);
	}

	get size(): number {
		return this.#entries.size;
	}
}
