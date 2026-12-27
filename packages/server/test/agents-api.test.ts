/**
 * Settings → Sub-agents and Settings → Runbooks through the generic settings RPC (settings_get / settings_save):
 * CRUD and validation, live effect on the system prompt and on delegation, override of a built-in runbook, boot notice
 * for old config folders, and what the agent cannot do.
 */
import { join } from "node:path";
import type { Json, PromptView, RolesMeta, RolesValues, RunbookReadAckData, RunbooksMeta, RunbooksValues, ServerFrame, SettingsView } from "@jeffi/shared/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../src/app.ts";
import { ask, bootBrain, children, connect, toolResults } from "./brain-helpers.ts";
import { loadGuard } from "../src/config/guard.ts";
import { removeDir, type TestClient, tempDir, testConfig } from "./helpers.ts";
import { auditFilesText } from "./secret-leaks.ts";

let app: App | undefined;
let dir: string | undefined;
const clients: TestClient[] = [];

afterEach(async () => {
	for (const c of clients.splice(0)) c.close();
	await app?.close();
	app = undefined;
	if (dir !== undefined) await removeDir(dir);
	dir = undefined;
});

async function boot() {
	dir = await tempDir("jeffi-agents-api-");
	app = await bootBrain({ dataDir: dir });
	const { client } = await connect(app);
	clients.push(client);
	return { app, client, dir };
}

/** `request` with the ack as one loose shape (ok/error/data), so tests can read `data` without narrowing. */
const rq = (c: TestClient, frame: Parameters<TestClient["request"]>[0]) => c.request(frame) as Promise<{ ok: boolean; error?: string; data?: unknown }>;

const ROLE = { name: "dba", description: "Read-only PostgreSQL checks.", model: "claude-haiku-4-5", tools: ["bash", "read", "mcp__postgres__*"], maxTurns: 20, access: "read-only" as const, instructions: "You are a database specialist." };

/** The `roles` section: values (the custom list) + meta (built-ins, customs, limits). */
async function roles(c: TestClient): Promise<SettingsView<RolesValues> & { meta: RolesMeta }> {
	const r = await rq(c, { type: "settings_get", section: "roles" });
	expect(r.ok).toBe(true);
	return r.data as unknown as SettingsView<RolesValues> & { meta: RolesMeta };
}

/** Save the `roles` section against its current revision. */
async function saveRoles(c: TestClient, list: unknown[], revision?: number): Promise<{ ok: boolean; error?: string; data?: SettingsView<RolesValues> & { meta: RolesMeta } }> {
	const rev = revision ?? (await roles(c)).revision;
	const r = await rq(c, { type: "settings_save", section: "roles", revision: rev, values: { roles: list } as unknown as Json });
	return { ok: r.ok, error: r.error, data: r.data as SettingsView<RolesValues> & { meta: RolesMeta } | undefined };
}

/** The `runbooks` section: values (the custom list) + meta (built-ins, customs, limits). */
async function runbooks(c: TestClient): Promise<SettingsView<RunbooksValues> & { meta: RunbooksMeta }> {
	const r = await rq(c, { type: "settings_get", section: "runbooks" });
	expect(r.ok).toBe(true);
	return r.data as unknown as SettingsView<RunbooksValues> & { meta: RunbooksMeta };
}

async function saveRunbooks(c: TestClient, list: unknown[], revision?: number): Promise<{ ok: boolean; error?: string; data?: SettingsView<RunbooksValues> & { meta: RunbooksMeta } }> {
	const rev = revision ?? (await runbooks(c)).revision;
	const r = await rq(c, { type: "settings_save", section: "runbooks", revision: rev, values: { runbooks: list } as unknown as Json });
	return { ok: r.ok, error: r.error, data: r.data as SettingsView<RunbooksValues> & { meta: RunbooksMeta } | undefined };
}

async function promptOf(client: TestClient, variant = "main"): Promise<PromptView> {
	const r = await rq(client, { type: "prompt_get", variant });
	expect(r.ok).toBe(true);
	return r.data as unknown as PromptView;
}

