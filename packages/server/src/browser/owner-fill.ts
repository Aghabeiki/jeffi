/**
 * "Fill from vault": the owner, watching the live view, asks to have a saved login typed into the page.
 * The agent is not involved and never hears the values.
 *
 *   the form and its origin come from CDP (never from the client) -> every login in the WHOLE vault saved for that origin
 *   (Bitwarden's URI rules, exact host first; vault/logins.ts) -> none: "no saved login", no card; else the owner gets an
 *   approval card (src/approvals/live.ts), picks the account if several, and approves or denies this one fill -> the one
 *   fill path (fill.ts) types it, username, password and, when the page shows a code field and the login has a TOTP, the code.
 *
 * A page that then asks only for the code (the second step) is filled without a second card when it is the same site, the
 * same login and under two minutes since the owner approved it.
 *
 * One fill at a time per browser, and a denied one pauses further requests for a while. Every wait is bounded (the card
 * expires). The agent hears one short line on its next action ("the owner filled ..."): never a value or an item name.
 */
import type { LivePromptPort } from "../approvals/live.ts";
import type { FillOutcome } from "@jeffi/shared/protocol";
import { VaultError } from "../vault/bw.ts";
import { type LoginCandidate, notEncryptedNotice } from "../vault/logins.ts";
import type { VaultService } from "../vault/service.ts";
import { fillLoginForm, fillSiteText, type FillSession, type LoginForm, locateLoginForm } from "./fill.ts";
import { BrowserRefusal } from "./actions.ts";

export interface OwnerFillDeps {
	vault: Pick<VaultService, "unlocked" | "loginCandidates" | "login" | "mask">;
	prompts: LivePromptPort;
}

export interface OwnerFillOptions {
	/** The vault and the owner's approvals, asked per request; undefined: the vault is off. */
	deps: () => OwnerFillDeps | undefined;
	/** The state the live view shows changed. */
	onChange: () => void;
	/** How long further requests are refused after the owner denied one (default 5 s). */
	cooldownMs?: number;
	/** How long a second step may reuse the approval (default 2 min). */
	continuationMs?: number;
	now?: () => number;
}

export type OwnerFillSession = FillSession & { conversationId: string; origin: () => string | undefined; stopped: boolean };

interface State {
	/** A fill is in progress (locating, asking, typing): one at a time. */
	abort?: AbortController;
	/** Its card is up. */
	asking?: boolean;
	/** How the last fill ended (shown for RESULT_MS). */
	result?: FillOutcome;
	resultTimer?: ReturnType<typeof setTimeout>;
	coolUntil: number;
	continuation?: { origin: string; itemId: string; at: number };
	notices: string[];
}

const MAX_NOTICES = 10;
const RESULT_MS = 10_000;
const VAULT_OFF = "The vault is off. Turn it on in Settings → Vault.";
const REFUSED = {
	denied: "You denied the fill.",
	expired: "The fill was not answered in time.",
	withdrawn: "The fill was cancelled (the page or the browser went away).",
} as const;

/** The agent's refusal texts tell it what to do next (refs, snapshots); the owner is told in their own words. */
function forOwner(message: string): string {
	if (/no (password|one-time-code) field found/.test(message)) return "No login form found on this page. Click into the sign-in form, then try again.";
	if (/new-password/.test(message)) return "This looks like a sign-up or change-password form. Fill from vault only fills existing logins.";
	if (/Take a snapshot and try again/.test(message)) return "The page changed while filling. Try again.";
	if (/did not take focus/.test(message)) return "Could not put the cursor in the login field. Click into the form, then try again.";
	return message;
}

const hostOf = (origin: string): string => {
	try {
		return new URL(origin).host;
	} catch {
		return origin;
	}
};

export class OwnerFills {
	readonly #o: OwnerFillOptions;
	readonly #states = new Map<string, State>();

	constructor(options: OwnerFillOptions) {
		this.#o = options;
	}

	/** Waiting for the owner's answer: what the live view shows. */
	state(conversationId: string): "approval" | undefined {
		return this.#states.get(conversationId)?.asking === true ? "approval" : undefined;
	}

