/**
 * Validation of a policy document (Settings → Policy, or a partial one in tests): one validator per field, each
 * collecting problems by path into the shared context; `normalizePolicyDoc` runs them in document order and fills what the
 * document omits with the built-in defaults. The hard floors listed in src/guard/policy.ts are enforced here.
 */
import { posix } from "node:path";
import { addressPatternProblem, type CommandClass, type GuardAction, type HostTier, type PartialPolicyCells, type PolicyCells, type PolicyCommandRule, type PolicyDoc, type PolicyOverride } from "@jeffi/shared/protocol";
import {
	ACTIONS,
	CLASSES,
	compilePolicy,
	type CompileOptions,
	defaultPolicyDoc,
	GUARD_CLASSIFIED_TOOLS,
	type Policy,
	PolicyError,
	POLICY_LIMITS,
	TIERS,
} from "./policy.ts";
import { runsOtherCommands } from "./parse/wrappers.ts";
import type { Origin } from "./types.ts";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (xs: readonly string[]) => xs.join("|");

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const GLOB = /[*?]/;
const TOOL_NAME = /^[A-Za-z0-9_.:*?-]+$/;
const SCOPE_NAME = /^[^\s*?]+$/;

export interface NormalizeOptions {
	/** For messages. */
	source?: string;
	/** The server's own tools and their classes: an entry for one of them is refused (its class is fixed). */
	lockedTools?: ReadonlyMap<string, CommandClass>;
}

/** What every validator reads and writes: the problems found so far and the document being filled. */
interface Ctx {
	problems: string[];
	p: PolicyDoc;
	options: NormalizeOptions;
}

function cellRow(ctx: Ctx, cls: string, v: unknown, at: string, origin: Origin): Partial<Record<HostTier, GuardAction>> {
	const { problems } = ctx;
	const row: Partial<Record<HostTier, GuardAction>> = {};
	const set = (tier: HostTier, action: unknown, where: string) => {
		if (!ACTIONS.includes(action as GuardAction)) {
			problems.push(`${where}: ${JSON.stringify(action)} is not an action (${list(ACTIONS)})`);
			return;
		}
		if (origin === "unattended" && cls !== "read" && action !== "deny") problems.push(`${where}: unattended runs never change anything; only read can be anything but deny`);
		else if (origin === "unattended" && action === "ask") problems.push(`${where}: unattended runs cannot ask (nobody is there to answer); use allow or deny`);
		else row[tier] = action as GuardAction;
	};
	if (typeof v === "string") for (const t of TIERS) set(t, v, `${at}.${cls}`);
	else if (isObj(v)) {
		for (const [tier, action] of Object.entries(v)) {
			if (!TIERS.includes(tier as HostTier)) problems.push(`${at}.${cls}.${tier}: "${tier}" is not ${list(TIERS)}`);
			else set(tier as HostTier, action, `${at}.${cls}.${tier}`);
		}
	} else problems.push(`${at}.${cls}: must be an action or a mapping of tier → action`);
	return row;
}

function cells(ctx: Ctx, value: unknown, at: string, origin: Origin): PartialPolicyCells {
	const out: PartialPolicyCells = {};
	if (value === undefined || value === null) return out;
	if (!isObj(value)) {
		ctx.problems.push(`${at}: must be a mapping of class → action`);
		return out;
	}
	for (const [cls, v] of Object.entries(value)) {
		if (!CLASSES.includes(cls as CommandClass)) {
			ctx.problems.push(`${at}.${cls}: "${cls}" is not a class (${list(CLASSES)})`);
			continue;
		}
		out[cls as CommandClass] = cellRow(ctx, cls, v, at, origin);
	}
	return out;
}

function applyCells(target: PolicyCells, partial: PartialPolicyCells): void {
	for (const [cls, row] of Object.entries(partial)) Object.assign(target[cls as CommandClass], row);
}

function strings(ctx: Ctx, v: unknown, at: string, check: (ctx: Ctx, s: string, where: string) => void, max = POLICY_LIMITS.maxScope): string[] | undefined {
	if (v === undefined) return undefined;
	const arr = typeof v === "string" ? [v] : v;
	if (!Array.isArray(arr) || !arr.every((x) => typeof x === "string" && x.length > 0)) {
		ctx.problems.push(`${at}: must be a list of non-empty strings`);
		return undefined;
	}
	if (arr.length > max) ctx.problems.push(`${at}: at most ${max} entries`);
	for (const [i, x] of (arr as string[]).entries()) check(ctx, x, `${at}[${i}]`);
	return [...new Set(arr as string[])];
}

function scopeName(ctx: Ctx, s: string, where: string): void {
	if (s.length > 100 || CONTROL.test(s) || !SCOPE_NAME.test(s)) ctx.problems.push(`${where}: "${s.slice(0, 40)}" must be a plain name (no spaces or wildcards, at most 100 characters)`);
}

