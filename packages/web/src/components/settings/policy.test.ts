import type { PolicyDoc, PolicyLimits, ServerFrame } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { initialState, reduce } from "../../state/store.ts";
import { advancedRuleCount, applyPolicyPreset, defaultNote, detectPolicyPreset, policyDirty, policyDraft, policyProblems, policyValues } from "./policy-lib.ts";

const all = (a: "allow" | "ask" | "deny") => ({ prod: a, staging: a, lab: a });
const doc = (): PolicyDoc => ({
	interactive: { read: all("allow"), write: { prod: "ask", staging: "ask", lab: "allow" }, destructive: all("ask"), dynamic: all("ask"), unknown: all("ask") },
	unattended: { read: all("allow"), write: all("deny"), destructive: all("deny"), dynamic: all("deny"), unknown: all("deny") },
	overrides: [],
	commands: { allow: [], deny: [] },
	tools: {},
	grants: { minutes: 60, idleMinutes: 15 },
	memory: { entryBytes: 2048, hostBytes: 16384, perRun: 5, perHour: 20 },
	protectedPaths: [],
});
const LIMITS: PolicyLimits = { grantsMinutes: [1, 1440], memory: { entryBytes: [64, 65536], hostBytes: [256, 1048576], perRun: [1, 100], perHour: [1, 1000] }, maxRules: 200, maxTools: 1000, maxPaths: 200 };
const LOCKED = new Set(["bash", "mcp__locked__tool"]);

describe("policy draft", () => {
	it("round-trips a document unchanged and is not dirty", () => {
		const d = policyDraft(doc());
		expect(policyValues(d)).toEqual(doc());
		expect(policyDirty(doc(), d)).toBe(false);
	});

	it("an edited cell makes it dirty and is sent; unattended mutations stay deny whatever the draft holds", () => {
		const d = policyDraft(doc());
		d.interactive.write.prod = "allow";
		expect(policyDirty(doc(), d)).toBe(true);
		const v = policyValues(d);
		expect(v.interactive.write.prod).toBe("allow");
		expect(v.unattended.write).toEqual(all("deny"));
	});

	it("flattens overrides into rules and back (a per-tier cell becomes a rule with that tier)", () => {
		const base = doc();
		base.overrides = [
			{ match: { tag: "database" }, interactive: { write: all("deny") } },
			{ match: { host: "db-7" }, interactive: { write: { prod: "ask" } } },
		];
		const d = policyDraft(base);
		expect(d.overrides).toEqual([
			{ host: "", tag: "database", tier: "", address: "", origin: "interactive", cls: "write", action: "deny" },
			{ host: "db-7", tag: "", tier: "prod", address: "", origin: "interactive", cls: "write", action: "ask" },
		]);
		expect(policyValues(d).overrides).toEqual([
			{ match: { tag: "database" }, interactive: { write: all("deny") } },
			{ match: { host: "db-7", tier: "prod" }, interactive: { write: all("ask") } },
		]);
	});

	it("turns command words, scopes, tools and paths into the document", () => {
		const d = policyDraft(doc());
		d.allow.push({ words: "  systemctl   restart nginx ", hosts: "web-1, web-2", tags: "", tiers: ["lab", "prod"] });
		d.tools.push({ name: " mcp__cmdb__search ", cls: "read" }, { name: "", cls: "write" });
		d.paths.push({ path: " /srv/secret ", readForbidden: true }, { path: "", readForbidden: false });
		const v = policyValues(d);
		expect(v.commands.allow).toEqual([{ argv: ["systemctl", "restart", "nginx"], hosts: ["web-1", "web-2"], tiers: ["prod", "lab"] }]);
		expect(v.tools).toEqual({ mcp__cmdb__search: "read" });
		expect(v.protectedPaths).toEqual([{ path: "/srv/secret", readForbidden: true }]);
	});
});

