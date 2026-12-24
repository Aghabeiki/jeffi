/**
 * Live approvals: an owner decision that is not a tool call. A page in the remote browser asked to sign in with a passkey
 * (src/browser/passkey-guard.ts); there is no parked task to resume, only the page's own call, held in the browser. So
 * these live in memory next to the registry's durable ones, with the same shape (`ApprovalRequest`) so the chat, the
 * notifications and `approve` frames treat them alike. A restart ends browsers and the pages they held, so nothing
 * needs to survive one.
 *
 * Every request ends exactly once: answered, expired (the approval timeout), or withdrawn (the page gave up, moved, or
 * the browser stopped); the timer and the abort listener are cleared on each path.
 */
import type { ApprovalDecision, ApprovalRequest, GuardVerdict, Json, VaultApproval } from "@jeffi/shared/protocol";
import type { AuditRecord } from "../guard/types.ts";
import { redactJson } from "../guard/redact.ts";

export interface LivePromptSpec {
	conversationId: string;
	tool: string;
	/** Shown in the card, already free of secrets (the registry redacts it again). */
	summary: string;
	arguments: Json;
	verdict: GuardVerdict;
	vault?: VaultApproval;
	browser?: ApprovalRequest["browser"];
	/** Who may answer; absent: admins only (the registry's `mayAnswer`). */
	requestedBy?: number;
}

export type LiveAnswer = { kind: "approved"; choice?: string } | { kind: "denied"; note?: string } | { kind: "expired" } | { kind: "withdrawn" };

/** What the browser's guard needs from the approvals (injected into BrowserRuntime; the browser never imports approvals). */
export interface LivePromptPort {
	ask(spec: LivePromptSpec, signal?: AbortSignal): Promise<LiveAnswer>;
}

export const LIVE_ID_PREFIX = "live:";

interface Entry {
	request: ApprovalRequest;
	settle: (answer: LiveAnswer) => void;
}

export interface LivePromptDeps {
	now: () => number;
	/** How long a request waits for the owner (the approval timeout setting, read per request). */
	ttlMs: () => number;
	redact: (text: string) => string;
	audit: (record: AuditRecord) => void;
}

export class LivePrompts implements LivePromptPort {
	readonly #entries = new Map<string, Entry>();
	readonly #listeners = new Set<() => void>();
	readonly deps: LivePromptDeps;
	#next = 1;

	constructor(deps: LivePromptDeps) {
		this.deps = deps;
	}

	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	static owns(id: string): boolean {
		return id.startsWith(LIVE_ID_PREFIX);
	}

	list(conversationId?: string): ApprovalRequest[] {
		const all = [...this.#entries.values()].map((e) => e.request);
		return conversationId === undefined ? all : all.filter((r) => r.conversationId === conversationId);
	}

	get(id: string): ApprovalRequest | undefined {
		return this.#entries.get(id)?.request;
	}

	ask(spec: LivePromptSpec, signal?: AbortSignal): Promise<LiveAnswer> {
		if (signal?.aborted === true) return Promise.resolve({ kind: "withdrawn" });
		const id = `${LIVE_ID_PREFIX}${this.#next++}`;
		const now = this.deps.now();
		const request: ApprovalRequest = {
			id,
			conversationId: spec.conversationId,
			callId: id,
			tool: spec.tool,
			summary: this.deps.redact(spec.summary),
			arguments: redactJson(spec.arguments, this.deps.redact),
			verdict: redactJson(spec.verdict, this.deps.redact) as unknown as GuardVerdict,
			createdAt: now,
			expiresAt: now + this.deps.ttlMs(),
			...(spec.requestedBy === undefined ? {} : { requestedBy: spec.requestedBy }),
			// Display strings only; ids (choices[].id) are opaque vault ids and stay exact.
			...(spec.vault === undefined ? {} : { vault: this.#shown(spec.vault) }),
			...(spec.browser === undefined ? {} : { browser: redactJson(spec.browser, this.deps.redact) as ApprovalRequest["browser"] }),
		};
		return new Promise<LiveAnswer>((resolve) => {
			const timer = setTimeout(() => this.#end(id, { kind: "expired" }, "expired"), Math.max(0, request.expiresAt - now));
			const onAbort = () => this.#end(id, { kind: "withdrawn" });
			signal?.addEventListener("abort", onAbort, { once: true });
			this.#entries.set(id, {
				request,
				settle: (answer) => {
					clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
					resolve(answer);
				},
			});
			this.#emit();
		});
	}

	#shown(vault: VaultApproval): VaultApproval {
		const redacted = redactJson({ ...vault, choices: undefined }, this.deps.redact) as unknown as VaultApproval;
		return vault.choices === undefined ? redacted : { ...redacted, choices: vault.choices.map((c) => ({ id: c.id, label: this.deps.redact(c.label) })) };
	}

	/** The owner's answer. False when the request is gone (answered, expired or withdrawn meanwhile) or the pick is not one of its choices. */
	answer(id: string, decision: ApprovalDecision, note: string | undefined, choice: string | undefined): boolean {
		const entry = this.#entries.get(id);
		if (entry === undefined) return false;
		if (decision === "deny") return this.#end(id, { kind: "denied", ...(note === undefined || note === "" ? {} : { note }) }, "deny", note);
		const choices = entry.request.vault?.choices;
		if (choices !== undefined && choices.length > 0 && !choices.some((c) => c.id === choice)) return false;
		return this.#end(id, { kind: "approved", ...(choice === undefined ? {} : { choice }) }, "allow_once");
	}

	#end(id: string, answer: LiveAnswer, audit?: "allow_once" | "deny" | "expired", note?: string): boolean {
		const entry = this.#entries.get(id);
		if (entry === undefined) return false;
		this.#entries.delete(id);
		entry.settle(answer);
		if (audit !== undefined) {
			this.deps.audit({ kind: "approval", at: this.deps.now(), callId: id, conversationId: entry.request.conversationId, decision: audit, ...(note === undefined || note === "" ? {} : { note: this.deps.redact(note) }) });
		}
		this.#emit();
		return true;
	}

	/** Withdraw everything (shutdown): the pages were held by browsers that are going away. */
	close(): void {
		for (const id of [...this.#entries.keys()]) this.#end(id, { kind: "withdrawn" });
		this.#listeners.clear();
	}

	#emit(): void {
		for (const listener of this.#listeners) {
			try {
				listener();
			} catch (error) {
				console.error("approvals listener failed:", error);
			}
		}
	}
}
