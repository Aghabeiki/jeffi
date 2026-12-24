/**
 * Approval cards for Home Assistant calls, on the real app with a small stand-in for Home Assistant: the plain line comes
 * first and names the card, the whole call is shown under it, and allowing runs exactly that call.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type WebSocket, WebSocketServer } from "ws";
import { expect, focusedApproval, send, test } from "../lib/fixtures.ts";

const STATES = [{ entity_id: "lock.front_door", state: "locked", attributes: { friendly_name: "Front door" } }];
const RESULTS: Record<string, unknown> = {
	get_config: { location_name: "Home", version: "2026.1.0", unit_system: {} },
	get_states: STATES,
	"config/area_registry/list": [{ area_id: "hallway", name: "Hallway" }],
	"config/device_registry/list": [],
	"config/entity_registry/list": [{ entity_id: "lock.front_door", area_id: "hallway", device_id: null, platform: "zha" }],
};

async function fakeHomeAssistant(calls: Record<string, unknown>[]) {
	const http = createServer((_req, res) => void res.writeHead(404).end());
	const wss = new WebSocketServer({ server: http });
	const sockets: WebSocket[] = [];
	wss.on("connection", (ws) => {
		sockets.push(ws);
		ws.send(JSON.stringify({ type: "auth_required" }));
		ws.on("message", (raw) => {
			const msg = JSON.parse(String(raw)) as { id?: number; type: string };
			if (msg.type === "auth") return ws.send(JSON.stringify({ type: "auth_ok" }));
			if (msg.type === "call_service") calls.push(msg);
			ws.send(JSON.stringify({ id: msg.id, type: "result", success: true, result: RESULTS[msg.type] ?? null }));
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

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
	test(`a lock's card says what will happen, at ${viewport.width}px`, async ({ app, daemon }) => {
		const calls: Record<string, unknown>[] = [];
		const ha = await fakeHomeAssistant(calls);
		const client = await daemon.ws();
		try {
			const view = (await client.request({ type: "settings_get", section: "ha" })) as unknown as { data: { revision: number; values: Record<string, unknown> } };
			const saved = await client.request({ type: "settings_save", section: "ha", revision: view.data.revision, values: { ...view.data.values, mode: "external", url: ha.url }, secrets: { token: "e2e-home-assistant-token", assistToken: "e2e-integration-token-0123456789" } });
			expect(saved.ok, JSON.stringify(saved)).toBe(true);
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