describe("policy problems", () => {
	it("explains bad numbers, locked or match-all tools, glob program names and relative paths", () => {
		const d = policyDraft(doc());
		d.grantsMinutes = "0";
		d.memory.perRun = "x";
		d.tools.push({ name: "*", cls: "read" }, { name: "mcp__locked__tool", cls: "read" }, { name: "mcp__a__b", cls: "read" }, { name: "mcp__a__b", cls: "write" });
		d.deny.push({ words: "* -rf", hosts: "", tags: "", tiers: [] }, { words: "", hosts: "", tags: "", tiers: [] });
		d.paths.push({ path: "etc/x", readForbidden: false }, { path: "/", readForbidden: false });
		d.overrides.push({ host: "", tag: "", tier: "", address: "", origin: "interactive", cls: "write", action: "allow" }, { host: "h", tag: "", tier: "", address: "", origin: "unattended", cls: "write", action: "allow" });
		const p = policyProblems(d, LIMITS, LOCKED);
		expect(p["grants.minutes"]).toMatch(/1 to 1440/);
		expect(p["memory.perRun"]).toMatch(/whole number/);
		expect(p["tools.0"]).toMatch(/at least 3 letters/);
		expect(p["tools.1"]).toMatch(/locked/);
		expect(p["tools.3"]).toMatch(/twice/);
		expect(p["deny.0"]).toMatch(/literal/);
		expect(p["deny.1"]).toMatch(/words/);
		expect(p["paths.0"]).toMatch(/absolute/);
		expect(p["paths.1"]).toMatch(/Not \//);
		expect(p["overrides.0"]).toMatch(/host, a tag, a tier or an address/);
		expect(p["overrides.1"]).toMatch(/Unattended runs only allow or deny read/);
		expect(policyProblems(policyDraft(doc()), LIMITS, LOCKED)).toEqual({});
	});

	it("address overrides: a range or *.domain is fine and round-trips; match-everything patterns are refused", () => {
		const row = (address: string) => ({ host: "", tag: "", tier: "" as const, address, origin: "interactive" as const, cls: "write" as const, action: "allow" as const });
		for (const ok of ["10.0.20.0/24", "10.0.0.0/8", "2001:db8::/32", "*.lab.example.com", "10.0.0.5", "web-1.example.com"]) {
			const d = policyDraft(doc());
			d.overrides.push(row(ok));
			expect(policyProblems(d, LIMITS, LOCKED), ok).toEqual({});
			const values = policyValues(d);
			expect(values.overrides.at(-1)!.match).toEqual({ address: ok });
			expect(policyDraft(values).overrides.at(-1)!.address).toBe(ok);
		}
		for (const bad of ["*", "0.0.0.0/0", "10.0.0.0/7", "::/0", "2001:db8::/16", "*.com", "*.10.0.0", "10.0.*.*", "web-*.example.com", "-oProxyCommand=x", "a b"]) {
			const d = policyDraft(doc());
			d.overrides.push(row(bad));
			expect(policyProblems(d, LIMITS, LOCKED)[`overrides.${d.overrides.length - 1}`], bad).toBeDefined();
		}
	});

	it("notes the default only when a cell differs", () => {
		expect(defaultNote("ask", "ask")).toBe("");
		expect(defaultNote("allow", "ask")).toBe("default: ask");
	});
});

describe("store", () => {
	it("keeps the newest policy view (an older revision arriving late is dropped)", () => {
		const meta = { locked: { tools: [], paths: [] }, mcpTools: [], limits: LIMITS };
		const view = (revision: number) => ({ section: "policy" as const, revision, values: doc(), defaults: doc(), meta });
		let s = reduce(initialState(), { type: "frame", frame: { type: "settings_view", view: view(2) } as unknown as ServerFrame });
		s = reduce(s, { type: "frame", frame: { type: "settings_view", view: view(1) } as unknown as ServerFrame });
		expect(s.settingsViews.policy?.revision).toBe(2);
	});
});

describe("policy presets", () => {
	it("the default document is Balanced; each preset is detected after it is applied", () => {
		const d = policyDraft(doc());
		expect(detectPolicyPreset(d)).toBe("balanced");
		for (const id of ["cautious", "strict", "balanced"] as const) expect(detectPolicyPreset(applyPolicyPreset(d, id))).toBe(id);
	});

	it("Cautious asks for every write; Strict also asks for prod reads and turns unattended prod reads off", () => {
		const d = policyDraft(doc());
		expect(applyPolicyPreset(d, "cautious").interactive.write).toEqual(all("ask"));
		const strict = applyPolicyPreset(d, "strict");
		expect(strict.interactive.read).toEqual({ prod: "ask", staging: "allow", lab: "allow" });
		expect(strict.unattendedRead.prod).toBe("deny");
	});

	it("applying a preset keeps the other rules; an edited cell is custom", () => {
		const d = { ...policyDraft(doc()), tools: [{ name: "mcp__a__x", cls: "read" as const }] };
		expect(applyPolicyPreset(d, "strict").tools).toEqual(d.tools);
		expect(detectPolicyPreset({ ...d, interactive: { ...d.interactive, write: all("allow") } })).toBe("custom");
	});

	it("advancedRuleCount counts overrides, patterns, tools and paths", () => {
		const d = policyDraft(doc());
		expect(advancedRuleCount(d)).toBe(0);
		const more = { ...d, allow: [{ words: "ls", hosts: "", tags: "", tiers: [] }], tools: [{ name: "mcp__a__x", cls: "read" as const }], paths: [{ path: "/x", readForbidden: false }] };
		expect(advancedRuleCount(more)).toBe(3);
	});
});

describe("no internet allowlist", () => {
	it("a save never carries egress, even when the saved document still has it", () => {
		const saved = { ...doc(), egress: { allow: ["a.example.com"], tools: [], webSearch: true } };
		expect(policyValues(policyDraft(saved))).not.toHaveProperty("egress");
		expect(policyDirty(saved, policyDraft(saved))).toBe(false);
	});
});