describe("Settings → Sub-agents (settings RPC)", () => {
	it("lists built-ins read-only, adds / edits / deletes custom roles, broadcasts, and validates", async () => {
		const { client } = await boot();
		const first = await roles(client);
		expect(first.meta.builtin.map((r) => r.name)).toEqual(["investigator", "researcher", "operator", "browser"]);
		expect(first.meta.builtin.find((r) => r.name === "browser")).toMatchObject({ available: false, access: "inherit" });
		expect(first.meta.builtin.find((r) => r.name === "investigator")).toMatchObject({ available: true, access: "read-only", tools: expect.arrayContaining(["bash"]) });
		expect(first.values.roles).toEqual([]);

		const from = client.frames.length;
		const saved = await saveRoles(client, [ROLE]);
		expect(saved.ok, saved.error).toBe(true);
		expect(saved.data!.meta.custom).toEqual([expect.objectContaining({ ...ROLE, source: "custom" })]);
		expect(saved.data!.revision).toBe(first.revision + 1);
		// Every client hears it, and the System prompt screen's switches follow the role list.
		const pushed = await client.next<Extract<ServerFrame, { type: "settings_view" }>>((f) => f.type === "settings_view" && f.view.section === "roles" && f.view.revision === first.revision + 1, 5_000, from);
		expect(((pushed.view.meta as unknown as RolesMeta)).custom.map((r) => r.name)).toEqual(["dba"]);
		const instr = await client.next<Extract<ServerFrame, { type: "settings_view" }>>((f) => f.type === "settings_view" && f.view.section === "instructions" && JSON.stringify(f.view.meta).includes("dba"), 5_000, from);
		expect((instr.view.meta as { roles: { name: string; source: string; enabled: boolean }[] }).roles.find((r) => r.name === "dba")).toMatchObject({ source: "custom", enabled: true });
		const get = await rq(client, { type: "settings_get", section: "instructions" });
		expect((await rq(client, { type: "settings_save", section: "instructions", revision: (get.data as SettingsView).revision, values: { text: "be brief", roles: { dba: false } } } as never)).ok).toBe(true);

		// Stale screen and duplicate names: refused with a message, nothing changes.
		expect(await saveRoles(client, [...[ROLE], { ...ROLE, name: "dba3" }], first.revision)).toMatchObject({ ok: false, error: expect.stringMatching(/stale/) });
		for (const [list, message] of [
			[[{ ...ROLE, name: "Bad Name" }], /lowercase letters, digits and dashes/],
			[[{ ...ROLE, description: "" }], /description is required/],
			[[{ ...ROLE, name: "x", tools: [] }], /non-empty list/],
			[[{ ...ROLE, name: "x", access: "root" }], /access must be/],
			[[{ ...ROLE, name: "x", maxTurns: 5000 }], /maxTurns/],
			[[ROLE, { ...ROLE, name: "dba" }], /two roles are named dba/],
		] as [unknown[], RegExp][]) {
			expect(await saveRoles(client, list), JSON.stringify(list)).toMatchObject({ ok: false, error: expect.stringMatching(message) });
		}
		expect((await roles(client)).values.roles).toHaveLength(1);

		// Edit and rename; a custom role with a built-in's name replaces it.
		const renamed = await saveRoles(client, [{ ...ROLE, name: "dba-pg", maxTurns: 7 }]);
		expect(renamed.data!.meta.custom.map((r) => r.name)).toEqual(["dba-pg"]);
		const over = await saveRoles(client, [{ name: "investigator", description: "Mine", tools: ["bash"], access: "read-only", instructions: "Mine." }, { ...ROLE, name: "dba-pg", maxTurns: 7 }]);
		expect(over.data!.meta.custom.find((r) => r.name === "investigator")).toMatchObject({ overrides: true });
		expect(over.data!.meta.builtin.find((r) => r.name === "investigator")).toMatchObject({ replaced: true });

		// Delete: built-ins cannot be deleted (they are not in the list at all); a custom one leaves the list.
		const deleted = await saveRoles(client, [{ name: "investigator", description: "Mine", tools: ["bash"], access: "read-only", instructions: "Mine." }]);
		expect(deleted.ok, deleted.error).toBe(true);
		const final = await roles(client);
		expect(final.values.roles).toHaveLength(1);
		expect(final.meta.builtin.find((r) => r.name === "investigator")?.replaced).toBe(true);
		const bare = await saveRoles(client, []);
		expect(bare.ok, bare.error).toBe(true);
		expect((await roles(client)).meta.builtin.find((r) => r.name === "investigator")?.replaced).toBeUndefined();
	});

	it("is live: the roles section of the main prompt, the prompt tabs and the delegation follow each save", async () => {
		const { client, app } = await boot();
		expect((await promptOf(client)).sections.find((s) => s.key === "subagent_roles")?.text).not.toContain("nightowl");
		expect((await saveRoles(client, [{ name: "nightowl", description: "Looks at hosts at night", tools: ["bash", "read", "ls"], access: "read-only", instructions: "You are the nightowl." }])).ok).toBe(true);
		const main = await promptOf(client);
		expect(main.sections.find((s) => s.key === "subagent_roles")?.text).toContain("- nightowl: Looks at hosts at night");
		expect(main.variants.find((v) => v.id === "role:nightowl")).toMatchObject({ kind: "subagent", source: "custom", access: "read-only" });
		const tab = await promptOf(client, "role:nightowl");
		expect(tab.sections.find((s) => s.key === "instructions")?.text).toContain("You are the nightowl.");
		expect(tab.tools).toEqual(["bash", "read", "ls"]);
		expect(tab.sections.find((s) => s.key === "subagent_roles")).toBeUndefined();

		expect(await ask(app, "delegaterole nightowl lab")).toContain("The nightowl subagent looked at lab");
		expect((await children(app))[0]).toMatchObject({ role: "nightowl" });

		expect((await saveRoles(client, [])).ok).toBe(true);
		expect((await promptOf(client)).sections.find((s) => s.key === "subagent_roles")?.text).not.toContain("nightowl");
		expect((await promptOf(client)).variants.some((v) => v.id === "role:nightowl")).toBe(false);
		expect(await rq(client, { type: "prompt_get", variant: "role:nightowl" })).toMatchObject({ ok: false });
		expect(await ask(app, "delegaterole nightowl lab")).toMatch(/The nightowl role was refused/);
	}, 40_000);
});

