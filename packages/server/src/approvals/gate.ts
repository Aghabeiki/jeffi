/**
 * The durable approval gate: a `beforeTool` hook on ToolTask (pi-durable README, "Gates before a tool runs").
 *
 * Every pass (first run, every wake, every reopen) evaluates the guard again, so the gate installed now decides.
 * Everything the UI needs about a parked call lives in the tool task's memos (first-writer-wins, durable), so pending
 * approvals are rediscovered after a restart from the task graph (see registry.ts), not from memory.
 *
 * `beforeTool` runs in four sequential steps (plain top-level functions): prepareCall (what the call connects to),
 * evaluatePolicy (the guard, the vault and the browser parts), awaitOwnerApproval (the card), and
 * awaitVaultIfNeeded (park until the owner unlocks).
 */
import { randomUUID } from "node:crypto";
import type { ApprovalChange, ApprovalDecision, ApprovalRequest, CredentialChoice, FirstContactApproval, GuardVerdict, HomeApproval, Json, VaultApproval } from "@jeffi/shared/protocol";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
	defineExtension,
	defineSignal,
	type Extension,
	type HookApi,
	hook,
	type JsonObject,
	type ToolHookCall,
	type ToolHooks,
	ToolTask,
} from "@earendil-works/pi-durable";
import { num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { type BrowserGate, type BrowserGateResult } from "../browser/gate.ts";
import type { Guard, GuardInput, Origin } from "../guard/types.ts";
import { ConversationMetaDoc, grantCovers, grantDeadline, grantScopeFor, isPrimaryConversation, type RunRef, StandingGrantsDoc } from "../harness/docs.ts";
import { defaultGuardSettings } from "../guard/index.ts";
import { REDACTED, redactJson } from "../guard/redact.ts";
import { formatRedacted } from "../guard/parse/format.ts";
import type { HostConfig } from "../config/index.ts";
import type { HostManager } from "../hosts/manager.ts";
import { HOST_EXECUTION_TOOLS } from "../guard/policy.ts";
import type { FirstContact } from "../hosts/first-contact.ts";
import { createAfterToolHook } from "./after-tool.ts";
import { CALL_MEMO } from "./call-context.ts";
import { boundChanges } from "./card-changes.ts";
import { parkUntilVaultUnlocked } from "./park-vault.ts";
import { originOf, type PreparedCall, prepareCall } from "./prepare-call.ts";
import { runActorFields, runOf } from "./run-ref.ts";

export const ApprovalSignal = defineSignal({
	name: "jeffi.approval",
	version: 1,
	schema: obj({
		decision: oneOf(["allow_once", "allow_conversation", "deny"] as const),
		note: opt(str()),
		/** A first-contact card's credential pick (checked against the card's own choices before use). */
		choice: opt(str()),
		at: num(),
	}),
});
export const APPROVAL_KEY = "approval";

/** What a `beforeTool` pass returns (pi-durable ToolHooks), and the part of it that stops the call. */
type GateOutcome = Awaited<ReturnType<ToolHooks["beforeTool"]>>;
export type GateStop = Exclude<GateOutcome, void | undefined>;

/** The owner's answer on the approval key (the ApprovalSignal schema), or its expiry. */
type ApprovalState =
	| { kind: "value"; value: { decision: "allow_once" | "allow_conversation" | "deny"; note?: string; choice?: string; at: number } }
	| { kind: "expired" };

/**
 * What the gate memoizes for a parked call; the registry turns it into a protocol ApprovalRequest. It is that request without the
 * opaque `id`, with the numeric conversation id, and with what only the server needs: the run the call belongs to (a standing
 * approval given here may be limited to it) and what a standing grant covers in place of the host (`scope`).
 */
export type StoredApprovalRequest = Omit<ApprovalRequest, "id" | "conversationId"> & {
	conversationId: number;
	run?: RunRef;
	scope?: string;
	seen?: string;
};

export type ApprovalInfo = { decision: ApprovalDecision; at: number; note?: string };

export interface GateOptions {
	guard: Guard;
	hosts: HostManager;
	/** How long an `ask` waits for the owner, in ms. */
	approvalTimeoutMs: () => number;
	/** Vault integration (src/vault/gate.ts); absent without a vault. */
	vault?: GateVaultHooks;
	/** Browser integration (src/browser/gate.ts); absent without a browser. */
	browser?: BrowserGate;
	/** First contact with direct targets (src/hosts/first-contact.ts); without it a target that is not known is refused. */
	firstContact?: FirstContact;
	/** What a tool says about its own call for the card (Home Assistant: src/ha/approval-line.ts; runbooks: src/memory/runbook-save.ts). */
	toolCard?: (call: { tool: string; args: JsonObject; verdict: GuardVerdict; run: RunRef }) => Promise<ToolCard>;
}

export interface ToolCard {
	home?: HomeApproval;
	/** The card's one line in place of the call. */
	summary?: string;
	/** What the call changes, shown on the card (bounded and redacted here). */
	changes?: ApprovalChange[];
	/** `changes` must be on the card in full: a call whose changes would be cut is refused. */
	whole?: boolean;
	/** What was there when the card was made, for the tool to compare with when it runs. */
	seen?: string;
	/** The call would be refused when it ran: it is refused now, without asking. */
	refuse?: string;
}

/** What a vault-using call needs before it may run (see src/vault/gate.ts). */
export interface GateVaultNeed {
	/** Shown in the approval prompt; absent for calls that need no approval (e.g. vault_list). */
	detail?: VaultApproval;
	/** No standing grant covers it, and `allow_conversation` is stored as once. */
	perUse: boolean;
	/** The vault must be unlocked before the call runs (interactive: park until the owner unlocks). */
	unlock: boolean;
	/** Which SSH identity the host tools use for this call. */
	identity?: "observer" | "privileged";
}

export interface GateVaultHooks {
	need(input: {
		tool: string;
		args: JsonObject;
		host: HostConfig | undefined;
		verdict: GuardVerdict;
		origin: Origin;
		/** Evaluate a variant of this call with the guard (vault_run: its command as `bash`). */
		evaluate: (extra: Partial<GuardInput>) => GuardVerdict;
	}): { verdict?: GuardVerdict; need?: GateVaultNeed } | undefined;
	unlocked(): boolean;
	/** The arguments as people may see them (vault_add values masked). */
	maskArgs(tool: string, args: Json): Json;
}

/** The tools whose summary is a shell command, laid out for the card. */
const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "vault_run", "vault_sudo"]);

