/**
 * A stored settings row that no longer parses, through the real app: the stricter policy, what admins are told, what
 * the log event carries, the changes that are refused and the save that clears it.
 */
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { GeneralMeta, PolicyDoc, ServerFrame, SettingsView } from "@jeffi/shared/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app.ts";
import { loadGuard } from "../src/config/guard.ts";
import { POLICY_SECTION } from "../src/config/policy.ts";
import { captureConsole } from "../src/diagnostics/console.ts";
import type { DiagnosticEvent } from "../src/diagnostics/events.ts";
import type { Diagnostics } from "../src/diagnostics/index.ts";
import { defaultPolicyDoc } from "../src/guard/policy.ts";
import { SettingsStore } from "../src/store/settings.ts";
import { answer, boot, fauxModels, removeDir, tempDir, testConfig, TestClient, toolCall } from "./helpers.ts";

let app: App | undefined;
let dir: string | undefined;
let restore: (() => void) | undefined;
const clients: TestClient[] = [];
afterEach(async () => {
	for (const client of clients.splice(0)) client.close();
	await app?.close();
	app = undefined;
	restore?.();
	vi.restoreAllMocks();
	if (dir !== undefined) await removeDir(dir);
});

/** Put a row into the settings database as it is, the way an older version left it. */
function store(dataDir: string, section: string, value: string): void {
	SettingsStore.open(dataDir).close();
	const db = new DatabaseSync(join(dataDir, "jeffi.sqlite"));
	db.prepare("INSERT INTO settings (section, value, revision, updated_at) VALUES (?, ?, 3, 1)").run(section, value);
	db.close();
}

const BROKEN_POLICY = JSON.stringify({ interactive: { write: "allow" }, tools: { mcp__private_name__run: "nonsense" }, grants: { minutes: 60 }, unattended: { nonsense: "deny" } });

async function start(rows: Record<string, string>, before: { tier?: "prod"; dataDir?: string; faux?: ReturnType<typeof fauxModels> } = {}) {
	dir = before.dataDir ?? (await tempDir("jeffi-unreadable-"));
	for (const [section, value] of Object.entries(rows)) store(dir, section, value);
	const events: DiagnosticEvent[] = [];
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
	restore = captureConsole({ record: (event: DiagnosticEvent) => events.push(event) } as unknown as Diagnostics);
	const faux = before.faux ?? fauxModels();
	const guard = await loadGuard(testConfig(dir));
	app = await boot({ dataDir: dir, guard, faux, hosts: [{ name: "local", host: "127.0.0.1", tier: before.tier ?? "lab", tags: [] } as never] });
	const client = await TestClient.connect(app.url);
	clients.push(client);
	await client.next((f) => f.type === "hello");
	return { app, client, events, faux, guard };
}

type General = Extract<ServerFrame, { type: "settings_view" }>;
const generalFrame = (f: ServerFrame) => f.type === "settings_view" && f.view.section === "general";
const listed = (frame: General) => (frame.view.meta as unknown as GeneralMeta).unreadable;

