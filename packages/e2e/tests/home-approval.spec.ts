/**
 * Approval cards for Home Assistant calls, on the real app with a small stand-in for Home Assistant: the plain line comes
 * first and names the card, the whole call is shown under it, and allowing runs exactly that call. A dashboard edit
 * shows what changes, writes only that, and can be undone.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type WebSocket, WebSocketServer } from "ws";
import type { WsClient } from "../lib/daemon.ts";
import { assistant, expect, focusedApproval, send, test } from "../lib/fixtures.ts";

const STATES = [{ entity_id: "lock.front_door", state: "locked", attributes: { friendly_name: "Front door" } }];
const RESULTS: Record<string, unknown> = {
	get_config: { location_name: "Home", version: "2026.1.0", unit_system: {} },
	get_states: STATES,
	"config/area_registry/list": [{ area_id: "hallway", name: "Hallway" }],
	"config/device_registry/list": [],
	"config/entity_registry/list": [{ entity_id: "lock.front_door", area_id: "hallway", device_id: null, platform: "zha" }],
};

const DASHBOARD = {
	title: "Home",
	views: [
		{
			title: "Home",
			path: "home",
			cards: [
				{ type: "tile", entity: "light.hall", name: "Hall light" },
				{ type: "tile", entity: "lock.front_door", name: "Front door", color: "red" },
			],
		},
		{ title: "Garden", cards: [{ type: "markdown", content: "Water on Fridays.\nNot when it rains." }] },
	],
};

/** `stored`: the one storage dashboard, `wall-panel`, and every config saved to it. */
async function fakeHomeAssistant(calls: Record<string, unknown>[], stored: { config: unknown; saves: unknown[] } = { config: DASHBOARD, saves: [] }) {
	const http = createServer((_req, res) => void res.writeHead(404).end());
	const wss = new WebSocketServer({ server: http });
	const sockets: WebSocket[] = [];
	wss.on("connection", (ws) => {
		sockets.push(ws);
		ws.send(JSON.stringify({ type: "auth_required" }));
		ws.on("message", (raw) => {
			const msg = JSON.parse(String(raw)) as { id?: number; type: string; url_path?: string | null; config?: unknown };
			if (msg.type === "auth") return ws.send(JSON.stringify({ type: "auth_ok" }));
			if (msg.type === "call_service") calls.push(msg);
			const reply = (result: unknown) => ws.send(JSON.stringify({ id: msg.id, type: "result", success: true, result }));
			if (msg.type === "lovelace/dashboards/list") return reply([{ id: "wall_panel", url_path: "wall-panel", title: "Wall panel", mode: "storage" }]);
			if (msg.type === "lovelace/config" || msg.type === "lovelace/config/save") {
				if (msg.url_path !== "wall-panel") return ws.send(JSON.stringify({ id: msg.id, type: "result", success: false, error: { code: "config_not_found", message: "No config found." } }));
				if (msg.type === "lovelace/config") return reply(stored.config);
				stored.config = msg.config;
				stored.saves.push(msg.config);
				return reply(null);
			}
			reply(RESULTS[msg.type] ?? null);
		});
	});
	await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
		close: () => {
			for (const ws of sockets) ws.terminate();
			wss.close();
			http.close();
		},
	};
}

/** Settings → Home Assistant, pointed at the stand-in. */
async function connect(client: WsClient, url: string): Promise<void> {
	const view = (await client.request({ type: "settings_get", section: "ha" })) as unknown as { data: { revision: number; values: Record<string, unknown> } };
	const saved = await client.request({ type: "settings_save", section: "ha", revision: view.data.revision, values: { ...view.data.values, mode: "external", url }, secrets: { token: "e2e-home-assistant-token" } });
	expect(saved.ok, JSON.stringify(saved)).toBe(true);
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
	test(`a lock's card says what will happen, at ${viewport.width}px`, async ({ app, daemon }) => {
		const calls: Record<string, unknown>[] = [];
		const ha = await fakeHomeAssistant(calls);
		const client = await daemon.ws();
		try {
			await connect(client, ha.url);
			await app.setViewportSize(viewport);
			await send(app, 'call ha_control {"domain":"lock","service":"unlock","entity_id":"lock.front_door"}');
			const prompt = await focusedApproval(app);
			await expect(prompt.getByTestId("approval-line")).toHaveText("Unlock Front door (Hallway)");
			await expect(prompt).toHaveAccessibleName(/^Unlock Front door \(Hallway\)/);
			await expect(prompt.locator(".approval-cmd")).toHaveText('ha_control {"domain":"lock","service":"unlock","entity_id":"lock.front_door"}');
			await expect(prompt.locator(".cls")).toHaveText("Always asks");
			await expect(prompt).toContainText("Locks, alarms and doors are asked about every time.");
			await expect(prompt.getByRole("option", { name: /don't ask again/ })).toHaveCount(0);
			expect(calls).toHaveLength(0);
			await prompt.getByRole("option", { name: /1\. Yes$/ }).click();
			await expect.poll(() => calls.length).toBe(1);
			expect(calls[0]).toMatchObject({ domain: "lock", service: "unlock", target: { entity_id: ["lock.front_door"] } });
		} finally {
			client.close();
			ha.close();
		}
	});
}

test("a dashboard edit shows the place before and after, writes only that, and Undo brings it back", async ({ app, daemon }) => {
	const stored = { config: structuredClone(DASHBOARD) as unknown, saves: [] as unknown[] };
	const ha = await fakeHomeAssistant([], stored);
	const client = await daemon.ws();
	try {
		await connect(client, ha.url);
		await send(app, 'call ha_config {"action":"get","target_id":"wall-panel"}');
		const read = assistant(app, "revision:");
		await expect(read).toBeVisible();
		const revision = /revision: (\w+)/.exec(await read.innerText())![1]!;
		const edits = [{ op: "replace", path: "/views/0/cards/1/name", value: "Porch door" }];
		await send(app, `call ha_config ${JSON.stringify({ action: "edit", target_id: "wall-panel", revision, edits })}`);

		const prompt = await focusedApproval(app);
		await expect(prompt.locator(".change-where")).toHaveText("/views/0/cards/1/name — Home › Front door");
		await expect(prompt.locator(".diff-del .diff-text")).toHaveText("Front door");
		await expect(prompt.locator(".diff-add .diff-text")).toHaveText("Porch door");
		expect(stored.saves).toHaveLength(0);

		await prompt.getByRole("option", { name: /1\. Yes$/ }).click();
		await expect(assistant(app, "Changed dashboard wall-panel.")).toBeVisible();
		const expected = structuredClone(DASHBOARD);
		Object.assign(expected.views[0]!.cards[1]!, { name: "Porch door" });
		expect(stored.saves).toEqual([expected]);

		const undo = app.getByTestId("ha-undo-btn");
		await undo.click();
		await expect(undo).toHaveText("✓ Undone");
		expect(stored.saves).toEqual([expected, DASHBOARD]);
		expect(stored.config).toEqual(DASHBOARD);
	} finally {
		client.close();
		ha.close();
	}
});