/** One line saying what will run: the command for bash, the path for file tools. */
export function summarize(tool: string, args: JsonObject): string {
	if ((tool === "bash" || tool === "vault_run") && typeof args.command === "string") return args.command;
	if (tool === "vault_sudo" && typeof args.command === "string") return `sudo ${args.command}`;
	if (typeof args.path === "string") return args.path;
	const text = JSON.stringify(args);
	return `${tool} ${text.length > 300 ? `${text.slice(0, 300)}…` : text}`;
}

/** The arguments as people may see them and as they are kept: vault_add values and a lock or alarm code masked. */
function shownArgs(vault: GateVaultHooks | undefined, tool: string, args: JsonObject): JsonObject {
	const shown = (vault === undefined ? args : vault.maskArgs(tool, args as Json)) as JsonObject;
	const data = shown.data;
	if (tool !== "ha_control" || typeof data !== "object" || data === null || Array.isArray(data) || data.code === undefined) return shown;
	return { ...shown, data: { ...data, code: REDACTED } };
}

async function once(api: HookApi, name: string, context: Context): Promise<boolean> {
	const nonce = randomUUID();
	return (await api.memo(name, nonce, context)) === nonce;
}

/**
 * The first-contact card as people see it: names and notes go through the redactor; credential ids (agent-key,
 * vault-key:<item id>, vault-password:<item id>) are item ids, not secrets, and must survive intact so the owner's pick
 * matches one of the card's choices.
 */
function redactCard(guard: Guard, card: FirstContactApproval): FirstContactApproval {
	const choice = (c: CredentialChoice): CredentialChoice => ({ id: c.id, label: guard.redact(c.label) });
	return {
		...card,
		credentials: card.credentials.map(choice),
		...(card.choices === undefined ? {} : { choices: card.choices.map(choice) }),
		...(card.vaultNote === undefined ? {} : { vaultNote: guard.redact(card.vaultNote) }),
		...(card.agentCredential === undefined ? {} : { agentCredential: guard.redact(card.agentCredential) }),
	};
}

function blockText(verdict: GuardVerdict): string {
	return `Blocked by policy (${verdict.rule}): ${verdict.reason}${verdict.hint ? ` Hint: ${verdict.hint}` : ""}`;
}

