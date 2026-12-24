import type { InstructionsMeta, RolesMeta, RunbookReadAckData, RunbooksMeta, SettingsView } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { formatBytes } from "../../lib/format.ts";
import { MockServer } from "../../mock/server.ts";
import { Controller } from "../../state/controller.ts";
import { initialState, reduce } from "../../state/store.ts";
import { accessLabel, byteLength, COMMON_TOOLS, copyName, emptyRoleForm, emptyRunbookForm, parseTools, roleForm, toggleTool, toRole, validateRoleForm, validateRunbookForm } from "./agents-lib.ts";

describe("Settings → Sub-agents form", () => {
	it("defaults to a read-only role with bash and read, and round-trips a role", () => {
		expect(emptyRoleForm()).toMatchObject({ access: "read-only", tools: "bash, read" });
		const role = { name: "dba", description: "Database checks", model: "claude-haiku-4-5", tools: ["bash", "mcp__pg__*"], maxTurns: 12, access: "inherit" as const, instructions: "Be careful." };
		expect(toRole(roleForm(role))).toEqual(role);
		expect(toRole({ ...emptyRoleForm(), name: " a ", description: " d ", maxTurns: "", model: " " })).toEqual({ name: "a", description: "d", tools: ["bash", "read"], access: "read-only", instructions: "" });
	});

	it("parses and toggles tools (commas, spaces and new lines; no duplicates)", () => {
		expect(parseTools("bash, read\nls  mcp__pg__*,bash")).toEqual(["bash", "read", "ls", "mcp__pg__*"]);
		expect(toggleTool("bash, read", "ls")).toBe("bash, read, ls");
		expect(toggleTool("bash, read", "read")).toBe("bash");
	});

	it("validates like the server: name, description, tools, max steps, taken names", () => {
		const ok = { ...emptyRoleForm(), name: "dba", description: "x" };
		expect(validateRoleForm(ok, [])).toEqual({});
		expect(validateRoleForm({ ...ok, name: "Bad Name" }, []).name).toMatch(/lowercase/);
		expect(validateRoleForm({ ...ok, name: "x".repeat(42) }, []).name).toBeDefined();
		expect(validateRoleForm(ok, ["dba"]).name).toMatch(/already/);
		expect(validateRoleForm({ ...ok, description: " " }, []).description).toBeDefined();
		expect(validateRoleForm({ ...ok, tools: " , " }, []).tools).toBeDefined();
		expect(validateRoleForm({ ...ok, tools: "bash;rm" }, []).tools).toMatch(/names or globs/);
		for (const turns of ["0", "1001", "x", "1.5", "-3"]) expect(validateRoleForm({ ...ok, maxTurns: turns }, []).maxTurns).toBeDefined();
		for (const turns of ["", "1", "1000"]) expect(validateRoleForm({ ...ok, maxTurns: turns }, []).maxTurns).toBeUndefined();
		expect(validateRoleForm({ ...ok, instructions: "x".repeat(32_001) }, []).instructions).toBeDefined();
	});

	it("names a copy of a built-in and labels access", () => {
		expect(copyName("investigator", [])).toBe("investigator-custom");
		expect(copyName("investigator", ["investigator-custom"])).toBe("investigator-custom-2");
		expect(accessLabel("read-only")).toBe("read-only");
		expect(accessLabel("inherit")).toBe("operator");
		expect(COMMON_TOOLS).toContain("mcp__web_access__web_search");
		expect(COMMON_TOOLS).toContain("mcp__web_access__fetch_content");
		expect(COMMON_TOOLS).not.toContain("web_search");
		expect(COMMON_TOOLS).not.toContain("web_fetch");
	});
});

describe("Settings → Runbooks form", () => {
	it("validates name pattern, required description, text and the 256 KiB cap", () => {
		const ok = { ...emptyRunbookForm(), name: "pg-vacuum", description: "d", body: "steps" };
		expect(validateRunbookForm(ok, [])).toEqual({});
		expect(validateRunbookForm({ ...ok, name: "Bad" }, []).name).toMatch(/lowercase/);
		expect(validateRunbookForm({ ...ok, name: "a".repeat(65) }, []).name).toBeDefined();
		expect(validateRunbookForm(ok, ["pg-vacuum"]).name).toMatch(/already/);
		expect(validateRunbookForm({ ...ok, description: "" }, []).description).toBeDefined();
		expect(validateRunbookForm({ ...ok, body: " \n" }, []).body).toBeDefined();
		expect(validateRunbookForm({ ...ok, body: "x".repeat(256 * 1024) }, []).body).toBeUndefined();
		expect(validateRunbookForm({ ...ok, body: "x".repeat(256 * 1024 + 1) }, []).body).toMatch(/limit/);
		// Bytes, not characters.
		expect(byteLength("é")).toBe(2);
		expect(validateRunbookForm({ ...ok, body: "é".repeat(128 * 1024 + 1) }, []).body).toMatch(/limit/);
		expect(formatBytes(512)).toBe("512 B");
		expect(formatBytes(2048)).toBe("2.0 KiB");
	});
});

