import { existsSync, rmSync } from "node:fs";
import type { LiveToolCall, ServerFrame, ToolResultItem } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId, LiveDoc, UsageDoc } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vitest";
import { checkRole, ROLE_LIMITS, ROLES_SECTION, RoleLibrary, selectTools } from "../src/agents/roles.ts";
import { removeRole, saveRole } from "./library-helpers.ts";
import { SettingsStore } from "../src/store/settings.ts";
import { resolveRoleModel, SubagentSlotsDoc } from "../src/agents/subagent.ts";
import { NO_SEARCH_NOTE, rolesIndex } from "../src/agents/brain.ts";
import type { App } from "../src/app.ts";
import { GENERAL_SECTION } from "../src/config/general.ts";
import { SEARCH_SECTION } from "../src/mcp/web-access.ts";
import { ask, bootBrain, children, connect, itemsOf, toolResults, waitFor } from "./brain-helpers.ts";
import { removeDir, type TestClient, tempDir } from "./helpers.ts";

let app: App | undefined;
let dir: string | undefined;
const clients: TestClient[] = [];
const touched: string[] = [];

afterEach(async () => {
	for (const client of clients.splice(0)) client.close();
	await app?.close();
	app = undefined;
	if (dir !== undefined) await removeDir(dir);
	dir = undefined;
	for (const path of touched.splice(0)) rmSync(path, { force: true });
});