function evaluate(guard: Guard, input: GuardInput): GuardVerdict {
	try {
		return guard.evaluate(input);
	} catch (error) {
		return { action: "deny", class: "unknown", rule: "guard.error", reason: `The guard failed: ${(error as Error).message}` };
	}
}

/**
 * The identity line of an approval prompt: only where it can differ, i.e. on hosts with a vault identity (host tools)
 * and for vault_run. A host with only an observer key, or a vault tool without a host, has nothing to tell apart.
 */
export function identityFor(tool: string, host: HostConfig | undefined, need: GateVaultNeed | undefined): StoredApprovalRequest["identity"] {
	const item = host === undefined ? undefined : (host.vaultIdentity ?? host.vaultPassword);
	if (host === undefined || item === undefined) return undefined;
	if (!HOST_EXECUTION_TOOLS.has(tool) && tool !== "vault_run" && tool !== "vault_sudo") return undefined;
	const kind = need?.identity ?? "observer";
	const user = kind === "privileged" ? (host.privilegedUser ?? host.user) : host.user;
	return { kind, ...(user === undefined ? {} : { user }), ...(kind === "privileged" ? { item } : {}) };
}

/** What evaluatePolicy decided (the verdict as it stands, and the vault and browser parts of the gate). */
interface EvaluatedCall {
	input: GuardInput;
	verdict: GuardVerdict;
	/** The arguments as people may see them (vault_add values masked). */
	shown: JsonObject;
	/** The vault's part of the gate, with the verdict as it stands when it is called (src/vault/gate.ts). */
	vaultNeed: (host: HostConfig | undefined) => { verdict?: GuardVerdict; need?: GateVaultNeed } | undefined;
	need: GateVaultNeed | undefined;
	/** The browser's part of the gate (src/browser/gate.ts). */
	browserEval: BrowserGateResult | undefined;
	/** The scope an approval covered (src/browser: `browser <origin>`). */
	scope: string | undefined;
	/** The run (user message) the call belongs to. */
	run: RunRef;
}