function tierName(ctx: Ctx, s: string, where: string): void {
	if (!TIERS.includes(s as HostTier)) ctx.problems.push(`${where}: "${s}" is not ${list(TIERS)}`);
}

/** One `match.<key>` of an override; the normalized value goes into `match`. */
function overrideMatchKey(ctx: Ctx, match: PolicyOverride["match"], k: string, v: unknown, at: string): void {
	const { problems } = ctx;
	if (k !== "host" && k !== "tag" && k !== "tier" && k !== "address") problems.push(`${at}.match.${k}: unknown key (expected host, tag, tier, address)`);
	else if (typeof v !== "string" || !v) problems.push(`${at}.match.${k}: must be a non-empty string`);
	else if (k === "address") {
		// Never a match-everything pattern: exact address or name, a CIDR no wider than /8 (IPv4) or /32 (IPv6), or *.<domain>.
		const problem = v.length > 255 || CONTROL.test(v) ? `"${v.slice(0, 40)}" is not an address` : addressPatternProblem(v);
		if (problem !== undefined) problems.push(`${at}.match.address: ${problem}`);
		else match.address = v.trim().toLowerCase();
	} else if (k === "tier") {
		if (!TIERS.includes(v as HostTier)) problems.push(`${at}.match.tier: "${v}" is not ${list(TIERS)}`);
		else match.tier = v as HostTier;
	} else {
		scopeName(ctx, v, `${at}.match.${k}`);
		match[k] = v;
	}
}

function override(ctx: Ctx, o: unknown, i: number): void {
	const { problems } = ctx;
	const at = `overrides[${i}]`;
	if (!isObj(o)) return void problems.push(`${at}: must be a mapping`);
	for (const k of Object.keys(o)) if (!["match", "interactive", "unattended"].includes(k)) problems.push(`${at}.${k}: unknown key (expected match, interactive, unattended)`);
	const m = o.match;
	if (!isObj(m) || !Object.keys(m).length) return void problems.push(`${at}.match: must name a host, tag, tier or address`);
	const match: PolicyOverride["match"] = {};
	for (const [k, v] of Object.entries(m)) overrideMatchKey(ctx, match, k, v, at);
	const interactive = cells(ctx, o.interactive, `${at}.interactive`, "interactive");
	const unattended = cells(ctx, o.unattended, `${at}.unattended`, "unattended");
	if (!Object.keys(interactive).length && !Object.keys(unattended).length) problems.push(`${at}: sets nothing (add interactive or unattended rules)`);
	ctx.p.overrides.push({ match, ...(Object.keys(interactive).length ? { interactive } : {}), ...(Object.keys(unattended).length ? { unattended } : {}) });
}

function overrides(ctx: Ctx, raw: unknown): void {
	if (raw === undefined) return;
	if (!Array.isArray(raw)) return void ctx.problems.push("overrides: must be a list");
	if (raw.length > POLICY_LIMITS.maxRules) ctx.problems.push(`overrides: at most ${POLICY_LIMITS.maxRules} entries`);
	raw.slice(0, POLICY_LIMITS.maxRules).forEach((o: unknown, i: number) => override(ctx, o, i));
}

/** Consecutive `**` match what one does; one is kept (keeps matching linear in practice). */
function collapse(argv: string[]): string[] {
	return argv.filter((w, i) => !(w === "**" && argv[i - 1] === "**"));
}

function commandArgv(ctx: Ctx, argv: unknown[], at: string): void {
	const { problems } = ctx;
	if (argv.length > POLICY_LIMITS.maxArgv) problems.push(`${at}.argv: at most ${POLICY_LIMITS.maxArgv} words`);
	for (const [j, w] of (argv as string[]).entries()) {
		if (w.length > POLICY_LIMITS.maxToken || CONTROL.test(w)) problems.push(`${at}.argv[${j}]: at most ${POLICY_LIMITS.maxToken} characters, no control characters`);
		else if (w !== "**" && w.includes("**")) problems.push(`${at}.argv[${j}]: \`**\` stands alone (any number of words)`);
	}
	const program = argv[0] as string;
	if (GLOB.test(program) || program.includes("[")) problems.push(`${at}.argv[0]: the program name must be literal (no * or ?)`);
	else if (runsOtherCommands(program)) problems.push(`${at}.argv[0]: patterns match after wrappers like ${program} are removed; start with the wrapped program`);
}

