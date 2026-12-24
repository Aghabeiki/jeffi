import { describe, expect, it } from "vitest";
import { MockServer } from "../../mock/server.ts";
import { Controller } from "../../state/controller.ts";

const until = async (cond: () => boolean, ms = 5000) => {
	for (let t = 0; t < ms && !cond(); t += 1) await new Promise((r) => setTimeout(r, 1));
	if (!cond()) throw new Error("timed out");
};

const connect = async (failLoad: Map<string, number>) => {
	const ctl = new Controller({ createSocket: () => new MockServer({ failLoad, speed: 0.01 }).connect() });
	ctl.start();
	await until(() => ctl.state.conn.phase === "connected");
	return ctl;
};

describe("a Settings load that fails reports its error, and Retry loads it", () => {
	it("settings sections: the refusal comes back as an error result, the next try works, and callers share one request", async () => {
		const ctl = await connect(new Map([["general", 1]]));
		const [a, b] = [ctl.loadSettings("general"), ctl.loadSettings("general")];
		const failed = await a;
		expect(failed).toMatchObject({ ok: false });
		expect(failed.ok ? "" : failed.error).toContain("could not be loaded");
		expect(await b).toEqual(failed);
		expect(ctl.state.settingsViews.general).toBeUndefined();
		expect((await ctl.loadSettings("general")).ok).toBe(true);
		expect(ctl.state.settingsViews.general).toBeDefined();
		ctl.stop();
	});

	it("MCP servers and models: the same", async () => {
		const ctl = await connect(new Map([["mcp", 1], ["models", 1]]));
		expect((await ctl.loadMcp()).ok).toBe(false);
		expect((await ctl.loadMcp()).ok).toBe(true);
		expect((await ctl.loadModels()).ok).toBe(false);
		expect((await ctl.loadModels()).ok).toBe(true);
		expect(ctl.state.models).toBeDefined();
		ctl.stop();
	});

	it("the mock answers observability_test (it used to drop it, and the screen waited 30 s)", async () => {
		const ctl = await connect(new Map());
		const r = await ctl.observabilityTest("victoriametrics");
		expect(r.ok).toBe(true);
		ctl.stop();
	});
});