/** Step 2: the guard, the vault and the browser parts of the gate, and the standing grants. */
async function evaluatePolicy(
	options: GateOptions,
	call: ToolHookCall,
	api: HookApi,
	context: Context,
	prepared: PreparedCall,
): Promise<{ kind: "stop"; outcome: GateStop } | { kind: "allow"; evaluated: EvaluatedCall } | { kind: "ask"; evaluated: EvaluatedCall; state: ApprovalState | undefined }> {
	const { args, origin, hostName, hostConfig, first, agentCredential, judged } = prepared;
	const guard = options.guard;
	const run = await runOf(api, context);
	const meta = await api.snapshot(ConversationMetaDoc, api.conversationId, context);
	const input: GuardInput = {
		tool: call.name,
		arguments: args as Json,
		...(judged === undefined
			? {}
			: { host: { name: judged.name, tier: judged.tier, tags: judged.tags, address: judged.host, ...(judged.cwd === undefined ? {} : { cwd: judged.cwd }) } }),
		origin,
		...runActorFields(run),
		...(meta?.kind === "subagent" ? { subagent: true } : {}),
		...(meta?.visibility === "household" ? { household: true } : {}),
		...(isPrimaryConversation(meta) ? { primary: true } : {}),
		conversationId: String(api.conversationId),
		callId: call.id,
		...(call.parent === undefined ? {} : { parentCallId: call.parent.callId }),
	};
	const verdict = evaluate(guard, input);
	// Vault (src/vault/gate.ts): may tighten the verdict, and says whether the call needs an unlocked vault, a per-use
	// approval, or the host's privileged identity. `shown` are the arguments as people may see them.
	const vaultHooks = options.vault;
	const shown = shownArgs(vaultHooks, call.name, args);
	const evaluated: EvaluatedCall = {
		input,
		verdict,
		shown,
		// The verdict is read when this is called, so a later upgrade (browser, first contact) is seen on a later call.
		vaultNeed: (host) => vaultHooks?.need({ tool: call.name, args, host, verdict: evaluated.verdict, origin, evaluate: (extra) => evaluate(guard, { ...input, ...extra }) }),
		need: undefined,
		browserEval: undefined,
		scope: undefined,
		run: undefined as unknown as RunRef,
	};
	const vault = evaluated.vaultNeed(hostConfig);
	if (vault?.verdict !== undefined) evaluated.verdict = vault.verdict;
	evaluated.need = vault?.need;
	// Browser (src/browser/gate.ts): the browser's part of the gate — per-action verdict, live-origin scope, vault fill.
	const browserEval =
		call.name === "browser" && options.browser !== undefined
			? await options.browser({
					args,
					verdict: evaluated.verdict,
					origin,
					conversationId: String(api.conversationId),
					evaluate: (extra) => evaluate(guard, { ...input, ...extra }),
				})
			: undefined;
	if (browserEval !== undefined) evaluated.verdict = browserEval.verdict;
	evaluated.browserEval = browserEval;
	const scope = browserEval?.scope;
	evaluated.scope = grantScopeFor(call.name, scope, undefined, args);
	// First contact: whatever the policy says, the owner sees one card (key fingerprint, credentials, the command).
	if (first !== undefined && evaluated.verdict.action !== "deny") {
		evaluated.verdict = {
			action: "ask",
			class: evaluated.verdict.class,
			rule: "host.first_contact",
			reason: `First contact with ${first.canonical}: ${prepared.firstKeyTrusted ? "its host key is known, but no login for this user is remembered yet" : "the owner checks its SSH host key fingerprint"}${agentCredential !== undefined ? `; the agent named the vault item "${agentCredential}"` : ""}; approving lets Jeffi log in and run this call. The command itself is ${evaluated.verdict.class}${evaluated.verdict.action === "ask" ? ` and needs approval anyway (${evaluated.verdict.rule})` : ""}.`,
		};
	}
	await api.memo(CALL_MEMO.verdict, evaluated.verdict as unknown as JsonValue, context);
	if (evaluated.scope !== undefined) await api.memo(CALL_MEMO.scope, evaluated.scope, context);
	if (await once(api, CALL_MEMO.decisionAudited, context)) {
		guard.audit({ kind: "decision", at: api.now(), input: { ...input, arguments: redactJson(shown, (text) => guard.redact(text)) }, verdict: evaluated.verdict });
	}
	if (evaluated.verdict.action === "deny") return { kind: "stop", outcome: { block: blockText(evaluated.verdict) } };
	// An answer to this call's card, or its expiry, counts also when the rules became looser while it waited.
	const state = (await api.readSignal(ApprovalSignal, APPROVAL_KEY, context)) as ApprovalState | undefined;
	if (evaluated.verdict.action === "allow" && state === undefined) return { kind: "allow", evaluated };
	// ask
	if (origin === "unattended") {
		return {
			kind: "stop",
			outcome: {
				block: `Needs the owner's approval (${evaluated.verdict.rule}): ${evaluated.verdict.reason} This run is unattended, so nothing was run and no approval can be requested. Do not retry or work around it; finish your investigation and report the proposed action to the owner as a recommendation.`,
			},
		};
	}
	evaluated.run = run;
	const settings = guard.settings?.() ?? defaultGuardSettings();
	const privileged = evaluated.need?.identity === "privileged";	// A per-use vault call never rides on a standing grant, destructive calls are always asked one at a time, and a
	// first contact is always its own card.
	const perUse = evaluated.need?.perUse === true || browserEval?.perUse === true;
	const grantable = !perUse && first === undefined && evaluated.verdict.class !== "destructive";
	// This call's own answer wins over a standing grant: answering "don't ask again" writes the grant before the call
	// wakes, and that answer (with its note) is what must be audited and shown, not "standing".
	if (state === undefined && grantable) {
		const doc = await api.snapshot(StandingGrantsDoc, context);
		const now = api.now(), idleMs = settings.grants.idleMinutes * 60_000;
		const grantHost = evaluated.scope ?? hostConfig?.name ?? hostName;
		const parentConversationId = (await api.snapshot(ConversationMetaDoc, api.conversationId, context))?.parentId;
		const grant = doc?.grants.find(
			(g) =>
				grantCovers(g, { conversationId: api.conversationId as number, ...(parentConversationId === undefined ? {} : { parentConversationId }), tool: call.name, host: grantHost, class: evaluated.verdict.class, run }, now, grantDeadline(g, doc.activity, idleMs)) &&
				// The privileged identity rides on a grant only within the run it was given in.
				(!privileged || g.run === run.entry),
		);
		if (grant !== undefined) {
			const minutesLeft = Math.max(1, Math.round((grantDeadline(grant, doc!.activity, idleMs) - now) / 60_000));
			await api.memo(CALL_MEMO.grant, { decision: "allow_conversation", at: grant.at, note: `standing approval (${grant.run === undefined ? `${minutesLeft} min left` : "this run"})` }, context);
			if (await once(api, CALL_MEMO.approvalAudited, context)) {
				guard.audit({ kind: "approval", at: api.now(), callId: call.id, conversationId: String(api.conversationId), decision: "allow_conversation", note: `standing approval ${grant.id}` });
			}
			return { kind: "allow", evaluated };
		}
	}
	return { kind: "ask", evaluated, state };
}