const tag = () => `sub${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;

describe("subagent roles", () => {
	it("keeps built-ins, stores custom roles live, replaces a built-in by name and validates every field", async () => {
		const data = await tempDir("jeffi-roles-");
		const store = SettingsStore.open(data);
		try {
			const roles = new RoleLibrary(store);
			expect(roles.names()).toEqual(["investigator", "researcher", "operator"]);
			const seen: number[] = [];
			roles.onChange(() => seen.push(store.revision(ROLES_SECTION)));
			saveRole(store, { name: "dba", description: "Database checks", model: "claude-haiku-4-5", tools: ["bash", "read", "mcp__pg__*"], maxTurns: 12, access: "read-only", instructions: "You check databases." });
			expect(seen).toEqual([1]);
			expect(roles.names()).toEqual(["investigator", "researcher", "operator", "dba"]);
			expect(roles.get("dba")).toMatchObject({ model: "claude-haiku-4-5", maxTurns: 12, access: "read-only", instructions: "You check databases.", source: "custom" });
			expect(roles.get("investigator")?.source).toBe("builtin");
			// Same name as a built-in: replaces it (and deleting the custom one brings the built-in back).
			saveRole(store, { name: "investigator", description: "Mine", tools: ["bash"], access: "read-only", instructions: "x" });
			expect(roles.get("investigator")).toMatchObject({ description: "Mine", source: "custom" });
			removeRole(store, "investigator");
			expect(roles.get("investigator")?.source).toBe("builtin");
			expect(() => removeRole(store, "investigator")).toThrow(/no custom role/);
			expect(selectTools(roles.get("dba")!, ["bash", "write", "read", "subagent", "mcp__pg__query", "mcp__gh__x"])).toEqual(["bash", "read", "mcp__pg__query"]);
			expect(selectTools(roles.get("investigator")!, ["bash", "read", "write", "edit", "ls", "hosts", "subagent"])).toEqual(["bash", "read", "ls", "hosts"]);
			expect(selectTools(roles.get("researcher")!, ["bash", "read", "mcp__web_access__fetch_content", "mcp__web_access__web_search"])).toEqual(["mcp__web_access__fetch_content", "mcp__web_access__web_search"]);

			// A custom tool pattern with many stars finishes at once (it used to build a backtracking RegExp).
			const hostile = { ...roles.get("dba")!, tools: ["*a*a*a*a*a*a*a*a*a*a*a*a*ab"] };
			const started = performance.now();
			expect(selectTools(hostile, ["mcp__" + "a".repeat(40)])).toEqual([]);
			expect(performance.now() - started).toBeLessThan(50);

			// Rename and duplicate names.
			saveRole(store, { name: "dba2", description: "Database checks", tools: ["bash"], access: "read-only", instructions: "" }, { original: "dba" });
			expect(roles.names()).toContain("dba2");
			expect(roles.names()).not.toContain("dba");
			saveRole(store, { name: "other", description: "d", tools: ["bash"], access: "inherit", instructions: "" });
			expect(() => saveRole(store, { name: "other", description: "d", tools: ["bash"], access: "read-only", instructions: "" })).toThrow(/exists already/);
			expect(() => saveRole(store, { name: "dba2", description: "d", tools: ["bash"], access: "read-only", instructions: "" }, { original: "other" })).toThrow(/exists already/);
			expect(() => saveRole(store, { name: "x", description: "d", tools: ["bash"], access: "read-only", instructions: "" }, { original: "nope" })).toThrow(/no custom role/);
			// Stale screen.
			expect(() => saveRole(store, { name: "other", description: "later", tools: ["bash"], access: "read-only", instructions: "" }, { original: "other", expectRevision: 1 })).toThrow(/stale/);

			const ok = { name: "fine", description: "d", tools: ["bash"], access: "read-only", instructions: "" };
			for (const [bad, message] of [
				[{ ...ok, name: "Bad Name" }, /lowercase letters, digits and dashes/],
				[{ ...ok, name: "" }, /lowercase/],
				[{ ...ok, description: "  " }, /description is required/],
				[{ ...ok, tools: [] }, /non-empty list/],
				[{ ...ok, tools: ["bash", ""] }, /non-empty list/],
				[{ ...ok, tools: ["bash;rm"] }, /not a tool name or glob/],
				[{ ...ok, access: "root" }, /access must be/],
				[{ ...ok, maxTurns: 0 }, /maxTurns/],
				[{ ...ok, maxTurns: 1.5 }, /maxTurns/],
				[{ ...ok, maxTurns: 1001 }, /maxTurns/],
				[{ ...ok, model: 5 }, /model must be/],
				[{ ...ok, instructions: "x".repeat(32_001) }, /instructions are longer/],
				[{ ...ok, extra: 1 }, /unknown field/],
			] as [unknown, RegExp][]) {
				expect(() => saveRole(store, bad)).toThrow(message);
			}
			expect(() => checkRole("nope")).toThrow(/object/);
			// The cap on custom roles.
			for (let i = 0; i < ROLE_LIMITS.maxRoles; i++) {
				try {
					saveRole(store, { ...ok, name: `bulk-${i}` });
				} catch {
					break;
				}
			}
			expect(roles.custom().length).toBe(ROLE_LIMITS.maxRoles);
			expect(() => saveRole(store, { ...ok, name: "one-more" })).toThrow(/at most 50/);
		} finally {
			store.close();
			await removeDir(data);
		}
	});

	it("the roles survive a restart (stored in jeffi.sqlite) and the prompt index lists them", async () => {
		const data = await tempDir("jeffi-roles-");
		try {
			const first = SettingsStore.open(data);
			saveRole(first, { name: "dba", description: "Database checks", tools: ["bash"], access: "read-only", instructions: "" });
			first.close();
			const second = SettingsStore.open(data);
			const roles = new RoleLibrary(second);
			expect(roles.get("dba")).toBeDefined();
			expect(rolesIndex(roles)).toContain("- dba: Database checks");
			expect(rolesIndex(roles)).toContain("- investigator:");
			second.close();
		} finally {
			await removeDir(data);
		}
	});
});

describe("subagents", () => {
	it("happy path: an investigator child answers, the parent reports it, the UI gets the child link and the usage rolls up", async () => {
		dir = await tempDir();
		app = await bootBrain({ dataDir: dir });
		const { client, root } = await connect(app);
		clients.push(client);
		await client.request({ type: "subscribe", conversationId: root });
		const answer = await ask(app, "delegate lab");
		expect(answer).toContain("The investigator subagent looked at lab: Investigated lab");

		const kids = await children(app);
		expect(kids).toHaveLength(1);
		expect(kids[0]).toMatchObject({ role: "investigator", origin: "unattended", title: "investigator: Investigate lab" });
		const child = kids[0]!.id;
		// The child ran the read-only investigation itself.
		const childResults = await toolResults(app, child);
		expect(childResults.map((r) => r.toolName).sort()).toEqual(["bash", "bash", "read"]);
		// Read-only commands pass the guard in a read-only child (the log file is missing on the local stand-in host).
		expect(childResults.every((r) => !/Blocked|refused/i.test(r.text))).toBe(true);
		expect(childResults.find((r) => r.toolName === "bash" && r.text.includes("load average"))).toBeDefined();
		// The child's tool set is the role's, without subagent.
		const agent = await (await app.runtime.conversation(child))!.agent(BACKGROUND_CONTEXT);
		expect(agent.tools.map((t) => t.name)).toEqual(["bash", "read", "ls", "hosts", "memory_search", "skill_read", "ha_entities", "ha_history", "ha_trace"]);
		expect(agent.instructions).toContain("You are the investigator");

		const result = await waitFor(() => itemsOf(client, root).find((i): i is ToolResultItem => i.type === "tool_result" && i.name === "subagent"), 5_000, "subagent item");
		expect(result.childConversationId).toBe(String(child));
		expect(result.info?.subagent).toMatchObject({ role: "investigator", status: "done" });
		expect(result.output).toContain(`Report from the investigator subagent (conversation ${child})`);
		const summaries = await app.runtime.listConversations();
		expect(summaries.find((s) => s.id === String(child))).toMatchObject({ kind: "subagent", parentId: root });

		const usage = await app.runtime.harness.snapshot(UsageDoc, app.runtime.rootId, BACKGROUND_CONTEXT);
		expect(usage?.tools.subagent?.output).toBeGreaterThan(0);
		const slots = await app.runtime.harness.snapshot(SubagentSlotsDoc, BACKGROUND_CONTEXT);
		expect(Object.keys(slots?.active ?? {})).toEqual([]);
	});

	it("runs several children from one turn in parallel", async () => {
		dir = await tempDir();
		app = await bootBrain({ dataDir: dir, hosts: [{ name: "rig-lab", host: "x.invalid", tier: "lab", tags: [] }, { name: "rig-prod", host: "y.invalid", tier: "prod", tags: [] }] });
		const answer = await ask(app, "fanout");
		expect(answer).toBe("Both investigators reported (2 of 2 ok).");
		const kids = await children(app);
		expect(kids.map((k) => k.title).sort()).toEqual(["investigator: Investigate rig-lab", "investigator: Investigate rig-prod"]);
	});

	it("caps concurrent children: over the cap a call queues, then runs", async () => {
		dir = await tempDir();
		app = await bootBrain({ dataDir: dir, hosts: [{ name: "rig-lab", host: "x.invalid", tier: "lab", tags: [] }, { name: "rig-prod", host: "y.invalid", tier: "prod", tags: [] }] });
		app.runtime.settings.save(GENERAL_SECTION, { ...app.runtime.settings.value(GENERAL_SECTION), subagentsMaxConcurrent: 1 });
		const { client, root } = await connect(app);
		clients.push(client);
		await client.request({ type: "subscribe", conversationId: root });
		const answer = await ask(app, "fanout", app.runtime.rootId as number, 30_000);
		expect(answer).toBe("Both investigators reported (2 of 2 ok).");
		const liveTools = client.frames.flatMap((f) => (f.type === "live" || f.type === "snapshot" ? f.live.tools : [])) as LiveToolCall[];
		expect(liveTools.some((t) => t.info?.subagent?.status === "queued")).toBe(true);
		expect(liveTools.some((t) => t.info?.subagent?.status === "running" && t.childConversationId !== undefined)).toBe(true);
		expect(await children(app)).toHaveLength(2);
	}, 40_000);

	it("a cap saved in Settings → General applies to the next spawn without a restart", async () => {
		dir = await tempDir();
		// Booted with the default cap (3): two children run side by side, nothing queues.
		app = await bootBrain({ dataDir: dir, hosts: [{ name: "rig-lab", host: "x.invalid", tier: "lab", tags: [] }, { name: "rig-prod", host: "y.invalid", tier: "prod", tags: [] }] });
		const { client, root } = await connect(app);
		clients.push(client);
		await client.request({ type: "subscribe", conversationId: root });
		const queued = () => (client.frames.flatMap((f) => (f.type === "live" || f.type === "snapshot" ? f.live.tools : [])) as LiveToolCall[]).some((t) => t.info?.subagent?.status === "queued");
		await ask(app, "fanout", app.runtime.rootId as number, 30_000);
		expect(queued()).toBe(false);
		// Lower it to 1 while the app runs: the next fan-out queues.
		const store = SettingsStore.open(dir);
		store.update(GENERAL_SECTION, (g) => ({ ...g, subagentsMaxConcurrent: 1 }));
		store.close();
		await ask(app, "fanout", app.runtime.rootId as number, 30_000);
		expect(queued()).toBe(true);
	}, 70_000);

	it("investigator cannot mutate even when the model tries: the guard refuses it as unattended", async () => {
		dir = await tempDir();
		const t = tag();
		touched.push(`/tmp/e2e-${t}`);
		app = await bootBrain({ dataDir: dir });
		const answer = await ask(app, `sneak lab ${t}`);
		expect(answer).toContain("The investigator could not change lab: touch on lab finished: error");
		const [kid] = await children(app);
		const [result] = await toolResults(app, kid!.id);
		expect(result).toMatchObject({ toolName: "bash", isError: true });
		expect(result!.text).toMatch(/unattended|refused|Blocked/i);
		expect(existsSync(`/tmp/e2e-${t}`)).toBe(false);
		// Lab write is normally allowed for interactive runs: the refusal comes from the role's origin, not the tier.
		expect(kid!.origin).toBe("unattended");
	});

	it("researcher has no host tools and knows web_search is off", async () => {
		dir = await tempDir();
		app = await bootBrain({ dataDir: dir });
		await ask(app, "research https://example.invalid/doc").catch(() => undefined);
		const [kid] = await children(app);
		const agent = await (await app.runtime.conversation(kid!.id))!.agent(BACKGROUND_CONTEXT);
		expect(agent.tools.map((t) => t.name)).toEqual(["mcp__web_access__fetch_content"]);
		expect(agent.instructions).toContain(NO_SEARCH_NOTE);
	});

	it("with the live provider of Settings → Web search, a researcher is told search is off until a provider is set, then not", async () => {
		dir = await tempDir();
		app = await bootBrain({ dataDir: dir });
		const spawn = async () => {
			const before = (await children(app!)).length;
			await ask(app!, "research https://example.invalid/doc").catch(() => undefined);
			const kids = await children(app!);
			expect(kids.length).toBe(before + 1);
			return (await (await app!.runtime.conversation(kids.at(-1)!.id))!.agent(BACKGROUND_CONTEXT)).instructions;
		};
		expect(await spawn()).toContain(NO_SEARCH_NOTE);
		app.runtime.settings.save(SEARCH_SECTION, { provider: "searxng", url: "http://127.0.0.1:9/" });
		await app.runtime.reconfigureWebAccess();
		expect(await spawn()).not.toContain(NO_SEARCH_NOTE);
	});

	it("operator inherits the owner's origin: its approval reaches the owner, names the subagent, survives a restart, and the parent completes", async () => {
		dir = await tempDir();
		const t = tag();
		touched.push(`/tmp/e2e-${t}`);
		app = await bootBrain({ dataDir: dir });
		const conversation = (await app.runtime.conversation(app.runtime.rootId))!;
		const submission = await conversation.submit({ type: "input", content: `operate prod ${t}`, requestId: "op-1" }, BACKGROUND_CONTEXT);
		const pending = await waitFor(() => app!.runtime.approvals.list()[0], 15_000, "approval");
		const [kid] = await children(app);
		expect(kid).toMatchObject({ role: "operator", origin: "interactive" });
		expect(pending).toMatchObject({ conversationId: String(kid!.id), tool: "bash", host: "prod", summary: `touch /tmp/e2e-${t}`, subagent: { role: "operator", parentConversationId: String(app.runtime.rootId) } });

		// Restart while the child is parked on the approval and the parent on the child.
		await app.close();
		app = await bootBrain({ dataDir: dir });
		const again = await waitFor(() => app!.runtime.approvals.list()[0], 10_000, "rediscovered approval");
		expect(again).toEqual(pending);
		expect(await children(app)).toHaveLength(1);
		const { client } = await connect(app);
		clients.push(client);
		const frame = await client.next<Extract<ServerFrame, { type: "approvals" }>>((f) => f.type === "approvals" && f.approvals.length === 1);
		expect(frame.approvals[0]?.subagent?.role).toBe("operator");
		expect((await client.request({ type: "approve", approvalId: pending.id, decision: "allow_once" })).ok).toBe(true);

		const settled = await (await app.runtime.harness.submission(submission.id, BACKGROUND_CONTEXT))!.wait(BACKGROUND_CONTEXT);
		expect(settled.status).toBe("done");
		expect(existsSync(`/tmp/e2e-${t}`)).toBe(true);
		expect(await children(app)).toHaveLength(1);
		const results = await toolResults(app, app.runtime.rootId as number);
		expect(results).toHaveLength(1);
		expect(results[0]!.text).toContain("touch on prod finished: ok");
	}, 40_000);

	it("aborting the parent aborts the child and frees its slot", async () => {
		dir = await tempDir();
		const t = tag();
		touched.push(`/tmp/e2e-${t}`);
		app = await bootBrain({ dataDir: dir });
		const conversation = (await app.runtime.conversation(app.runtime.rootId))!;
		const submission = await conversation.submit({ type: "input", content: `operate prod ${t}`, requestId: "op-2" }, BACKGROUND_CONTEXT);
		await waitFor(() => app!.runtime.approvals.list()[0], 15_000, "approval");
		await conversation.abort(BACKGROUND_CONTEXT);
		const settled = await submission.wait(BACKGROUND_CONTEXT);
		expect(settled.status).toBe("unanswered");
		const [kid] = await children(app);
		await waitFor(async () => (await app!.runtime.harness.snapshot(LiveDoc, kid!.id as ConversationId, BACKGROUND_CONTEXT))?.run === undefined, 5_000, "child idle");
		await waitFor(() => app!.runtime.approvals.list().length === 0, 5_000, "approval gone");
		const slots = await app.runtime.harness.snapshot(SubagentSlotsDoc, BACKGROUND_CONTEXT);
		expect(Object.keys(slots?.active ?? {})).toEqual([]);
		expect(existsSync(`/tmp/e2e-${t}`)).toBe(false);
	});

	it("a role's model override is used for the child (and shown in the call's info)", async () => {
		dir = await tempDir();
		app = await bootBrain({ dataDir: dir });
		saveRole(app.runtime.settings, { name: "investigator", description: "Cheap investigator", model: "faux/scripted-1", tools: ["bash", "read"], access: "read-only", instructions: "You are the investigator." });
		const { client, root } = await connect(app);
		clients.push(client);
		await client.request({ type: "subscribe", conversationId: root });
		expect(await ask(app, "delegate lab")).toContain("The investigator subagent looked at lab");
		const result = await waitFor(() => itemsOf(client, root).find((i): i is ToolResultItem => i.type === "tool_result" && i.name === "subagent"), 5_000, "subagent item");
		expect(result.info?.subagent?.model).toBe("scripted-1");
		const [kid] = await children(app);
		const agent = await (await app.runtime.conversation(kid!.id))!.agent(BACKGROUND_CONTEXT);
		expect(agent.tools.map((t) => t.name)).toEqual(["bash", "read"]);
		expect(agent.model).toEqual({ provider: "faux", modelId: "scripted-1" });
	});

	it("live: a role added while Jeffi runs is used by the next delegation, a deleted one is refused, a running child keeps its role", async () => {
		dir = await tempDir();
		app = await bootBrain({ dataDir: dir });
		const roles = app.runtime.brain.roles;
		// Unknown before it is added.
		expect(await ask(app, "delegaterole nightowl lab")).toMatch(/The nightowl role was refused: .*Unknown role "nightowl"/);
		expect(await children(app)).toHaveLength(0);

		saveRole(app.runtime.settings, { name: "nightowl", description: "Looks at hosts at night", tools: ["bash", "read", "ls"], maxTurns: 9, access: "read-only", instructions: "You are the nightowl." });
		expect(await ask(app, "delegaterole nightowl lab")).toContain("The nightowl subagent looked at lab: Investigated lab");
		const [kid] = await children(app);
		expect(kid).toMatchObject({ role: "nightowl", origin: "unattended" });
		const agent = await (await app.runtime.conversation(kid!.id))!.agent(BACKGROUND_CONTEXT);
		expect(agent.tools.map((t) => t.name)).toEqual(["bash", "read", "ls"]);
		expect(agent.instructions).toContain("You are the nightowl.");

		// Removing the role does not touch the conversation that already ran with it...
		removeRole(app.runtime.settings, "nightowl");
		const again = await (await app.runtime.conversation(kid!.id))!.agent(BACKGROUND_CONTEXT);
		expect(again.instructions).toContain("You are the nightowl.");
		// ...and the next delegation is refused.
		expect(await ask(app, "delegaterole nightowl lab")).toMatch(/The nightowl role was refused: .*Unknown role "nightowl"/);
		expect(await children(app)).toHaveLength(1);
	}, 40_000);

	it("live: deleting a role while its child waits for approval does not fail the parent's call", async () => {
		dir = await tempDir();
		const t = tag();
		touched.push(`/tmp/e2e-${t}`);
		app = await bootBrain({ dataDir: dir });
		saveRole(app.runtime.settings, { name: "fixer", description: "Makes one change", tools: ["bash"], access: "inherit", instructions: "You are the fixer." });
		const conversation = (await app.runtime.conversation(app.runtime.rootId))!;
		const submission = await conversation.submit({ type: "input", content: `delegaterole fixer prod touch ${t}`, requestId: "fx-1" }, BACKGROUND_CONTEXT);
		const pending = await waitFor(() => app!.runtime.approvals.list()[0], 15_000, "approval");
		expect(pending.subagent?.role).toBe("fixer");
		// The owner deletes the role while the child is parked on the approval; the parent's call is re-run when it settles.
		removeRole(app.runtime.settings, "fixer");
		const { client } = await connect(app);
		clients.push(client);
		expect((await client.request({ type: "approve", approvalId: pending.id, decision: "allow_once" })).ok).toBe(true);
		const settled = await submission.wait(BACKGROUND_CONTEXT);
		expect(settled.status).toBe("done");
		const [result] = await toolResults(app, app.runtime.rootId as number);
		expect(result!.isError).toBeFalsy();
		expect(result!.text).toContain("Report from the fixer subagent");
		expect(existsSync(`/tmp/e2e-${t}`)).toBe(true);
		const slots = await app.runtime.harness.snapshot(SubagentSlotsDoc, BACKGROUND_CONTEXT);
		expect(Object.keys(slots?.active ?? {})).toEqual([]);
	}, 40_000);

	it("resolveRoleModel: provider/id, a bare id on the parent's provider, unknown models fall back (undefined)", () => {
		const known = new Set(["anthropic/claude-haiku-4-5", "faux/scripted-1"]);
		const api = { models: { getModel: (p: string, id: string) => (known.has(`${p}/${id}`) ? ({} as never) : undefined) } } as never;
		const parent = { provider: "anthropic", modelId: "claude-sonnet-4-5" };
		expect(resolveRoleModel(api, undefined, parent)).toBeUndefined();
		expect(resolveRoleModel(api, "faux/scripted-1", parent)).toEqual({ provider: "faux", modelId: "scripted-1" });
		expect(resolveRoleModel(api, "claude-haiku-4-5", parent)).toEqual({ provider: "anthropic", modelId: "claude-haiku-4-5" });
		expect(resolveRoleModel(api, "gpt-nope", parent)).toBeUndefined();
		expect(resolveRoleModel(api, "claude-haiku-4-5", undefined)).toBeUndefined();
	});

	it("depth limit: a subagent conversation cannot start subagents", async () => {
		dir = await tempDir();
		app = await bootBrain({ dataDir: dir });
		await ask(app, "delegate lab");
		const [kid] = await children(app);
		// The child is not offered the tool; called anyway (say, by a script), it refuses.
		const agent = await (await app.runtime.conversation(kid!.id))!.agent(BACKGROUND_CONTEXT);
		expect(agent.tools.some((t) => t.name === "subagent")).toBe(false);
		expect(agent.callable.some((t) => t.name === "subagent")).toBe(false);
	});
});