describe("store", () => {
	it("keeps the newest section views, and the screens' open flags", () => {
		const view = (section: "roles" | "runbooks", revision: number): SettingsView => ({ section, revision, values: section === "roles" ? { roles: [] } : { runbooks: [] }, meta: { builtin: [], custom: [] } });
		let s = reduce(initialState(), { type: "frame", frame: { type: "settings_view", view: view("roles", 2) } });
		s = reduce(s, { type: "frame", frame: { type: "settings_view", view: view("roles", 1) } });
		expect(s.settingsViews.roles?.revision).toBe(2);
		s = reduce(s, { type: "settings_open", section: "agents" });
		expect(s.settings).toEqual({ section: "agents" });
		s = reduce(s, { type: "settings_open", section: "runbooks" });
		expect(s.settings).toEqual({ section: "runbooks" });
	});
});

async function until(check: () => boolean, ms = 3000): Promise<void> {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 10));
	}
}

describe("against the in-browser mock", () => {
	it("add, edit, duplicate-from-built-in and delete a role; the System prompt switches follow", async () => {
		const server = new MockServer({});
		const ctl = new Controller({ createSocket: () => server.connect() });
		ctl.start();
		ctl.settingsOpen("agents"); // the section is loaded when its screen opens
		await until(() => ctl.state.settingsViews.roles !== undefined);
		const meta = (): RolesMeta | undefined => ctl.state.settingsViews.roles?.meta as RolesMeta | undefined;
		const rev = (): number => ctl.state.settingsViews.roles?.revision ?? 0;
		// The screen saves the whole list against the revision it loaded.
		const save = (list: unknown[], revision = rev()): ReturnType<Controller["saveSettings"]> => ctl.saveSettings("roles", revision, { values: { roles: list } });
		expect(meta()?.builtin.map((r) => r.name)).toContain("investigator");
		const role = { name: "dba", description: "PostgreSQL checks", tools: ["bash", "read"], access: "read-only" as const, instructions: "Careful." };
		expect(await save([{ ...role, name: "Bad" }])).toMatchObject({ ok: false });
		expect(await save([role])).toMatchObject({ ok: true });
		expect(meta()?.custom.map((r) => r.name)).toEqual(["dba"]);
		await until(() => (ctl.state.settingsViews.instructions?.meta as InstructionsMeta | undefined)?.roles.some((r) => r.name === "dba" && r.source === "custom") === true);
		expect(await save([role, { ...role, description: "Again" }])).toMatchObject({ ok: false }); // two roles with one name are refused
		expect(await save([role], rev() - 1)).toMatchObject({ ok: false, error: expect.stringMatching(/stale/) });
		expect(await save([{ ...role, name: "investigator", description: "Mine" }])).toMatchObject({ ok: true });
		expect(meta()?.custom.find((r) => r.name === "investigator")).toMatchObject({ overrides: true });
		expect(await save([{ ...role, name: "dba", description: "More" }])).toMatchObject({ ok: true }); // edit, and the override is gone
		expect(meta()?.custom.find((r) => r.name === "investigator")?.overrides).toBeUndefined();
		expect(await save([])).toMatchObject({ ok: true }); // delete everything
		await until(() => (ctl.state.settingsViews.instructions?.meta as InstructionsMeta | undefined)?.roles.every((r) => r.name !== "dba") === true);
		expect(meta()?.custom).toEqual([]);
		ctl.stop();
	}, 20_000);

	it("add, read, override a built-in, and delete a runbook", async () => {
		const server = new MockServer({});
		const ctl = new Controller({ createSocket: () => server.connect() });
		ctl.start();
		await until(() => ctl.state.conn.phase === "connected");
		ctl.settingsOpen("runbooks");
		await until(() => ctl.state.settingsViews.runbooks !== undefined);
		const meta = (): RunbooksMeta | undefined => ctl.state.settingsViews.runbooks?.meta as RunbooksMeta | undefined;
		const rev = (): number => ctl.state.settingsViews.runbooks?.revision ?? 0;
		const save = (list: unknown[], revision = rev()): ReturnType<Controller["saveSettings"]> => ctl.saveSettings("runbooks", revision, { values: { runbooks: list } });
		expect(meta()?.builtin.map((r) => r.name)).toContain("disk-full-triage");
		const rb = { name: "pg-vacuum", description: "Vacuum", body: "1. VACUUM" };
		expect(await save([rb])).toMatchObject({ ok: true });
		const read = (await ctl.runbookRead("pg-vacuum", "custom")) as { ok: true; data: unknown };
		expect((read.data as RunbookReadAckData).text).toBe("1. VACUUM");
		expect(await save([rb, { ...rb, description: "x", body: "y" }])).toMatchObject({ ok: false }); // duplicate
		expect(await save([rb, { name: "disk-full-triage", description: "Ours", body: "Local" }])).toMatchObject({ ok: true });
		expect(meta()?.builtin.find((r) => r.name === "disk-full-triage")).toMatchObject({ replaced: true });
		expect(await save([rb])).toMatchObject({ ok: true }); // delete the override and the custom one
		expect(meta()?.builtin.find((r) => r.name === "disk-full-triage")?.replaced).toBeUndefined();
		expect(await save([])).toMatchObject({ ok: true });
		expect(meta()?.custom).toEqual([]);
		ctl.stop();
	}, 20_000);
});