/** What the owner's card is built from. */
interface ApprovalStep {
	options: GateOptions;
	call: ToolHookCall;
	api: HookApi;
	context: Context;
	prepared: PreparedCall;
	evaluated: EvaluatedCall;
	state: ApprovalState | undefined;
}

/** Step 3: the owner's card — the request, the wait, the answer, and the first contact it approves. */
async function awaitOwnerApproval(step: ApprovalStep): Promise<{ kind: "stop"; outcome: GateStop } | { kind: "approved" }> {
	const { options, call, api, context, prepared, evaluated, state } = step;
	const { origin, hostConfig, first, firstKeyTrusted, agentCredential, resolved, memoFn, judged } = prepared;
	const { shown, run } = evaluated;
	const guard = options.guard;
	// First contact: scan the host key the owner will be shown and plan the credentials (memoized: stable across restarts).
	let firstCard: FirstContactApproval | undefined;
	if (first !== undefined && options.firstContact !== undefined) {
		const fcPrepared = await options.firstContact.prepare(first, firstKeyTrusted, memoFn, {
			tier: resolved?.kind === "target" ? resolved.config.tier : "unclassified",
			...(agentCredential === undefined ? {} : { agentCredential }),
		});
		if ("block" in fcPrepared) return { kind: "stop", outcome: { block: fcPrepared.block } };
		firstCard = fcPrepared.card;
	}
	const createdAt = await api.memo<number>(CALL_MEMO.untilCreated, api.now(), context);
	const until = await api.memo<number>(CALL_MEMO.until, createdAt + options.approvalTimeoutMs(), context);
	// The card is made once, when the call first asks, and stays as it was when the call wakes up.
	if ((await api.memo(CALL_MEMO.request, context)) === undefined) {
		const askingMeta = await api.snapshot(ConversationMetaDoc, api.conversationId, context);
		const identity = identityFor(call.name, hostConfig, evaluated.need);
		const shownHost = hostConfig ?? judged;
		const vaultDetail = evaluated.need?.detail ?? evaluated.browserEval?.vaultDetail;
		// "Don't ask again" is offered the same way evaluatePolicy decided it (a per-use vault call never rides on a
		// standing grant, destructive calls are always asked one at a time, and a first contact is always its own card).
		const settings = guard.settings?.() ?? defaultGuardSettings();
		const privileged = evaluated.need?.identity === "privileged";
		const perUse = evaluated.need?.perUse === true || evaluated.browserEval?.perUse === true;
		const grantable = settings.grants.minutes > 0 && !perUse && first === undefined && evaluated.verdict.class !== "destructive";
		const card = await options.toolCard?.({ tool: call.name, args: prepared.args, verdict: evaluated.verdict, run });
		const { unfit, ...changes } = card?.changes === undefined ? { unfit: undefined } : boundChanges(card.changes, (text) => guard.redact(text));
		const refuse = card?.refuse ?? unfit ?? (card?.whole === true && "changesCut" in changes ? "It is too long to show whole on an approval card, so nothing was done." : undefined);
		if (refuse !== undefined && state === undefined) return { kind: "stop", outcome: { block: guard.redact(refuse) } };
		const hidden = redactJson(shown, (text) => guard.redact(text));
		const request: StoredApprovalRequest = {
			conversationId: api.conversationId as number,
			callId: call.id,
			tool: call.name,
			...(shownHost === undefined ? {} : { host: shownHost.name, tier: shownHost.tier }),
			// An edit's value hidden by its path stays hidden in the summary too.
			summary: guard.redact(card?.summary ?? summarize(call.name, call.name === "ha_config" ? (hidden as JsonObject) : shown)),
			...(SHELL_TOOLS.has(call.name) ? { formatted: formatRedacted(summarize(call.name, shown), (text) => guard.redact(text)) } : {}),
			arguments: hidden,
			...(card?.home === undefined ? {} : { home: card.home }),
			...changes,
			...(card?.seen === undefined ? {} : { seen: card.seen }),
			...(vaultDetail === undefined ? {} : { vault: redactJson(vaultDetail, (text) => guard.redact(text)) as unknown as VaultApproval }),
			verdict: redactJson(evaluated.verdict, (text) => guard.redact(text)) as unknown as GuardVerdict,
			createdAt,
			expiresAt: until,
			...(run.userId === undefined ? {} : { requestedBy: run.userId }),
			...(identity === undefined ? {} : { identity }),
			...(evaluated.scope === undefined ? {} : { scope: evaluated.scope }),
			...(evaluated.browserEval?.browser === undefined ? {} : { browser: redactJson(evaluated.browserEval.browser, (text) => guard.redact(text)) as StoredApprovalRequest["browser"] }),
			...(firstCard === undefined ? {} : { firstContact: redactCard(guard, firstCard) }),
			run,
			...(grantable ? { grant: { minutes: settings.grants.minutes, scope: privileged ? ("run" as const) : ("timed" as const), idleMinutes: settings.grants.idleMinutes } } : {}),
			...(askingMeta?.kind === "subagent" && askingMeta.parentId !== undefined
				? { subagent: { role: askingMeta.role ?? "subagent", parentConversationId: String(askingMeta.parentId) } }
				: {}),
		};
		await api.memo(CALL_MEMO.request, request as unknown as JsonValue, context);
	}
	if (state === undefined) return { kind: "stop", outcome: { sleep: { signals: [ApprovalSignal.key(APPROVAL_KEY)], until } } };
	if (state.kind === "expired") {
		if (await once(api, CALL_MEMO.approvalAudited, context)) {
			guard.audit({ kind: "approval", at: api.now(), callId: call.id, conversationId: String(api.conversationId), decision: "expired" });
		}
		const minutes = Math.round(options.approvalTimeoutMs() / 60_000);
		return { kind: "stop", outcome: { block: `No approval within ${minutes} minute${minutes === 1 ? "" : "s"}; the call did not run. Do not retry it on your own; tell the owner what you wanted to do and why, and wait for them.` } };
	}
	const answer = state.value;
	if (await once(api, CALL_MEMO.approvalAudited, context)) {
		guard.audit({
			kind: "approval",
			at: api.now(),
			callId: call.id,
			conversationId: String(api.conversationId),
			decision: answer.decision,
			...(answer.note === undefined ? {} : { note: guard.redact(answer.note) }),
		});
	}
	if (answer.decision === "deny") {
		return {
			kind: "stop",
			outcome: {
				block: `The owner denied this call; it did not run.${answer.note ? ` Owner's note: ${guard.redact(answer.note)}` : ""} Do not retry it; adjust your plan or ask the owner.`,
			},
		};
	}
	if (first !== undefined && options.firstContact !== undefined) {
		// The owner confirmed the key on the card: trust exactly those lines, log in, remember the credential that works.
		const target = first;
		let done = await options.firstContact.complete(target, answer.choice, memoFn);
		if ("needVault" in done) {
			const parked = await parkUntilVaultUnlocked({
				options,
				call,
				api,
				context,
				origin,
				hostLabel: hostConfig?.name ?? first?.canonical ?? prepared.hostName,
				summary:
					agentCredential !== undefined
						? `First contact with ${target.canonical}: unlock the vault to check and use the vault item "${agentCredential}" the agent named.`
						: `First contact with ${target.canonical}: Jeffi's own key was refused; unlock the vault to log in with a matching vault item.`,
			});
			if (parked !== undefined) return { kind: "stop", outcome: parked };
			// Unlocked between the check and here: try again on the next pass.
			done = await options.firstContact.complete(target, answer.choice, memoFn);
			if ("needVault" in done) return { kind: "stop", outcome: { block: "The vault is locked; the call did not run. Tell the owner to unlock it and try again." } };
		}
		if ("block" in done) return { kind: "stop", outcome: { block: done.block } };
		const now = options.hosts.resolve(prepared.hostName!); // a host of the owner's list now (hosts/adopt.ts), or a target without a hosts database
		if (now.kind === "invalid" || (now.kind === "target" && (!now.keyTrusted || now.login === undefined))) return { kind: "stop", outcome: { block: `${target.canonical}: the login was not remembered; nothing ran.` } };
		prepared.hostConfig = now.config;
		// The call now connects to this host: re-ask the vault for it (its identity and unlock need).
		evaluated.need = evaluated.vaultNeed(now.config)?.need;
	}
	return { kind: "approved" };
}