describe("Settings → Runbooks (settings RPC)", () => {
	it("lists built-ins, adds / edits / deletes custom ones, reads them, and the prompt index follows", async () => {
		const { client } = await boot();
		const first = await runbooks(client);
		expect(first.meta.builtin.map((r) => r.name)).toEqual(["disk-full-triage", "jeffi-setup", "service-down-triage", "tls-cert-expiry", "write-applets"]);
		expect(first.meta.limits.maxBodyBytes).toBe(256 * 1024);
		const builtin = (await rq(client, { type: "runbook_read", name: "disk-full-triage", source: "builtin" })).data as unknown as RunbookReadAckData;
		expect(builtin.text).toContain("name: disk-full-triage");

		const section = async () => (await promptOf(client)).sections.find((s) => s.key === "runbooks")?.text ?? "";
		const from = client.frames.length;
		const saved = await saveRunbooks(client, [{ name: "pg-vacuum", description: "Vacuum bloated tables.", body: "1. Check bloat.\n2. VACUUM." }]);
		expect(saved.ok, saved.error).toBe(true);
		await client.next((f) => f.type === "settings_view" && f.view.section === "runbooks", 5_000, from);
		expect(await section()).toContain("- pg-vacuum: Vacuum bloated tables.");
		const read = (await rq(client, { type: "runbook_read", name: "pg-vacuum", source: "custom" })).data as unknown as RunbookReadAckData;
		expect(read).toMatchObject({ text: "1. Check bloat.\n2. VACUUM.", description: "Vacuum bloated tables." });

		// Override a built-in by name: the prompt shows the owner's description; deleting restores the built-in.
		const over = await saveRunbooks(client, [
			{ name: "pg-vacuum", description: "Vacuum bloated tables.", body: "1. Check bloat.\n2. VACUUM." },
			{ name: "disk-full-triage", description: "Our own disk runbook.", body: "Local." },
		]);
		expect(over.data!.meta.custom.find((r) => r.name === "disk-full-triage")).toMatchObject({ overrides: true });
		expect(over.data!.meta.builtin.find((r) => r.name === "disk-full-triage")).toMatchObject({ replaced: true });
		expect(await section()).toContain("- disk-full-triage: Our own disk runbook.");
		expect((await rq(client, { type: "runbook_read", name: "disk-full-triage", source: "builtin" })).data).toMatchObject({ text: expect.stringContaining("name: disk-full-triage") });
		const restored = await saveRunbooks(client, [{ name: "pg-vacuum", description: "Vacuum bloated tables.", body: "1. Check bloat.\n2. VACUUM." }]);
		expect(restored.ok, restored.error).toBe(true);
		expect(await section()).not.toContain("Our own disk runbook.");
		expect(await section()).toContain("- disk-full-triage:");

		// Validation (same rules as SKILL.md, plus the cap), stale revision, duplicate names.
		const base = [{ name: "pg-vacuum", description: "Vacuum bloated tables.", body: "1. Check bloat.\n2. VACUUM." }];
		for (const [list, message] of [
			[[{ name: "Bad Name", description: "d", body: "b" }], /lowercase letters, digits and dashes/],
			[[{ name: "ok", description: " ", body: "b" }], /description is required/],
			[[{ name: "ok", description: "d", body: "" }], /empty/],
			[[{ name: "ok", description: "d", body: "x".repeat(256 * 1024 + 1) }], /256 KiB/],
			[[...base, { name: "pg-vacuum", description: "d", body: "b" }], /two runbooks are named pg-vacuum/],
		] as [unknown[], RegExp][]) {
			expect(await saveRunbooks(client, list), JSON.stringify(list)).toMatchObject({ ok: false, error: expect.stringMatching(message) });
		}
		expect(await saveRunbooks(client, base, 1)).toMatchObject({ ok: false, error: expect.stringMatching(/stale/) });
		expect(await rq(client, { type: "runbook_read", name: "ghost", source: "custom" })).toMatchObject({ ok: false });
		expect((await saveRunbooks(client, [])).ok).toBe(true);
		expect(await section()).not.toContain("pg-vacuum");
	});

	it("skill_read serves a custom runbook and an override on the very next turn", async () => {
		const { client, app } = await boot();
		await saveRunbooks(client, [{ name: "disk-full-triage", description: "Ours.", body: "LOCAL-VERSION-MARKER" }]);
		await ask(app, "runbook disk-full-triage");
		expect((await toolResults(app, app.runtime.rootId as number)).map((r) => r.text).join("\n")).toContain("LOCAL-VERSION-MARKER");
	});
});

