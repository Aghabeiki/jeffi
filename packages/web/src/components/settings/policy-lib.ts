/**
 * Settings → Policy: the form's draft of the policy document and the conversions both ways. The server validates every
 * save again (and refuses anything that weakens a hard floor); the checks here only explain problems before sending.
 *
 * Per-host overrides are edited as flat rules (`match` + one origin/class/action each). A cell that differs per tier is
 * shown as one rule per tier with that tier in its match: a host has one tier, so this means the same.
 */
import { addressPatternProblem, type CommandClass, type GuardAction, type HostTier, type PolicyCells, type PolicyCommandRule, type PolicyDoc, type PolicyLimits, type PolicyOrigin, type PolicyOverride } from "@jeffi/shared/protocol";

export const TIERS: readonly HostTier[] = ["prod", "staging", "lab"];
/** Classes the owner can set in the matrix. */
export const COMMAND_CLASSES: readonly CommandClass[] = ["read", "write", "destructive", "dynamic", "unknown"];
export const ACTIONS: readonly GuardAction[] = ["allow", "ask", "deny"];

export const CLASS_HINTS: Record<CommandClass, string> = {
	read: "only looks (ps, df, cat, journalctl)",
	write: "a bounded change (restart a service, edit a config)",
	destructive: "hard to undo (rm -rf, prune, DROP, reboot)",
	dynamic: "targets not exact ($VAR, globs, $(...))",
	unknown: "the guard could not tell",
};

export interface OverrideRow {
	host: string;
	tag: string;
	tier: HostTier | "";
	/** An address, a CIDR range (/8+ IPv4, /32+ IPv6) or *.domain: covers machines reached by user@address too. */
	address: string;
	origin: PolicyOrigin;
	cls: CommandClass;
	action: GuardAction;
}

export interface CommandRow {
	/** Words separated by spaces: `systemctl restart nginx`, `docker compose ** restart *`. */
	words: string;
	hosts: string;
	tags: string;
	tiers: HostTier[];
}

export interface ToolRow {
	name: string;
	cls: CommandClass;
}

export interface PathRow {
	path: string;
	readForbidden: boolean;
}

export interface PolicyDraft {
	interactive: PolicyCells;
	/** Unattended runs: only `read` can be tuned (allow or deny). */
	unattendedRead: Record<HostTier, "allow" | "deny">;
	overrides: OverrideRow[];
	allow: CommandRow[];
	deny: CommandRow[];
	tools: ToolRow[];
	grantsMinutes: string;
	grantsIdleMinutes: string;
	memory: Record<"entryBytes" | "hostBytes" | "perRun" | "perHour", string>;
	paths: PathRow[];
}

const list = (s: string) => s.split(/[\s,]+/).map((x) => x.trim()).filter((x) => x !== "");

function overrideRows(overrides: readonly PolicyOverride[]): OverrideRow[] {
	const rows: OverrideRow[] = [];
	for (const o of overrides) {
		for (const origin of ["interactive", "unattended"] as const) {
			for (const [cls, cells] of Object.entries(o[origin] ?? {}) as [CommandClass, Partial<Record<HostTier, GuardAction>>][]) {
				const base = { host: o.match.host ?? "", tag: o.match.tag ?? "", address: o.match.address ?? "", origin, cls };
				const set = TIERS.filter((t) => cells[t] !== undefined);
				const same = set.length === 3 && set.every((t) => cells[t] === cells.prod);
				if (same) rows.push({ ...base, tier: o.match.tier ?? "", action: cells.prod! });
				else for (const t of set) if (o.match.tier === undefined || o.match.tier === t) rows.push({ ...base, tier: t, action: cells[t]! });
			}
		}
	}
	return rows;
}

function commandRow(r: PolicyCommandRule): CommandRow {
	return { words: r.argv.join(" "), hosts: (r.hosts ?? []).join(", "), tags: (r.tags ?? []).join(", "), tiers: [...(r.tiers ?? [])] };
}

export function policyDraft(doc: PolicyDoc): PolicyDraft {
	return {
		interactive: structuredClone(doc.interactive),
		unattendedRead: { prod: doc.unattended.read.prod === "allow" ? "allow" : "deny", staging: doc.unattended.read.staging === "allow" ? "allow" : "deny", lab: doc.unattended.read.lab === "allow" ? "allow" : "deny" },
		overrides: overrideRows(doc.overrides),
		allow: doc.commands.allow.map(commandRow),
		deny: doc.commands.deny.map(commandRow),
		tools: Object.entries(doc.tools).map(([name, cls]) => ({ name, cls })),
		grantsMinutes: String(doc.grants.minutes),
		grantsIdleMinutes: String(doc.grants.idleMinutes),
		memory: { entryBytes: String(doc.memory.entryBytes), hostBytes: String(doc.memory.hostBytes), perRun: String(doc.memory.perRun), perHour: String(doc.memory.perHour) },
		paths: doc.protectedPaths.map((p) => ({ ...p })),
	};
}