function commandRule(ctx: Ctx, kind: "allow" | "deny", r: unknown, i: number): void {
	const { problems } = ctx;
	const at = `commands.${kind}[${i}]`;
	if (!isObj(r)) return void problems.push(`${at}: must be a mapping with argv`);
	for (const k of Object.keys(r)) if (!["argv", "hosts", "tags", "tiers"].includes(k)) problems.push(`${at}.${k}: unknown key (expected argv, hosts, tags, tiers)`);
	const argv = r.argv;
	if (!Array.isArray(argv) || !argv.length || !argv.every((x) => typeof x === "string" && x.length > 0)) return void problems.push(`${at}.argv: must be a non-empty list of words, e.g. [systemctl, restart, nginx]`);
	commandArgv(ctx, argv, at);
	const pattern: PolicyCommandRule = { argv: collapse(argv as string[]) };
	const hosts = strings(ctx, r.hosts, `${at}.hosts`, scopeName);
	const tags = strings(ctx, r.tags, `${at}.tags`, scopeName);
	const tiers = strings(ctx, r.tiers, `${at}.tiers`, tierName) as HostTier[] | undefined;
	if (hosts?.length) pattern.hosts = hosts;
	if (tags?.length) pattern.tags = tags;
	if (tiers?.length) pattern.tiers = tiers;
	ctx.p.commands[kind].push(pattern);
}

function commands(ctx: Ctx, raw: unknown): void {
	const { problems } = ctx;
	if (raw === undefined) return;
	if (!isObj(raw)) return void problems.push("commands: must be a mapping with allow and/or deny");
	for (const k of Object.keys(raw)) if (k !== "allow" && k !== "deny") problems.push(`commands.${k}: unknown key (expected allow, deny)`);
	for (const kind of ["allow", "deny"] as const) {
		const rows = raw[kind];
		if (rows === undefined) continue;
		if (!Array.isArray(rows)) {
			problems.push(`commands.${kind}: must be a list`);
			continue;
		}
		if (rows.length > POLICY_LIMITS.maxRules) problems.push(`commands.${kind}: at most ${POLICY_LIMITS.maxRules} entries`);
		rows.slice(0, POLICY_LIMITS.maxRules).forEach((r: unknown, i: number) => commandRule(ctx, kind, r, i));
	}
}

function toolPattern(ctx: Ctx, name: string, where: string): boolean {
	if (name.length > POLICY_LIMITS.maxToolName || !TOOL_NAME.test(name)) {
		ctx.problems.push(`${where}: "${name.slice(0, 60)}" must be a tool name or glob (letters, digits, _ . : - * ?; at most ${POLICY_LIMITS.maxToolName})`);
		return false;
	}
	const first = name.search(GLOB);
	if (first >= 0 && first < 3) {
		ctx.problems.push(`${where}: "${name}" matches too much; a pattern needs at least 3 literal characters before the first * or ? (e.g. mcp__github__*)`);
		return false;
	}
	return true;
}

function tools(ctx: Ctx, raw: unknown): void {
	const { problems, p, options } = ctx;
	if (raw === undefined) return;
	if (!isObj(raw)) return void problems.push("tools: must be a mapping of tool name (or glob) → class");
	const entries = Object.entries(raw);
	if (entries.length > POLICY_LIMITS.maxTools) problems.push(`tools: at most ${POLICY_LIMITS.maxTools} entries`);
	for (const [name, cls] of entries.slice(0, POLICY_LIMITS.maxTools)) {
		const at = `tools.${name.slice(0, 80)}`;
		if (!toolPattern(ctx, name, at)) continue;
		if (GUARD_CLASSIFIED_TOOLS.includes(name)) problems.push(`${at}: built-in host tools are classified by the guard and cannot be relabelled`);
		else if (options.lockedTools?.has(name)) problems.push(`${at}: Jeffi's own tool keeps its built-in class (${options.lockedTools.get(name)})`);
		else if (!CLASSES.includes(cls as CommandClass)) problems.push(`${at}: ${JSON.stringify(cls)} is not a class (${list(CLASSES)})`);
		else p.tools[name] = cls as CommandClass;
	}
}

function numbers<T extends object>(ctx: Ctx, value: unknown, at: string, target: T, bounds: Record<keyof T & string, readonly [number, number]>): void {
	if (value === undefined) return;
	const keys = Object.keys(bounds);
	if (!isObj(value)) return void ctx.problems.push(`${at}: must be a mapping of ${keys.join(", ")}`);
	for (const [k, v] of Object.entries(value)) {
		const range = (bounds as Record<string, readonly [number, number]>)[k];
		if (range === undefined) ctx.problems.push(`${at}.${k}: unknown key (expected ${keys.join(", ")})`);
		else if (typeof v !== "number" || !Number.isInteger(v) || v < range[0] || v > range[1]) ctx.problems.push(`${at}.${k}: a whole number from ${range[0]} to ${range[1]}`);
		else (target as Record<string, number>)[k] = v;
	}
}