describe("what the agent cannot do, and old config folders", () => {
	it("no tool changes roles, only runbook_save writes a runbook (runbook-save.test.ts), and the guard never lets the database they live in be written without the owner (ask in a chat, deny unattended)", async () => {
		const { app, dir } = await boot();
		const names = app.runtime.registry.snapshot().tools().map((t) => t.tool.name);
		expect(names.filter((n) => /role|runbook|skill|settings/.test(n))).toEqual(["skill_read", "runbook_save"]);
		const guard = await loadGuard(testConfig(dir));
		const lab = { name: "lab", tier: "lab" as const, tags: [], cwd: dir };
		for (const [tool, args] of [
			["write", { path: join(dir, "jeffi.sqlite"), content: "x" }],
			["edit", { path: join(dir, "jeffi.sqlite"), edits: [{ oldText: "a", newText: "b" }] }],
			["bash", { command: `echo x >> ${dir}/jeffi.sqlite` }],
			["bash", { command: `sqlite3 ${dir}/jeffi.sqlite "update settings set value='{}' where section='roles'"` }],
			["bash", { command: `cat ${dir}/jeffi.sqlite-wal` }],
		] as const) {
			for (const origin of ["interactive", "unattended"] as const) {
				const verdict = guard.evaluate({ tool, arguments: args as never, host: lab, origin, conversationId: "1", callId: "c" });
				expect(verdict.action, `${tool} ${JSON.stringify(args)} (${origin})`).toBe(origin === "unattended" ? "deny" : "ask");
			}
		}
	});

	it("saves reach the audit log by name, never with the text", async () => {
		const { client, app } = await boot();
		await saveRoles(client, [{ ...ROLE, instructions: "SECRET-ROLE-TEXT" }]);
		await saveRunbooks(client, [{ name: "rb", description: "d", body: "SECRET-RUNBOOK-TEXT" }]);
		const trail = await auditFilesText(app.runtime.config.dataDir, "owner saved Runbooks settings (rb)");
		expect(trail).toContain("owner saved Sub-agents settings (dba)");
		expect(trail).toContain("owner saved Runbooks settings (rb)");
		expect(trail).not.toContain("SECRET-");
	});
});