const num = (s: string): number => (/^\s*\d+\s*$/.test(s) ? Number(s) : Number.NaN);

function commandRule(r: CommandRow): PolicyCommandRule {
	const hosts = list(r.hosts);
	const tags = list(r.tags);
	return { argv: r.words.trim().split(/\s+/).filter((w) => w !== ""), ...(hosts.length ? { hosts } : {}), ...(tags.length ? { tags } : {}), ...(r.tiers.length ? { tiers: TIERS.filter((t) => r.tiers.includes(t)) } : {}) };
}

/** The document the draft describes (what a save sends). */
export function policyValues(d: PolicyDraft): PolicyDoc {
	const denyAll = { prod: "deny", staging: "deny", lab: "deny" } as const;
	return {
		interactive: structuredClone(d.interactive),
		unattended: { read: { ...d.unattendedRead }, write: { ...denyAll }, destructive: { ...denyAll }, dynamic: { ...denyAll }, unknown: { ...denyAll } },
		overrides: d.overrides.map((r) => {
			const match: PolicyOverride["match"] = {};
			if (r.host.trim()) match.host = r.host.trim();
			if (r.tag.trim()) match.tag = r.tag.trim();
			if (r.tier) match.tier = r.tier;
			if (r.address.trim()) match.address = r.address.trim().toLowerCase();
			const cells = { [r.cls]: { prod: r.action, staging: r.action, lab: r.action } };
			return { match, [r.origin]: cells } as PolicyOverride;
		}),
		commands: { allow: d.allow.map(commandRule), deny: d.deny.map(commandRule) },
		tools: Object.fromEntries(d.tools.filter((t) => t.name.trim() !== "").map((t) => [t.name.trim(), t.cls])),
		grants: { minutes: num(d.grantsMinutes), idleMinutes: num(d.grantsIdleMinutes) },
		memory: { entryBytes: num(d.memory.entryBytes), hostBytes: num(d.memory.hostBytes), perRun: num(d.memory.perRun), perHour: num(d.memory.perHour) },
		protectedPaths: d.paths.filter((p) => p.path.trim() !== "").map((p) => ({ path: p.path.trim(), readForbidden: p.readForbidden })),
	};
}

/** The draft differs from the saved document (compared after the same conversion, so key order does not matter). */
export function policyDirty(doc: PolicyDoc, d: PolicyDraft): boolean {
	return JSON.stringify(policyValues(policyDraft(doc))) !== JSON.stringify(policyValues(d));
}

const TOOL = /^[A-Za-z0-9_.:*?-]+$/;

