// createGuard(): classify a tool call, apply policy, redact, audit. Pure apart from the audit append.
//
// The policy is live (Settings → Policy, src/config/policy.ts): `source` returns the compiled policy in force, a new
// object whenever the owner saved a new one. Every decision takes ONE snapshot (the policy and the path rules built from
// it) at its start and uses only that, so a save landing mid-decision never mixes two policies; an invalid save never
// reaches the source (the settings store refuses it), so the previous policy stays in force.
import { resolve } from "node:path";
import type { CommandClass, GuardAction, GuardVerdict, Json } from "@jeffi/shared/protocol";
import { classifyCommand, maxClass, SEVERITY, type CommandClassification, type Finding, type Part } from "./classify.ts";
import { classifyFilePath, type PathRules, type ProtectedPath } from "./paths.ts";
import { ACTION_RANK, defaultPolicy, HOST_EXECUTION_TOOLS, type Policy } from "./policy.ts";
import { validatePolicy } from "./policy-doc.ts";
import { argvMatches, looseArgvMatches, patternApplies, policyAction, toolLabel, type HostRef } from "./match.ts";
import { redactKeyShapes, redactText } from "./redact.ts";
import { createAuditWriter } from "./audit.ts";
import { DEFAULT_HINTS, type AuditRecord, type Guard, type GuardInput, type GuardSettings, type Origin } from "./types.ts";
import { checkActor, haCallClass, isRoomSwitch, NOTIFY_ASK, notifyService, type ActorLookups } from "./actor.ts";

/** Where messages say the owner changes the policy. */
const POLICY_HOME = "Settings → Policy";

const ROOM_SWITCH: GuardVerdict = { action: "allow", class: "write", rule: "actor.room-switch", reason: "A room speaker switches the devices of its own room without asking." };

function failClosed(redact: (text: string) => string, text: string): string {
	try {
		return redact(text);
	} catch {
		return "[REDACTED: redaction failed]";
	}
}

export interface GuardOptions {
	/** A fixed policy document (tests, tools): validated once; an invalid one makes createGuard throw. */
	policy?: unknown;
	/** The live policy (wins over `policy`): called at the start of every decision; return the same object while unchanged. */
	source?: () => Policy;
	/** Expand the owner's extra protected paths (e.g. add their realpaths on this machine), once per policy. */
	expandPaths?: (paths: ProtectedPath[]) => ProtectedPath[];
	/** Directory for the daily audit files. */
	auditDir: string;
	/** The agent's data directory ($AGENT_DATA): never written by tools; its ssh/ subdirectory is never read. */
	dataDir?: string;
	/** More paths the agent must never change (and optionally never read), on any host. */
	protectedPaths?: ProtectedPath[];
	/** Where audit failures are reported (default: stderr). */
	onAuditError?: (message: string) => void;
}

/** The settings of the built-in policy (what a guard without `settings()` means). */
export function defaultGuardSettings(): GuardSettings {
	const p = defaultPolicy();
	return { grants: p.grants, memory: p.memory };
}

export interface ToolClassification {
	class: CommandClass;
	rule: string;
	reason: string;
	hint?: string;
	parts: Part[];
	remoteCode: boolean;
}

const F = (cls: CommandClass, rule: string, reason: string, hint?: string): Finding => (hint ? { class: cls, rule, reason, hint } : { class: cls, rule, reason });
const one = (f: Finding): ToolClassification => ({ ...f, parts: [{ argv: null, findings: [f] }], remoteCode: false });

function argString(args: Json, ...keys: string[]): string | undefined {
	if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
	for (const k of keys) {
		const v = args[k];
		if (typeof v === "string") return v;
	}
	return undefined;
}

/** What a classification may also read: the policy's tool labels, the class floors and defaults of tools, the Home Assistant entity lookup. */
export interface ClassifyToolOptions {
	policy?: Policy | undefined;
	floor?: ((tool: string) => CommandClass | undefined) | undefined;
	defaultClass?: ((tool: string) => CommandClass | undefined) | undefined;
	haEntity?: ActorLookups["entity"] | undefined;
}

/**
 * Classify any tool call. `floor`: the mildest class a tool may get whatever its label says (an MCP tool its server marks
 * destructive stays destructive even under a `read` label or glob).
 */