/**
 * Step 4: once the call may run — park until the owner unlocks the vault when it needs it, and record the identity the
 * host tools use (read back by tools/index.ts). Unattended runs never park on the vault.
 */
async function awaitVaultIfNeeded(
	options: GateOptions,
	call: ToolHookCall,
	api: HookApi,
	context: Context,
	prepared: PreparedCall,
	evaluated: EvaluatedCall,
): Promise<GateOutcome> {
	const unlock = evaluated.need?.unlock === true || evaluated.browserEval?.needsVaultUnlock === true;
	const detail = evaluated.need?.detail ?? evaluated.browserEval?.vaultDetail;
	if (unlock && options.vault !== undefined) {
		const parked = await parkUntilVaultUnlocked({
			options,
			call,
			api,
			context,
			origin: prepared.origin,
			hostLabel: prepared.hostConfig?.name ?? prepared.first?.canonical ?? prepared.hostName,
			summary: detail?.text ?? summarize(call.name, evaluated.shown),
		});
		if (parked !== undefined) return parked;
	}
	if (evaluated.need?.identity !== undefined) await api.memo(CALL_MEMO.identity, evaluated.need.identity, context);
	return undefined;
}

/**
 * When `prepareCall` stops with `{ block }` before `evaluatePolicy`
 * wrote a `decision` audit line, record one redacted `gate.blocked` decision so `afterTool`'s `outcome` line is never
 * orphaned in the audit log. Guarded by `CALL_MEMO.decisionAudited` so calls already audited in `evaluatePolicy` are
 * untouched, and park/sleep stops (`"kind" in outcome`) are ignored.
 */
