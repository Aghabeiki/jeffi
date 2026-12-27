/**
 * A real app with an in-memory Home Assistant: the plain line reaches the approval card, the call that runs is the one it
 * names, and a waiting card keeps its line over a restart (fixed when first asked, whatever Home Assistant says later).
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ServerFrame } from "@jeffi/shared/protocol";
import { createModels } from "@earendil-works/pi-ai/models";
import { type FauxResponseFactory, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type App, startApp } from "../src/app.ts";
import { loadGuard } from "../src/config/guard.ts";
import { POLICY_SECTION } from "../src/config/policy.ts";
import { scriptedStep } from "../src/harness/faux-script.ts";
import type { ModelSetup } from "../src/harness/models.ts";
import { HA_SECTION, HA_TOKEN_SECRET } from "../src/ha/settings.ts";
import { loadOrCreateItemKey } from "../src/ha/config-tool.ts";
import { revisionOf, seenOf } from "../src/ha/document.ts";
import { toolResults } from "./brain-helpers.ts";
import { MockHa, TOKEN } from "./ha-client-helpers.ts";
import { localHosts, removeDir, TestClient, tempDir, testConfig, waitFor } from "./helpers.ts";

function model(): ModelSetup {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 64_000, maxTokens: 8_192 }], tokensPerSecond: 100_000 });
	const factory: FauxResponseFactory = (context) => {
		faux.appendResponses([factory]);
		return scriptedStep(context.messages as never);
	};
	faux.setResponses([factory]);
	const models = createModels();
	models.setProvider(faux.provider);
	return { models, ref: { provider: "faux", modelId: "faux-1" }, status: async () => ({ ready: true }) };
}

let app: App | undefined;
let client: TestClient | undefined;
let mock: MockHa;
const dirs: string[] = [];
beforeEach(() => {
	mock = new MockHa();
});
afterEach(async () => {
	client?.close();
	await app?.close();
	app = undefined;
	mock.close();
	for (const d of dirs.splice(0)) await removeDir(d);
});

async function boot(dir: string) {
	const config = testConfig(dir);
	app = await startApp({ config, guard: await loadGuard(config), port: 0, bind: "127.0.0.1", modelSetup: model(), envFactory: localHosts(dir), webDist: join(dir, "no-web"), brain: { webAccessBin: null, mcp: { toolSearchAbove: 40, servers: [] } }, onReport: () => undefined });
	client = await TestClient.connect(app.url);
	const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
	return hello.rootConversationId;
}

const itemKey = () => loadOrCreateItemKey(app!.runtime.settings);

const pending = async (conversationId: string) => {
	await waitFor(async () => app!.runtime.approvals.list(conversationId).length > 0, 20_000, "approval");
	return app!.runtime.approvals.list(conversationId)[0]!;
};

describe("Home Assistant approval card", () => {
	it("asks about a replacement of 50 places, and refuses one of 51 unasked", async () => {
		const numbered = (count: number, value: (i: number) => number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, value(i)]));
		const views = numbered(51, (i) => i);
		mock.dashboards.set("default", views);
		const host = await mock.listen();
		const dir = await tempDir("jeffi-ha-places-");
		dirs.push(dir);
		const root = await boot(dir);
		app!.runtime.settings.secrets.set(HA_TOKEN_SECRET, TOKEN);
		app!.runtime.settings.update(HA_SECTION, (v) => void Object.assign(v, { mode: "external", url: `http://${host}` }));
		await app!.runtime.ha.reconfigure();
		await waitFor(async () => app!.runtime.ha.status().connected, 10_000, "Home Assistant");
		const set = async (changed: number, requestId: string) => {
			const config = numbered(51, (i) => (i < changed ? i + 100 : i));
			const call = { action: "dashboard_set", target_id: "default", config, revision: revisionOf(itemKey(), views), seen: seenOf(itemKey(), "", views) };
			expect((await client!.request({ type: "submit", conversationId: root, text: `call ha_config ${JSON.stringify(call)}`, requestId })).ok).toBe(true);
		};

		await set(51, "r1");
		await waitFor(async () => (await toolResults(app!, Number(root))).some((r) => r.toolName === "ha_config"), 20_000, "result");
		expect((await toolResults(app!, Number(root))).at(-1)!.text).toContain("make smaller edits");
		expect(app!.runtime.approvals.list(root)).toEqual([]);
		expect(mock.commands.some((c) => c.type === "lovelace/config/save")).toBe(false);
		expect(mock.dashboards.get("default")).toEqual(views);

		await set(50, "r2");
		expect((await pending(root)).changes).toHaveLength(50);
	}, 60_000);

	it("carries the plain line, keeps it over a restart, and runs the call it names", async () => {
		mock.states = [{ entity_id: "lock.front_door", state: "locked", attributes: { friendly_name: "Front door" } }];
		mock.entities = [{ entity_id: "lock.front_door", area_id: "living", device_id: null, platform: "zha" }];
		const host = await mock.listen();
		const dir = await tempDir("jeffi-ha-card-");
		dirs.push(dir);
		const root = await boot(dir);
		app!.runtime.settings.secrets.set(HA_TOKEN_SECRET, TOKEN);
		app!.runtime.settings.update(HA_SECTION, (v) => void Object.assign(v, { mode: "external", url: `http://${host}` }));
		const connected = () => waitFor(async () => app!.runtime.ha.status().connected, 10_000, "Home Assistant");
		await app!.runtime.ha.reconfigure();
		await connected();
		const call = { domain: "lock", service: "unlock", entity_id: "lock.front_door" };
		expect((await client!.request({ type: "submit", conversationId: root, text: `call ha_control ${JSON.stringify(call)}`, requestId: "r1" })).ok).toBe(true);
		const card = await pending(root);
		expect(card.home).toEqual({ line: "Unlock Front door (Living room)", always: "security" });
		expect(card.arguments).toEqual(call);
		expect(card.grant).toBeUndefined();

		client!.close();
		await app!.close();
		mock.states = [{ entity_id: "lock.front_door", state: "locked", attributes: { friendly_name: "Renamed meanwhile" } }];
		await boot(dir);
		await connected();
		const again = await pending(root);
		expect(again.home).toEqual(card.home);

		expect((await client!.request({ type: "approve", approvalId: again.id, decision: "allow_once" })).ok).toBe(true);
		await waitFor(async () => mock.commands.some((c) => c.type === "call_service"), 20_000, "the call");
		expect(mock.commands.find((c) => c.type === "call_service")).toMatchObject({ domain: "lock", service: "unlock", target: { entity_id: ["lock.front_door"] } });
	}, 60_000);

	it("keeps an alarm code off the card and out of the audit log, blocked calls included, and still sends it", async () => {
		mock.states = [{ entity_id: "alarm_control_panel.home", state: "armed_away", attributes: { friendly_name: "House alarm" } }];
		mock.entities = [{ entity_id: "alarm_control_panel.home", area_id: "living", device_id: null, platform: "zha" }];
		const host = await mock.listen();
		const dir = await tempDir("jeffi-ha-code-");
		dirs.push(dir);
		const root = await boot(dir);
		app!.runtime.settings.secrets.set(HA_TOKEN_SECRET, TOKEN);
		app!.runtime.settings.update(HA_SECTION, (v) => void Object.assign(v, { mode: "external", url: `http://${host}` }));
		await app!.runtime.ha.reconfigure();
		await waitFor(async () => app!.runtime.ha.status().connected, 10_000, "Home Assistant");
		const call = { domain: "alarm_control_panel", service: "alarm_disarm", entity_id: "alarm_control_panel.home", data: { code: "hallway-4711" } };
		expect((await client!.request({ type: "submit", conversationId: root, text: `call ha_control ${JSON.stringify(call)}`, requestId: "r1" })).ok).toBe(true);
		const card = await pending(root);
		expect(card.home?.line).toBe("Disarm House alarm (Living room) with a code");
		expect(card.arguments).toEqual({ ...call, data: { code: "[REDACTED]" } });
		expect(JSON.stringify(card)).not.toContain("4711");

		expect((await client!.request({ type: "approve", approvalId: card.id, decision: "allow_once" })).ok).toBe(true);
		await waitFor(async () => mock.commands.some((c) => c.type === "call_service"), 20_000, "the call");
		expect(mock.commands.find((c) => c.type === "call_service")).toMatchObject({ service: "alarm_disarm", service_data: { code: "hallway-4711" } });

		app!.runtime.settings.update(POLICY_SECTION, (v) => void (v.interactive.destructive = { prod: "deny", staging: "deny", lab: "deny" }));
		const blocked = { ...call, data: { code: "cellar-9922" } };
		expect((await client!.request({ type: "submit", conversationId: root, text: `call ha_control ${JSON.stringify(blocked)}`, requestId: "r2" })).ok).toBe(true);
		const auditDir = join(testConfig(dir).dataDir, "audit");
		const audit = async () => (await Promise.all((await readdir(auditDir)).map((f) => readFile(join(auditDir, f), "utf8")))).join("");
		await waitFor(async () => (await audit()).includes('"action":"deny"'), 20_000, "the blocked call in the audit log");
		expect(await audit()).not.toMatch(/4711|9922/);
	}, 60_000);

	it("shows what an edit changes, hides a secret value, refuses a stale call unasked, and checks again after the approval", async () => {
		mock.dashboards.set("default", { views: [{ title: "Kitchen", password: "old-4711" }] });
		const host = await mock.listen();
		const dir = await tempDir("jeffi-ha-edit-");
		dirs.push(dir);
		const root = await boot(dir);
		app!.runtime.settings.secrets.set(HA_TOKEN_SECRET, TOKEN);
		app!.runtime.settings.update(HA_SECTION, (v) => void Object.assign(v, { mode: "external", url: `http://${host}` }));
		await app!.runtime.ha.reconfigure();
		await waitFor(async () => app!.runtime.ha.status().connected, 10_000, "Home Assistant");
		const auditDir = join(testConfig(dir).dataDir, "audit");
		const audit = async () => (await Promise.all((await readdir(auditDir).catch(() => [])).map((f) => readFile(join(auditDir, f), "utf8")))).join("");
		const submit = async (args: unknown, requestId: string) => expect((await client!.request({ type: "submit", conversationId: root, text: `call ha_config ${JSON.stringify(args)}`, requestId })).ok).toBe(true);
		const edits = [{ op: "replace", path: "/views/0/password", value: "new-9922", replace_hidden: true }, { op: "replace", path: "/views/0/title", value: "Cooking" }];

		await submit({ action: "edit", target_id: "default", revision: "stale", edits }, "r1");
		await waitFor(async () => (await audit()).includes('"kind":"outcome"') || (await audit()).includes('"action":"ask"'), 20_000, "the refused call");
		await waitFor(async () => app!.runtime.approvals.list(root).length === 0, 20_000, "no card");

		const revision = revisionOf(itemKey(), mock.dashboards.get("default"));
		await submit({ action: "edit", target_id: "default", revision, edits }, "r2");
		const card = await pending(root);
		expect(card.changes).toEqual([
			{ where: "/views/0/password — Kitchen", before: "[REDACTED]", after: "[REDACTED]" },
			{ where: "/views/0/title — Kitchen", before: "Kitchen", after: "Cooking" },
		]);
		expect(JSON.stringify(card)).not.toMatch(/4711|9922/);

		mock.dashboards.set("default", { views: [{ title: "Changed in Home Assistant" }] });
		expect((await pending(root)).changes).toEqual(card.changes);
		expect((await client!.request({ type: "approve", approvalId: card.id, decision: "allow_once" })).ok).toBe(true);
		await waitFor(async () => (await audit()).includes('"isError":true'), 20_000, "the call to be refused");
		expect(mock.commands.some((c) => c.type === "lovelace/config/save")).toBe(false);
		expect(await audit()).not.toMatch(/4711|9922/);
	}, 60_000);
});