export function classifyToolCall(tool: string, args: Json, rules: PathRules, options: ClassifyToolOptions = {}): ToolClassification {
	const { policy, floor, defaultClass, haEntity } = options;
	switch (tool) {
		case "bash": {
			const command = argString(args, "command");
			if (command === undefined) return one(F("unknown", "tool.bash.no-command", "The bash call has no command string.", "Pass the command as `command`."));
			const c: CommandClassification = classifyCommand(command, { rules });
			return c;
		}
		case "read":
		case "ls": {
			const path = argString(args, "path", "file_path") ?? (tool === "ls" ? "." : undefined);
			if (path === undefined) return one(F("unknown", `tool.${tool}.no-path`, `The ${tool} call has no path.`, "Pass the path as `path`."));
			return one(classifyFilePath(path, tool === "ls" ? "meta" : "read", rules) ?? F("read", `tool.${tool}`, `\`${tool} ${path}\` only reads.`));
		}
		case "write":
		case "edit": {
			const path = argString(args, "path", "file_path");
			if (path === undefined) return one(F("unknown", `tool.${tool}.no-path`, `The ${tool} call has no path.`, "Pass the path as `path`."));
			return one(classifyFilePath(path, "write", rules) ?? F("write", `tool.${tool}`, `\`${tool} ${path}\` changes a file.`, DEFAULT_HINTS.write));
		}
		case "hosts":
			return one(F("read", "tool.hosts", "`hosts` lists the inventory."));
	}
	if (tool === "ha_control" && notifyService(args) !== undefined) return one(F(NOTIFY_ASK.class, NOTIFY_ASK.rule, NOTIFY_ASK.reason, NOTIFY_ASK.hint));
	const haClass = haCallClass(tool, args, haEntity);
	if (haClass === "destructive") return one(F("destructive", `tool.${tool}.destructive`, `\`${tool}\` touches a lock, an alarm, a garage, door or gate cover, or deletes configuration.`, DEFAULT_HINTS.destructive || undefined));
	const label = policy && toolLabel(policy, tool);
	if (haClass === "read" && label?.builtin) return one(F("read", `tool.${tool}.read`, `\`${tool}\` only reads.`));
	const min = floor?.(tool);
	if (label) {
		const where = label.builtin ? "by Jeffi" : `in ${POLICY_HOME} (${label.pattern})`;
		if (min !== undefined && SEVERITY[min] > SEVERITY[label.class]) {
			return one(F(min, `tool.label.${min}`, `\`${tool}\` is labelled ${label.class} ${where}, but its server marks it ${min}, so it is treated as ${min}.`, DEFAULT_HINTS[min] || undefined));
		}
		return one(F(label.class, `tool.label.${label.class}`, `\`${tool}\` is labelled ${label.class} ${where}.`, DEFAULT_HINTS[label.class] || undefined));
	}
	const def = defaultClass?.(tool);
	if (def !== undefined) {
		const effective = min === undefined ? def : maxClass(def, min);
		return one(F(effective, `tool.mcp.${effective}`, `\`${tool}\` is treated as ${effective} by its MCP server's trust setting (Settings → MCP servers).`, DEFAULT_HINTS[effective] || undefined));
	}
	const cls = min === undefined ? "unknown" : maxClass("unknown", min);
	return one(F(cls, "tool.unknown", `\`${tool}\` is not a tool the guard knows.`, `Ask the owner to approve it, or to give it a class in ${POLICY_HOME} → Tools.`));
}

interface Decision {
	action: GuardAction;
	finding: Finding;
	source: "policy" | "pattern-allow";
}

export type DecideHooks = Omit<ClassifyToolOptions, "policy">;

