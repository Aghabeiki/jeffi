import { describe, expect, it } from "vitest";
import { MockServer } from "../../mock/server.ts";
import { Controller } from "../../state/controller.ts";
import { toolLabel, toolSummary } from "../../lib/tools.ts";
import { homeSubtitle } from "../Transcript.tsx";
import { pillState, pillTone } from "./HaToolViews.tsx";

describe("Home Assistant tool labels", () => {
	it("labels all six ha_* tools", () => {
		expect(["ha_entities", "ha_history", "ha_trace", "ha_control", "ha_camera_snapshot", "ha_config"].map(toolLabel)).toEqual([
			"Home entities", "Home history", "Automation trace", "Home control", "Camera", "Home config",
		]);
	});

	it("summarises each call by its most telling arguments", () => {
		expect(toolSummary("ha_entities", { query: "kitchen", domain: "light" })).toBe("kitchen light");
		expect(toolSummary("ha_entities", {})).toBe("all entities");
		expect(toolSummary("ha_history", { entity_id: ["sensor.a", "sensor.b"] })).toBe("sensor.a, sensor.b");
		expect(toolSummary("ha_history", { entity_id: "sensor.a" })).toBe("sensor.a");
		expect(toolSummary("ha_trace", { item_id: "hallway_motion" })).toBe("hallway_motion");
		expect(toolSummary("ha_control", { domain: "light", service: "turn_on", entity_id: "light.kitchen" })).toBe("light.turn_on light.kitchen");
		expect(toolSummary("ha_control", { service: "light.turn_off", area_id: "office" })).toBe("light.turn_off office");
		expect(toolSummary("ha_camera_snapshot", { entity_id: "camera.porch" })).toBe("camera.porch");
		expect(toolSummary("ha_config", { action: "automation_set", target_id: "porch" })).toBe("automation_set porch");
	});
});

describe("HaToolViews helpers", () => {
	it("tones states", () => {
		expect(pillTone("on")).toBe("on");
		expect(pillTone("Locked")).toBe("off");
		expect(pillTone("unavailable")).toBe("bad");
		expect(pillTone("21.5")).toBe("plain");
		expect(pillState({ state: "21.5", unit: "°C" })).toBe("21.5 °C");
		expect(pillState({ state: "on" })).toBe("on");
	});

	it("words the empty-state subtitle", () => {
		expect(homeSubtitle({ entityCount: 148, areaCount: 6 }, 0, true)).toBe("Connected to Home Assistant · 148 entities across 6 areas");
		expect(homeSubtitle({ entityCount: 3, areaCount: 1 }, 2, true)).toBe("Connected to Home Assistant · 3 entities across 1 area · 2 homelab hosts");
		expect(homeSubtitle({ entityCount: 3, areaCount: 1 }, 2, false)).toBe("Connected to Home Assistant · 3 entities across 1 area");
	});
});

describe("private and household chats against the mock", () => {
	it("starts a household chat and flips its visibility", async () => {
		const server = new MockServer({ speed: 0.01 });
		const ctl = new Controller({ createSocket: () => server.connect() });
		ctl.start();
		for (let i = 0; i < 100 && ctl.state.conversations.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
		expect(ctl.state.agent?.ha?.locationName).toBe("Maple Home");
		const ack = await ctl.newConversation({ visibility: "household" });
		const id = ack.ok ? (ack.data as { conversationId: string }).conversationId : "";
		for (let i = 0; i < 100 && ctl.state.conversations.find((c) => c.id === id)?.visibility !== "household"; i++) await new Promise((r) => setTimeout(r, 20));
		expect(ctl.state.conversations.find((c) => c.id === id)?.visibility).toBe("household");
		expect((await ctl.conversationUpdate(id, { visibility: "private" })).ok).toBe(true);
		for (let i = 0; i < 100 && ctl.state.conversations.find((c) => c.id === id)?.visibility !== "private"; i++) await new Promise((r) => setTimeout(r, 20));
		expect(ctl.state.conversations.find((c) => c.id === id)?.visibility).toBe("private");
		expect((await ctl.conversationUpdate("main", { visibility: "household" })).ok).toBe(false);
		ctl.stop();
	});
});
