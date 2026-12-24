import { describe, expect, it } from "vitest";
import { memoryCardView } from "../components/ToolExtras.tsx";
import { initialState, reduce } from "../state/store.ts";
import { parseMcpName, stripFence, toolLabel, toolSummary } from "./tools.ts";

describe("brain tool helpers", () => {
	it("splits MCP tool names and labels them by tool", () => {
		expect(parseMcpName("mcp__github__list_issues")).toEqual({ server: "github", tool: "list_issues" });
		expect(parseMcpName("mcp__my_srv__a__b")).toEqual({ server: "my_srv", tool: "a__b" });
		expect(parseMcpName("bash")).toBeUndefined();
		expect(toolLabel("mcp__github__list_issues")).toBe("list_issues");
		expect(toolLabel("memory_save")).toBe("Remember");
		expect(toolLabel("episode_recall")).toBe("Recall");
		expect(toolLabel("skill_read")).toBe("Runbook");
	});

	it("summarises memory and episode_recall calls", () => {
		expect(toolSummary("memory_search", { kind: "note", subject: "web-1" })).toBe("subject=web-1 kind=note");
		expect(toolSummary("skill_read", { name: "disk-full-triage", file: "x.md" })).toBe("disk-full-triage x.md");
		expect(toolSummary("memory_search", {})).toBe("all");
		expect(toolSummary("episode_recall", { id: "ep-42" })).toBe("ep-42");
		expect(toolSummary("episode_recall", { id: "ep-42", detail: "transcript" })).toBe("ep-42 (transcript)");
		expect(toolSummary("episode_recall", { last_session: true, detail: "transcript" })).toBe("last session (transcript)");
		expect(toolSummary("episode_recall", { query: "zigbee mesh" })).toBe("zigbee mesh");
		expect(toolSummary("subagent", { role: "investigator", description: "Check web-1", task: "long task" })).toBe("Check web-1");
	});

	it("strips the untrusted fence for display and formats episode_recall cards as expandable without raw fence tags", () => {
		expect(stripFence('HTTP 200 u\n<untrusted source="web:u">\nbody\n</untrusted>')).toBe("HTTP 200 u\nbody");
		const byId = memoryCardView(
			{ id: "r1", type: "tool_result", callId: "c1", name: "episode_recall", arguments: {}, output: '<untrusted source="episode-recall">\n### ep-7: Zigbee fix\nReplugged dongle.\n</untrusted>', isError: false, at: 1 },
			{ kind: "episode", action: "recall", id: "ep-7" },
		);
		expect(byId).toEqual({ label: "Recalled episode ep-7", content: "### ep-7: Zigbee fix\nReplugged dongle.", showable: true });
		const byLast = memoryCardView(
			{
				id: "r2",
				type: "tool_result",
				callId: "c2",
				name: "episode_recall",
				arguments: {},
				output: 'Previous session:\n\n<untrusted source="episode-recall">\nhint: Lights check\n</untrusted>\n\n<untrusted source="transcript">\n[User] lights?\n</untrusted>',
				isError: false,
				at: 2,
			},
			{ kind: "episode", action: "recall", count: 1 },
		);
		expect(byLast.label).toBe("Recalled episodes (1 found)");
		expect(byLast.showable).toBe(true);
		expect(byLast.content).not.toContain("<untrusted");
		expect(byLast.content).toContain("hint: Lights check");
		expect(byLast.content).toContain("[User] lights?");
	});

	it("keeps MCP servers from the mcp frame", () => {
		const s = reduce(initialState(), { type: "frame", frame: { type: "mcp", servers: [{ name: "gh", transport: "http", status: "connected", tools: 3 }] } });
		expect(s.mcp).toEqual([{ name: "gh", transport: "http", status: "connected", tools: 3 }]);
	});
});