export function decide(input: GuardInput, policy: Policy, rules: PathRules, hooks: DecideHooks = {}): GuardVerdict {
	const { floor, defaultClass, haEntity } = hooks;
	const host: HostRef | undefined = input.host ? { name: input.host.name, tier: input.host.tier, tags: input.host.tags, ...(input.host.address === undefined ? {} : { address: input.host.address }) } : undefined;
	const origin: Origin = input.origin === "interactive" ? "interactive" : "unattended";
	const where = host ? `${host.tier} (${host.name})` : "no host, so the strictest tier";
	const verdict = (action: GuardAction, f: Finding, why?: string): GuardVerdict => {
		const v: GuardVerdict = { action, class: f.class, rule: f.rule, reason: why ?? f.reason };
		if (action !== "allow") v.hint = f.hint || DEFAULT_HINTS[f.class] || undefined;
		if (action !== "allow" && origin === "unattended") v.hint = `Unattended runs never change hosts: report the exact proposed command to the owner instead. ${v.hint ?? ""}`.trim();
		if (v.hint === undefined) delete v.hint;
		return v;
	};

	if (HOST_EXECUTION_TOOLS.has(input.tool) && !host) {
		return verdict("deny", F("unknown", "guard.no-host", `\`${input.tool}\` needs a target host and none was resolved.`, "Pass `host` naming an inventory host."));
	}
	const cwd = input.host?.cwd;
	const c = classifyToolCall(input.tool, input.arguments, { ...rules, cwd: [cwd !== undefined && cwd.startsWith("/") ? cwd : "~"] }, { policy, floor, defaultClass, haEntity });
	const findings = c.parts.flatMap((p) => p.findings);

	for (const part of c.parts) {
		const hit = policy.deny.find((p) => patternApplies(p, host, true) && (part.argv ? argvMatches(p.argv, part.argv) : part.program !== undefined && looseArgvMatches(p.argv, part.program, part.args ?? [], part.openArgs)));
		if (hit && !part.argv) return verdict("deny", F(part.findings[0]?.class ?? "unknown", "policy.command.deny", `\`${part.program}\` with non-literal arguments may match the deny pattern ${hit.source} in ${POLICY_HOME}.`, "The owner has blocked this command; do not retry it."));
		if (!part.argv) continue;
		if (hit) return verdict("deny", F(part.findings[0]?.class ?? "unknown", "policy.command.deny", `\`${part.argv.join(" ")}\` matches the deny pattern ${hit.source} in ${POLICY_HOME}.`, "The owner has blocked this command; do not retry it."));
	}

	// Code piped from the network into a shell on prod always asks in a chat, and unattended runs refuse it.
	const remoteCode = c.remoteCode && (!host || host.tier === "prod" || host.tier === "unclassified")
		? F("dynamic", "forbidden.remote-code-prod", "Code downloaded from the network is piped into a shell on a prod host.", "Download the script, show it, and run reviewed commands; never pipe the network into a shell on prod.")
		: undefined;
	if (remoteCode && origin === "unattended") return verdict("deny", remoteCode);

	let worst: Decision | undefined;
	const consider = (d: Decision) => {
		if (!worst || ACTION_RANK[d.action] > ACTION_RANK[worst.action] || (ACTION_RANK[d.action] === ACTION_RANK[worst.action] && SEVERITY[d.finding.class] > SEVERITY[worst.finding.class])) worst = d;
	};
	// In a chat it asks, but a stricter answer of another part (an owner's deny cell) still wins.
	if (remoteCode) consider({ action: "ask", finding: remoteCode, source: "policy" });
	for (const part of c.parts) {
		const allowedBy = origin === "interactive" && part.argv && !part.findings.some((f) => f.class === "dynamic" || f.rule.startsWith("path."))
			? policy.allow.find((p) => patternApplies(p, host) && argvMatches(p.argv, part.argv!))
			: undefined;
		if (allowedBy) {
			consider({ action: "allow", finding: F(part.findings[0]?.class ?? "read", "policy.command.allow", `\`${part.argv!.join(" ")}\` matches the allow pattern ${allowedBy.source} in ${POLICY_HOME}.`), source: "pattern-allow" });
			continue;
		}
		for (const f of part.findings) consider({ action: policyAction(policy, f.class, origin, host), finding: f, source: "policy" });
	}
	if (!worst) return verdict("deny", F("unknown", "guard.nothing-classified", "Nothing in the call could be classified.", "Send a plain command."));
	const top = findings.reduce<Finding | undefined>((a, f) => (!a || SEVERITY[f.class] > SEVERITY[a.class] ? f : a), undefined) ?? worst.finding;
	if (worst.source === "pattern-allow" && worst.action === "allow") {
		const allPattern = c.parts.every((p) => p.argv && policy.allow.some((a) => patternApplies(a, host) && argvMatches(a.argv, p.argv!)));
		if (allPattern) return { action: "allow", class: top.class, rule: "policy.command.allow", reason: worst.finding.reason };
	}
	const f = worst.finding;
	const why = `${f.reason.replace(/\.$/, "")} (${f.class} on ${where}, ${origin}: ${worst.action}).`;
	const out = verdict(worst.action, f, why);
	if (worst.action === "allow") out.class = top.class;
	return out;
}