async function auditEarlyBlock(
	options: GateOptions,
	call: ToolHookCall,
	api: HookApi,
	context: Context,
	outcome: GateStop,
): Promise<GateStop> {
	if (!("block" in outcome) || typeof outcome.block !== "string") return outcome;
	if (!(await once(api, CALL_MEMO.decisionAudited, context))) return outcome;
	const guard = options.guard;
	const args = (call.arguments ?? {}) as JsonObject;
	const shown = shownArgs(options.vault, call.name, args);
	const origin = await originOf(api, context);
	const verdict: GuardVerdict = {
		action: "deny",
		class: "unknown",
		rule: "gate.blocked",
		reason: guard.redact(outcome.block),
	};
	await api.memo(CALL_MEMO.verdict, verdict as unknown as JsonValue, context);
	guard.audit({
		kind: "decision",
		at: api.now(),
		input: {
			tool: call.name,
			arguments: redactJson(shown, (text) => guard.redact(text)),
			origin,
			conversationId: String(api.conversationId),
			callId: call.id,
			...(call.parent === undefined ? {} : { parentCallId: call.parent.callId }),
		},
		verdict,
	});
	return outcome;
}

export function createGateExtension(options: GateOptions): Extension {
	const { guard } = options;

	const beforeTool = async (call: ToolHookCall, api: HookApi, context: Context) => {
		const prep = await prepareCall(options, call, api, context);
		if (prep.kind === "stop") return auditEarlyBlock(options, call, api, context, prep.outcome);

		const evalRes = await evaluatePolicy(options, call, api, context, prep.prepared);
		if (evalRes.kind === "stop") return auditEarlyBlock(options, call, api, context, evalRes.outcome);

		if (evalRes.kind === "ask") {
			const appr = await awaitOwnerApproval({ options, call, api, context, prepared: prep.prepared, evaluated: evalRes.evaluated, state: evalRes.state });
			if (appr.kind === "stop") return appr.outcome;
		}

		return awaitVaultIfNeeded(options, call, api, context, prep.prepared, evalRes.evaluated);
	};

	const afterTool = createAfterToolHook({
		guard,
		approvalSignal: ApprovalSignal,
		approvalKey: APPROVAL_KEY,
		once,
	});

	return defineExtension({
		name: "jeffi-gate",
		hooks: [hook(ToolTask, { beforeTool, afterTool })],
	});
}