function protectedPath(ctx: Ctx, seen: Set<string>, e: unknown, i: number): void {
	const { problems } = ctx;
	const at = `protectedPaths[${i}]`;
	const entry = typeof e === "string" ? { path: e } : e;
	if (!isObj(entry)) return void problems.push(`${at}: must be {path, readForbidden}`);
	for (const k of Object.keys(entry)) if (k !== "path" && k !== "readForbidden") problems.push(`${at}.${k}: unknown key (expected path, readForbidden)`);
	const path = entry.path;
	if (typeof path !== "string" || !path.startsWith("/") || path.length > POLICY_LIMITS.maxPathChars || CONTROL.test(path)) return void problems.push(`${at}.path: an absolute path (starts with /), no control characters`);
	const normal = posix.normalize(path).replace(/(.)\/+$/, "$1");
	if (normal === "/") return void problems.push(`${at}.path: protecting / would stop the agent from doing anything; name a directory or file`);
	if (entry.readForbidden !== undefined && typeof entry.readForbidden !== "boolean") problems.push(`${at}.readForbidden: must be true or false`);
	if (seen.has(normal)) return;
	seen.add(normal);
	ctx.p.protectedPaths.push({ path: normal, readForbidden: entry.readForbidden === true });
}

function protectedPaths(ctx: Ctx, raw: unknown): void {
	if (raw === undefined) return;
	if (!Array.isArray(raw)) return void ctx.problems.push("protectedPaths: must be a list");
	if (raw.length > POLICY_LIMITS.maxPaths) ctx.problems.push(`protectedPaths: at most ${POLICY_LIMITS.maxPaths} entries`);
	const seen = new Set<string>();
	raw.slice(0, POLICY_LIMITS.maxPaths).forEach((e: unknown, i: number) => protectedPath(ctx, seen, e, i));
}

/** The document is plain data of a bounded size and has no unknown top-level key or version. */
function checkShape(doc: Record<string, unknown>, source: string, problems: string[]): void {
	let size = 0;
	try {
		size = JSON.stringify(doc).length;
	} catch {
		throw new PolicyError(source, ["the policy is not plain data"]);
	}
	if (size > POLICY_LIMITS.maxBytes) throw new PolicyError(source, [`the policy is too large (${size} bytes; at most ${POLICY_LIMITS.maxBytes})`]);
	const known = new Set(["version", "interactive", "unattended", "overrides", "commands", "tools", "grants", "memory", "protectedPaths"]);
	for (const k of Object.keys(doc)) if (!known.has(k)) problems.push(`${k}: unknown key (expected ${[...known].filter((x) => x !== "version").join(", ")})`);
	if (doc.version !== undefined && doc.version !== 1) problems.push(`version: ${JSON.stringify(doc.version)} is not supported (use 1)`);
}

/**
 * Validate a policy document and fill what it omits with the built-in defaults. Accepts the full shape Settings →
 * Policy sends and partial documents (a cell may be one action for every tier). Throws a PolicyError listing every
 * problem by path; nothing that weakens a hard floor passes.
 */
export function normalizePolicyDoc(raw: unknown, options: NormalizeOptions = {}): PolicyDoc {
	const source = options.source ?? "policy";
	const doc = raw ?? {};
	if (!isObj(doc)) throw new PolicyError(source, ["the policy must be an object"]);
	const ctx: Ctx = { problems: [], p: defaultPolicyDoc(), options };
	const { p } = ctx;
	checkShape(doc, source, ctx.problems);
	applyCells(p.interactive, cells(ctx, doc.interactive, "interactive", "interactive"));
	applyCells(p.unattended, cells(ctx, doc.unattended, "unattended", "unattended"));
	overrides(ctx, doc.overrides);
	commands(ctx, doc.commands);
	tools(ctx, doc.tools);
	numbers(ctx, doc.grants, "grants", p.grants, { minutes: POLICY_LIMITS.grantsMinutes, idleMinutes: POLICY_LIMITS.grantsMinutes });
	numbers(ctx, doc.memory, "memory", p.memory, POLICY_LIMITS.memory);
	if (p.grants.idleMinutes > p.grants.minutes) p.grants.idleMinutes = p.grants.minutes;
	protectedPaths(ctx, doc.protectedPaths);
	if (ctx.problems.length) throw new PolicyError(source, [...new Set(ctx.problems)]);
	return p;
}

/** normalize + compile (tests and inline documents). */
export function validatePolicy(doc: unknown, source = "policy", options: Omit<NormalizeOptions, "source"> & Omit<CompileOptions, "source"> = {}): Policy {
	return compilePolicy(normalizePolicyDoc(doc, { ...options, source }), { ...options, source });
}