/** Build the guard. Throws a PolicyError if a fixed `policy` document is invalid. */
export function createGuard(options: GuardOptions): Guard {
	const fixed = options.source === undefined ? (options.policy !== undefined ? validatePolicy(options.policy, "inline policy") : defaultPolicy()) : undefined;
	const source = options.source ?? (() => fixed!);
	// The built-in protected paths: never part of the policy document, so no save can remove one.
	const builtinPaths: ProtectedPath[] = [
		{ path: resolve(options.auditDir), label: "the agent's audit log" },
		...(options.dataDir ? [{ path: resolve(options.dataDir, "ssh"), readForbidden: true, label: "the agent's SSH identities" }, { path: resolve(options.dataDir), label: "the agent's data" }] : []),
		...(options.protectedPaths ?? []),
	];
	const write = createAuditWriter(options.auditDir, options.onAuditError);
	let floor: ((tool: string) => CommandClass | undefined) | undefined;
	let defaultClass: ((tool: string) => CommandClass | undefined) | undefined;
	const lookups: ActorLookups = { actor: undefined, entity: undefined };
	// One snapshot per policy object: the policy and the path rules built from it, swapped together.
	let snap: { policy: Policy; rules: PathRules } | undefined;
	const snapshot = (): { policy: Policy; rules: PathRules } => {
		const policy = source();
		if (snap?.policy !== policy) {
			const owner: ProtectedPath[] = policy.protectedPaths.map((p) => ({ path: p.path, ...(p.readForbidden ? { readForbidden: true } : {}), label: `a path the owner protected in ${POLICY_HOME}` }));
			snap = { policy, rules: { agentPaths: [...builtinPaths, ...(options.expandPaths ? options.expandPaths(owner) : owner)] } };
		}
		return snap;
	};
	return {
		setToolFloor(fn) {
			floor = fn;
		},
		setToolDefault(fn) {
			defaultClass = fn;
		},
		setActorPolicy(fn) {
			lookups.actor = fn;
		},
		setHaEntityLookup(fn) {
			lookups.entity = fn;
		},
		setOAuthMcpTool(fn) {
			lookups.oauthMcpTool = fn;
		},
		setHouseholdMcpTool(fn) {
			lookups.householdMcpTool = fn;
		},
		evaluate(input) {
			try {
				const { policy, rules } = snapshot();
				const actor = checkActor(input, lookups);
				if (actor !== undefined && "deny" in actor) return actor.deny;
				const verdict = decide(input, policy, rules, { floor, defaultClass, haEntity: lookups.entity });
				if (actor !== undefined) return verdict.action === "deny" ? verdict : actor.elevate;
				// While the saved rules are unreadable they may be stricter than this, so a speaker asks like everyone else.
				const asksToWrite = verdict.action === "ask" && verdict.class === "write" && !policy.unreadable;
				return asksToWrite && isRoomSwitch(input, lookups.entity) ? ROOM_SWITCH : verdict;
			} catch (e) {
				return { action: "deny", class: "unknown", rule: "guard.error", reason: `The guard failed while checking this call (${e instanceof Error ? e.message : String(e)}).`, hint: "Retry with a simpler call; report this to the owner if it persists." };
			}
		},
		redact: (text) => failClosed(redactText, text),
		redactCode: (text) => failClosed(redactKeyShapes, text),
		audit(record: AuditRecord) {
			write(record);
		},
		close: () => write.flush(),
		settings(): GuardSettings {
			const { policy } = snapshot();
			return { grants: policy.grants, memory: policy.memory };
		},
	};
}