	/** How the last fill ended, for the live view (a line of text, never a value); cleared after a few seconds. */
	result(conversationId: string): FillOutcome | undefined {
		return this.#states.get(conversationId)?.result;
	}

	/**
	 * The owner's request, acked at once: the fill runs on in the background (its card waits for the owner, whose answer
	 * arrives on the same socket as this request, so nothing may wait for it here) and its outcome reaches the live view
	 * through `result`. A request that ends at once (vault off or locked, busy, cooling down) answers with that outcome.
	 */
	start(session: OwnerFillSession): FillOutcome {
		const early = this.#early(this.#state(session.conversationId));
		if (early !== undefined) return early;
		const id = session.conversationId;
		const state = this.#state(id);
		state.result = undefined;
		clearTimeout(state.resultTimer);
		void this.request(session).then((outcome) => {
			if (this.#states.get(id) !== state) return;
			state.result = outcome;
			state.resultTimer = setTimeout(() => {
				state.result = undefined;
				this.#o.onChange();
			}, RESULT_MS);
			state.resultTimer.unref?.();
			this.#o.onChange();
		});
		return { outcome: "asked", text: "Asking for your approval…" };
	}

	/** The owner's fill is under way (locating, waiting for the answer, typing): the agent must not touch the page meanwhile. */
	active(conversationId: string): boolean {
		return this.#states.get(conversationId)?.abort !== undefined;
	}

	/** What the owner did since the last call (each once): the agent hears it with its next action's result. */
	takeNotices(conversationId: string): string[] {
		return this.#states.get(conversationId)?.notices.splice(0) ?? [];
	}

	/** The browser ended (or the vault went off): a pending card is withdrawn and the state forgotten. */
	end(conversationId: string): void {
		const state = this.#states.get(conversationId);
		state?.abort?.abort();
		clearTimeout(state?.resultTimer);
		this.#states.delete(conversationId);
	}

	/** Why the live view's button is off for this page, or undefined when a fill may be tried. */
	unavailable(session: Pick<OwnerFillSession, "origin">): string | undefined {
		if (this.#o.deps() === undefined) return VAULT_OFF;
		const origin = session.origin() ?? "";
		// An http page is offered too: its card says the page is not encrypted and the owner decides.
		return /^https?:\/\//.test(origin) ? undefined : "Saved logins are only filled into web pages.";
	}

	async request(session: OwnerFillSession): Promise<FillOutcome> {
		const state = this.#state(session.conversationId);
		const early = this.#early(state);
		const deps = this.#o.deps();
		if (early !== undefined || deps === undefined) return early ?? refused(VAULT_OFF);
		const abort = new AbortController();
		state.abort = abort;
		try {
			return await this.#run(session, deps, state, abort.signal);
		} catch (error) {
			return refused(error instanceof BrowserRefusal || error instanceof VaultError ? forOwner(error.message) : "Could not fill the saved login safely.");
		} finally {
			state.abort = undefined;
			state.asking = false;
			this.#o.onChange();
		}
	}

	/** The outcome of a request that ends before anything is asked, else undefined. */
	#early(state: State): FillOutcome | undefined {
		const deps = this.#o.deps();
		if (deps === undefined) return refused(VAULT_OFF);
		if (state.abort !== undefined) return refused("A fill is already waiting for your answer.");
		if (this.#now() < state.coolUntil) return { outcome: "denied", text: "You just denied a fill. Try again in a moment." };
		if (!deps.vault.unlocked) return { outcome: "locked", text: "The vault is locked. Unlock it, then try again." };
		return undefined;
	}

	async #run(session: OwnerFillSession, deps: OwnerFillDeps, state: State, signal: AbortSignal): Promise<FillOutcome> {
		const form = await this.#locate(session);
		// fillLoginForm lets go of the form itself; any other way out of here does it here.
		let handedOver = false;
		try {
			const host = hostOf(form.origin);
			// A code-only page needs a login that has a TOTP; a login form takes any.
			const candidates = (await deps.vault.loginCandidates(form.url)).filter((c) => !form.codeOnly || c.hasTotp);
			if (candidates.length === 0) return { outcome: "none", text: `No saved login for ${host}.` };
			const picked = await this.#pick(session, deps, state, form, candidates, signal);
			if ("outcome" in picked) return picked;
			handedOver = true;
			const result = await fillLoginForm(form, { session, vault: deps.vault, item: picked.id, submit: false, viewable: true, approvedOrigin: form.origin, approvedPlainHttp: form.origin, ...(this.#o.now === undefined ? {} : { now: this.#o.now }) });
			state.continuation = form.codeOnly || !picked.hasTotp ? undefined : { origin: form.origin, itemId: picked.id, at: this.#now() };
			const what = result.filled.join(" + ").replace("one-time code", "code");
			this.#note(state, `The owner filled ${what} into ${host} from the vault; the values are not shown to you.`);
			return { outcome: "filled", text: `Filled ${what} for ${host}.` };
		} finally {
			if (!handedOver) await form.release();
		}
	}

	/** A login form, else a page that asks only for the one-time code (the second step). */
	async #locate(session: OwnerFillSession): Promise<LoginForm> {
		try {
			return await locateLoginForm({ session, codeOnly: false });
		} catch (error) {
			return await locateLoginForm({ session, codeOnly: true }).catch(() => Promise.reject(error));
		}
	}

	/** The login to fill: the continuation's, else the one the owner approves (and picks) on a card. */
	async #pick(session: OwnerFillSession, deps: OwnerFillDeps, state: State, form: LoginForm, candidates: LoginCandidate[], signal: AbortSignal): Promise<LoginCandidate | FillOutcome> {
		const { continuation } = state;
		const same = form.codeOnly && continuation?.origin === form.origin && this.#now() - continuation.at < (this.#o.continuationMs ?? 120_000) ? candidates.find((c) => c.id === continuation.itemId) : undefined;
		if (same !== undefined) return same;
		const host = hostOf(form.origin);
		const top = session.origin();
		const site = fillSiteText(host, top === undefined || top === form.origin ? undefined : hostOf(top));
		state.asking = true;
		this.#o.onChange();
		const answer = await deps.prompts.ask(
			{
				conversationId: session.conversationId,
				tool: "browser.fill",
				summary: `Fill a saved login into ${host}`,
				arguments: { origin: form.origin },
				verdict: { action: "ask", class: "write", rule: "browser.fill", reason: "Every use of a vault login needs your approval." },
				vault: {
					action: "login",
					text: `${candidates.length === 1 ? `Fill the saved login "${candidates[0]!.label}" into ${site}.` : `Pick the saved login to fill into ${site}.`}${form.origin.startsWith("http:") ? ` ${notEncryptedNotice(host)}` : ""}`,
					items: candidates.map((c) => c.label),
					// The pick travels as the candidate's position (an opaque, short id).
					...(candidates.length > 1 ? { choices: candidates.map((c, i) => ({ id: String(i), label: c.label })) } : {}),
					perUse: true,
				},
				browser: { action: form.codeOnly ? "fill_totp" : "fill_login", origin: form.origin },
			},
			signal,
		);
		state.asking = false;
		if (answer.kind === "denied") state.coolUntil = this.#now() + (this.#o.cooldownMs ?? 5_000);
		if (answer.kind !== "approved") return { outcome: answer.kind === "denied" ? "denied" : answer.kind === "expired" ? "expired" : "refused", text: REFUSED[answer.kind] };
		const picked = candidates.length === 1 ? candidates[0] : /^\d+$/.test(answer.choice ?? "") ? candidates[Number(answer.choice)] : undefined;
		if (picked === undefined) throw new BrowserRefusal("No saved login was picked.");
		if (session.stopped) throw new BrowserRefusal(REFUSED.withdrawn);
		return picked;
	}

	#state(conversationId: string): State {
		let state = this.#states.get(conversationId);
		if (state === undefined) {
			state = { coolUntil: 0, notices: [] };
			this.#states.set(conversationId, state);
		}
		return state;
	}

	#note(state: State, text: string): void {
		if (state.notices.length >= MAX_NOTICES) state.notices.shift();
		state.notices.push(text);
	}

	#now(): number {
		return this.#o.now?.() ?? Date.now();
	}
}

const refused = (text: string): FillOutcome => ({ outcome: "refused", text });