/** Problems by field key (`grants`, `memory.perRun`, `tools.3`, `allow.0`, `paths.1`, `overrides.2`). */
export function policyProblems(d: PolicyDraft, limits: PolicyLimits, lockedTools: ReadonlySet<string>): Record<string, string> {
	const out: Record<string, string> = {};
	const range = (key: string, value: string, [min, max]: [number, number], what: string) => {
		const n = num(value);
		if (!Number.isInteger(n) || n < min || n > max) out[key] = `${what}: a whole number from ${min} to ${max}`;
	};
	range("grants.minutes", d.grantsMinutes, limits.grantsMinutes, "Standing approval lasts (minutes)");
	range("grants.idleMinutes", d.grantsIdleMinutes, limits.grantsMinutes, "Ends after idle (minutes)");
	for (const k of ["entryBytes", "hostBytes", "perRun", "perHour"] as const) range(`memory.${k}`, d.memory[k], limits.memory[k], k);
	d.overrides.forEach((r, i) => {
		const addressProblem = r.address.trim() ? addressPatternProblem(r.address.trim()) : undefined;
		if (!r.host.trim() && !r.tag.trim() && !r.tier && !r.address.trim()) out[`overrides.${i}`] = "Name a host, a tag, a tier or an address";
		else if (addressProblem) out[`overrides.${i}`] = addressProblem;
		else if (r.origin === "unattended" && (r.cls !== "read" || r.action === "ask")) out[`overrides.${i}`] = "Unattended runs only allow or deny read";
	});
	if (d.overrides.length > limits.maxRules) out.overrides = `At most ${limits.maxRules} overrides`;
	for (const kind of ["allow", "deny"] as const) {
		d[kind].forEach((r, i) => {
			const argv = r.words.trim().split(/\s+/).filter((w) => w !== "");
			if (argv.length === 0) out[`${kind}.${i}`] = "Type the command's words, e.g. systemctl restart nginx";
			else if (/[*?[]/.test(argv[0]!)) out[`${kind}.${i}`] = "The program name must be literal (no * or ?)";
		});
		if (d[kind].length > limits.maxRules) out[kind] = `At most ${limits.maxRules} patterns`;
	}
	const seen = new Set<string>();
	d.tools.forEach((t, i) => {
		const name = t.name.trim();
		if (name === "") return;
		const first = name.search(/[*?]/);
		if (!TOOL.test(name)) out[`tools.${i}`] = "Letters, digits and _ . : - * ? only";
		else if (first >= 0 && first < 3) out[`tools.${i}`] = "A pattern needs at least 3 letters before the first * or ? (e.g. mcp__github__*)";
		else if (lockedTools.has(name)) out[`tools.${i}`] = `${name} is locked (its class is part of Jeffi)`;
		else if (seen.has(name)) out[`tools.${i}`] = `${name} is listed twice`;
		seen.add(name);
	});
	if (d.tools.length > limits.maxTools) out.tools = `At most ${limits.maxTools} tools`;
	d.paths.forEach((p, i) => {
		const path = p.path.trim();
		if (path === "") return;
		if (!path.startsWith("/")) out[`paths.${i}`] = "An absolute path (starts with /)";
		else if (/^\/+$/.test(path)) out[`paths.${i}`] = "Not / itself; name a directory or file";
	});
	if (d.paths.length > limits.maxPaths) out.paths = `At most ${limits.maxPaths} paths`;
	return out;
}

/** "default: ask" when a cell differs from the built-in default, else "". */
export function defaultNote(current: GuardAction, fallback: GuardAction | undefined): string {
	return fallback === undefined || fallback === current ? "" : `default: ${fallback}`;
}

export type PolicyPresetId = "balanced" | "cautious" | "strict" | "custom";

interface PolicyPreset {
	id: Exclude<PolicyPresetId, "custom">;
	title: string;
	text: string;
	interactive: PolicyCells;
	unattendedRead: Record<HostTier, "allow" | "deny">;
}

const tiers = (prod: GuardAction, staging: GuardAction, lab: GuardAction): Record<HostTier, GuardAction> => ({ prod, staging, lab });
const everywhere = (a: GuardAction) => tiers(a, a, a);

/** The postures offered at the top of Settings → Policy. Each fixes the matrix and unattended reads; the other rules stay as they are. */
export const POLICY_PRESETS: readonly PolicyPreset[] = [
	{
		id: "balanced",
		title: "Balanced (default)",
		text: "Reads allowed everywhere; bounded writes allowed on lab hosts and ask on prod/staging; destructive commands always ask one-by-one.",
		interactive: { read: everywhere("allow"), write: tiers("ask", "ask", "allow"), destructive: everywhere("ask"), dynamic: everywhere("ask"), unknown: everywhere("ask") },
		unattendedRead: { prod: "allow", staging: "allow", lab: "allow" },
	},
	{
		id: "cautious",
		title: "Cautious",
		text: "Reads allowed everywhere; every write asks for approval (including lab); destructive commands always ask one-by-one.",
		interactive: { read: everywhere("allow"), write: everywhere("ask"), destructive: everywhere("ask"), dynamic: everywhere("ask"), unknown: everywhere("ask") },
		unattendedRead: { prod: "allow", staging: "allow", lab: "allow" },
	},
	{
		id: "strict",
		title: "Strict",
		text: "Reads on prod ask (and unattended prod reads are off); reads on staging/lab allowed; all writes and destructive commands ask.",
		interactive: { read: tiers("ask", "allow", "allow"), write: everywhere("ask"), destructive: everywhere("ask"), dynamic: everywhere("ask"), unknown: everywhere("ask") },
		unattendedRead: { prod: "deny", staging: "allow", lab: "allow" },
	},
];

/** The preset whose matrix and unattended reads the draft has, or `custom`. */
export function detectPolicyPreset(d: PolicyDraft): PolicyPresetId {
	const same = (p: PolicyPreset) => JSON.stringify([p.interactive, p.unattendedRead]) === JSON.stringify([d.interactive, d.unattendedRead]);
	return POLICY_PRESETS.find(same)?.id ?? "custom";
}

export function applyPolicyPreset(d: PolicyDraft, id: Exclude<PolicyPresetId, "custom">): PolicyDraft {
	const p = POLICY_PRESETS.find((x) => x.id === id)!;
	return { ...d, interactive: structuredClone(p.interactive), unattendedRead: { ...p.unattendedRead } };
}

/** Rules beyond the posture: overrides, command patterns, tool classes and protected paths. */
export function advancedRuleCount(d: PolicyDraft): number {
	return d.overrides.length + d.allow.length + d.deny.length + d.tools.length + d.paths.length;
}
