/**
 * Policy matching: the matrix cell for a class on a host (tier, overrides, hard floors), and the argv, scoped-rule and
 * tool-label matches. Pure functions over a compiled `Policy` (src/guard/policy.ts builds and validates it).
 */
import type { CommandClass, GuardAction, HostTier, TargetTier } from "@jeffi/shared/protocol";
import { addressMatches } from "../hosts/target.ts";
import { globMatch } from "./glob.ts";
import { ACTION_RANK, type CommandPattern, type Override, type Policy, TIERS, type ToolLabel } from "./policy.ts";
import type { Origin } from "./types.ts";

const GLOB = /[*?]/;

export interface HostRef {
	name: string;
	/** `unclassified`: a direct target not on the owner's list, judged as the strictest tier. */
	tier: TargetTier;
	tags: readonly string[];
	/** The address the call connects to (canonical), for `match.address` overrides. */
	address?: string;
}

/** `tier`: the tier column being evaluated (an unclassified host is evaluated under every tier). */
function overrideMatches(o: Override, host: HostRef, tier: HostTier): boolean {
	const m = o.match;
	return (
		(m.host === undefined || m.host === host.name) &&
		(m.tag === undefined || host.tags.includes(m.tag)) &&
		// For an unclassified host every tier column is evaluated (strictest wins), each with its own tier's overrides.
		(m.tier === undefined || m.tier === tier) &&
		(m.address === undefined || (host.address !== undefined && addressMatches(m.address, host.address)))
	);
}

/**
 * The policy cell for one class. Without a host, or for an `unclassified` one, the strictest tier decides (overrides that
 * match it, e.g. by address, apply in every tier column first, so an override for all tiers can relax a range). Hard
 * floors are applied whatever the policy says.
 */
export function policyAction(policy: Policy, cls: CommandClass, origin: Origin, host: HostRef | undefined): GuardAction {
	if (origin === "unattended" && cls !== "read") return "deny";
	const cell = (tier: HostTier, h?: HostRef): GuardAction => {
		let action = policy.matrix[origin][cls][tier];
		if (h) for (const o of policy.overrides) {
			const v = overrideMatches(o, h, tier) ? o.cells[origin]?.[cls]?.[tier] : undefined;
			if (v) action = v;
		}
		return action;
	};
	const strictest = (h?: HostRef) => TIERS.map((t) => cell(t, h)).reduce((a, b) => (ACTION_RANK[b] > ACTION_RANK[a] ? b : a));
	let action: GuardAction = host === undefined ? strictest() : host.tier === "unclassified" ? strictest(host) : cell(host.tier, host);
	if (origin === "unattended" && action === "ask") action = "deny";
	return action;
}

function tokenMatch(pattern: string, value: string): boolean {
	if (pattern === "*") return true;
	if (!GLOB.test(pattern)) return pattern === value;
	return globMatch(pattern, value);
}

/** argv pattern match: literal tokens, `*` = exactly one argument (or a glob inside a token), `**` = any number. */
/**
 * Deny matching is the conservative inverse of allow matching: a word that is not literal (`$X`, `$(...)`)
 * may expand to any number of arguments, and input-fed commands (xargs) may get any extra arguments.
 */
export function looseArgvMatches(pattern: readonly string[], program: string, args: ReadonlyArray<string | null>, openArgs = false): boolean {
	const base = program.slice(program.lastIndexOf("/") + 1);
	const head = pattern[0];
	if (head === undefined || !(head.includes("/") ? tokenMatch(head, program) : tokenMatch(head, program) || tokenMatch(head, base))) return false;
	const pat = pattern.slice(1);
	const words: Array<string | null> = openArgs ? [...args, null] : [...args];
	const memo = new Map<number, boolean>();
	const go = (i: number, j: number): boolean => {
		const key = i * (words.length + 2) + j;
		const hit = memo.get(key);
		if (hit !== undefined) return hit;
		let r: boolean;
		if (j < words.length && words[j] === null) r = go(i, j + 1) || (i < pat.length && (go(i + 1, j) || go(i + 1, j + 1)));
		else if (i === pat.length) r = j === words.length;
		else if (pat[i] === "**") r = go(i + 1, j) || (j < words.length && go(i, j + 1));
		else r = j < words.length && tokenMatch(pat[i]!, words[j]!) && go(i + 1, j + 1);
		memo.set(key, r);
		return r;
	};
	return go(0, 0);
}

export function argvMatches(pattern: readonly string[], argv: readonly string[]): boolean {
	if (!argv.length) return false;
	// `/usr/bin/systemctl` matches a `systemctl` pattern; a pattern naming a full path must match exactly.
	const base = [argv[0]!.slice(argv[0]!.lastIndexOf("/") + 1), ...argv.slice(1)];
	return matchAgainst(pattern, argv) || (!pattern[0]?.includes("/") && matchAgainst(pattern, base));
}

/** Memoized (pattern position × word position): at most |pattern|·|argv| steps, whatever the `**` layout. */
function matchAgainst(pattern: readonly string[], argv: readonly string[]): boolean {
	const memo = new Map<number, boolean>();
	const go = (i: number, j: number): boolean => {
		const key = i * (argv.length + 1) + j;
		const hit = memo.get(key);
		if (hit !== undefined) return hit;
		let r: boolean;
		if (i === pattern.length) r = j === argv.length;
		else if (pattern[i] === "**") r = go(i + 1, j) || (j < argv.length && go(i, j + 1));
		else r = j < argv.length && tokenMatch(pattern[i]!, argv[j]!) && go(i + 1, j + 1);
		memo.set(key, r);
		return r;
	};
	return go(0, 0);
}

/**
 * Whether a scoped command rule applies to `host`. `strict` (deny rules): an unclassified host counts as every tier, so a
 * deny scoped to `prod` reaches it; an allow scoped to a tier never does.
 */
export function patternApplies(p: CommandPattern, host: HostRef | undefined, strict = false): boolean {
	if (!p.hosts && !p.tags && !p.tiers) return true;
	if (!host) return false;
	const tierOk = !p.tiers || (host.tier === "unclassified" ? strict : p.tiers.includes(host.tier));
	return (!p.hosts || p.hosts.includes(host.name)) && (!p.tags || p.tags.some((t) => host.tags.includes(t))) && tierOk;
}

export function toolLabel(policy: Policy, tool: string): ToolLabel | undefined {
	return policy.tools.find((t) => (GLOB.test(t.pattern) ? globMatch(t.pattern, tool) : t.pattern === tool));
}
