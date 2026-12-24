import type { ToolResultItem } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { MockServer } from "../mock/server.ts";
import { Controller } from "./controller.ts";

const until = async (cond: () => boolean, ms = 15_000) => {
	for (let t = 0; t < ms && !cond(); t += 25) await new Promise((r) => setTimeout(r, 25));
	if (!cond()) throw new Error("timed out");
};

describe("brain scenarios against the in-browser mock", () => {
	const start = async () => {
		const server = new MockServer({});
		const ctl = new Controller({ createSocket: () => server.connect() });
		ctl.start();
		await until(() => ctl.state.mcp.length > 0 && ctl.state.rootConversationId !== undefined && ctl.state.conv?.loaded === true);
		return ctl;
	};
	const results = (ctl: Controller) => (ctl.state.conv?.items ?? []).filter((i): i is ToolResultItem => i.type === "tool_result");

	it("lists MCP servers, and the research, mcp and subagent scenarios finish with their info", async () => {
		const ctl = await start();
		expect(ctl.state.mcp.map((s) => s.name)).toEqual(["cmdb", "linear", "notion", "sentry", "weather"]);
		const before = results(ctl).length;
		ctl.submit("research");
		await until(() => results(ctl).some((r) => r.name === "web_fetch"));
		ctl.submit("mcp");
		await until(() => results(ctl).some((r) => r.name.startsWith("mcp__")));
		ctl.submit("subagent");
		await until(() => results(ctl).some((r) => r.name === "subagent" && r.info?.subagent?.status === "done"));
		const fresh = results(ctl).slice(before);
		expect(fresh.find((r) => r.name === "web_search")?.output).toContain("journalctl(1)");
		expect(fresh.find((r) => r.name === "memory_search")?.info?.memory).toEqual({ kind: "memory", action: "search", count: 1 });
		expect(fresh.find((r) => r.name === "mcp__github__list_issues")?.info?.mcp).toEqual({ server: "github", tool: "list_issues" });
		expect(fresh.find((r) => r.name === "subagent")?.childConversationId).toBe("sub-logs");
		ctl.stop();
	}, 40_000);

	it("ctl.abort() interrupts an active run and returns the conversation to idle", async () => {
		const ctl = await start();
		ctl.submit("research");
		await until(() => ctl.state.conv?.live?.status === "running");
		expect((await ctl.abort()).ok).toBe(true);
		await until(() => ctl.state.conv?.live?.status === "idle");
		expect(results(ctl).some((r) => r.name === "web_fetch")).toBe(false);
		ctl.stop();
	}, 20_000);
});