describe("settings that cannot be read", () => {
	it("admins are told on connect what is wrong, the log event names no value, and a save clears it at once", async () => {
		const { app, client, events } = await start({ policy: BROKEN_POLICY });
		const first = await client.next<General>(generalFrame);
		expect(listed(first)).toEqual([{ section: "policy", reason: expect.stringContaining("nonsense") }]);

		const reports = events.filter((e) => e.code === "settings_unreadable");
		expect(reports).toHaveLength(1);
		// Only paths of policy words: the tool's name and the unknown class name stay out.
		expect(reports[0]).toMatchObject({ level: "warn", section: "policy" });
		expect(reports[0]!.keys).toBeUndefined();
		expect(JSON.stringify(events)).not.toMatch(/private_name|nonsense/);

		const view = (await client.request({ type: "settings_get", section: "policy" })) as unknown as { data: SettingsView<PolicyDoc> };
		const from = client.frames.length;
		const saved = await client.request({ type: "settings_save", section: "policy", revision: view.data.revision, values: view.data.values as never });
		expect(saved).toMatchObject({ ok: true });
		expect(listed(await client.next<General>(generalFrame, 5000, from))).toEqual([]);
		expect(app.runtime.settings.unreadable()).toEqual([]);
		expect(app.runtime.guard.settings!().grants).toEqual(defaultPolicyDoc().grants);
	});

	it("are all found at the start, also those nothing has asked for yet", async () => {
		const unused = ["household", "roles", "runbooks"];
		const { client, events } = await start(Object.fromEntries(unused.map((section) => [section, "not json"])));
		const first = await client.next<General>(generalFrame);
		expect(listed(first)!.map((u) => u.section).sort()).toEqual(unused);
		expect(events.filter((e) => e.code === "settings_unreadable")).toHaveLength(unused.length);
	});

	it("asks before a change, even one the defaults allow, and offers no standing approval", async () => {
		const { app, client, faux } = await start({ policy: BROKEN_POLICY });
		faux.faux.setResponses([toolCall("bash", { host: "local", command: "touch made" }, "c1"), answer("done")]);
		await client.request({ type: "submit", conversationId: (await app.runtime.listConversations())[0]!.id, text: "make it", requestId: "r1" });
		const frame = await client.next<Extract<ServerFrame, { type: "approvals" }>>((f) => f.type === "approvals" && f.approvals.length > 0);
		expect(frame.approvals[0]!.verdict.action).toBe("ask");
		expect(frame.approvals[0]!.grant).toBeUndefined();
	});

	it("treats every MCP server's tools as unknown, whatever the server's trust setting says", async () => {
		const { app, guard } = await start({ policy: BROKEN_POLICY });
		guard.setToolDefault!(() => "read");
		const call = { tool: "mcp__mail__send", arguments: {}, conversationId: "1", callId: "c1" };
		expect(guard.evaluate({ ...call, origin: "interactive" })).toMatchObject({ action: "ask", class: "unknown" });
		expect(guard.evaluate({ ...call, origin: "unattended" })).toMatchObject({ action: "deny", class: "unknown" });
		// Never part of the document: not shown, so not saved by the page either.
		expect(app.runtime.settings.value(POLICY_SECTION).tools).toEqual({});
	});

	it("lets no standing approval given earlier cover a call", async () => {
		// On a prod host the defaults ask before a change, and offer "don't ask again".
		const { app: first, client, faux } = await start({}, { tier: "prod" });
		const conversationId = (await first.runtime.listConversations())[0]!.id;
		const make = (c: TestClient, id: string) => c.request({ type: "submit", conversationId, text: "make it", requestId: id });
		const asked = (f: ServerFrame) => f.type === "approvals" && f.approvals.length > 0;
		faux.faux.setResponses([toolCall("bash", { host: "local", command: "touch made" }, "c1"), answer("done")]);
		await make(client, "r1");
		const card = await client.next<Extract<ServerFrame, { type: "approvals" }>>(asked);
		expect(await client.request({ type: "approve", approvalId: card.approvals[0]!.id, decision: "allow_conversation" })).toMatchObject({ ok: true });
		await vi.waitFor(async () => expect((await first.runtime.listConversations())[0]!.status).toBe("idle"));
		client.close();
		await first.close();

		// A copy, so the row is read from the file: the first guard still holds the settings of the original, cached.
		const copy = await tempDir("jeffi-unreadable-");
		await cp(dir!, copy, { recursive: true });
		await removeDir(dir!);
		store(copy, "policy", BROKEN_POLICY);
		faux.faux.setResponses([toolCall("bash", { host: "local", command: "touch again" }, "c2"), answer("done")]);
		const { client: again } = await start({}, { tier: "prod", dataDir: copy, faux });
		await make(again, "r2");
		expect((await again.next<Extract<ServerFrame, { type: "approvals" }>>(asked)).approvals[0]!.verdict.action).toBe("ask");
	});

	it("refuses changes that build on the stored value, whole, and lets a page's own save replace it", async () => {
		const { app, client } = await start({ packages: '{"packages":{}}', mcp: '{"servers":{}}', policy: BROKEN_POLICY });
		const { mcpUi } = app.runtime.brain;
		// Its own page's save replaces the MCP list.
		mcpUi.save({ name: "one", transport: "http", url: "http://one.invalid/mcp" }, []);
		expect(mcpUi.servers().map((s) => s.name)).toEqual(["one"]);
		// Removing it would also have to edit the policy, which cannot be read: nothing of it happens.
		const removed = await client.request({ type: "mcp_remove", name: "one" });
		expect(removed).toEqual(expect.objectContaining({ ok: false, error: "The saved policy settings can't be read, so nothing was changed. Open their settings page and save it first." }));
		expect(mcpUi.servers().map((s) => s.name)).toEqual(["one"]);
		expect(() => mcpUi.save({ name: "two", previousName: "one", transport: "http", url: "http://one.invalid/mcp" }, [])).toThrow(/policy settings can't be read/);
		expect(mcpUi.servers().map((s) => s.name)).toEqual(["one"]);
		// Refused before anything is fetched.
		await expect(app.runtime.packages.install("npm:jeffi-test-not-fetched")).rejects.toThrow(/packages settings can't be read/);
	});

	it("leaves an unreadable section out of the settings file and says so", async () => {
		const { app } = await start({ policy: BROKEN_POLICY });
		const { buildExport } = await import("../src/api/export-api.ts");
		const file = buildExport(app.runtime, "test");
		expect(file.sections.policy).toBeUndefined();
		expect(file.sections.general).toBeDefined();
		expect(file.reenter).toContainEqual({ name: "policy settings", what: "the Policy settings could not be read, so they are not in this file" });
	});
});
