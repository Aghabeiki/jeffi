import { join } from "node:path";
import type { Item, ServerFrame, ToolResultItem } from "@jeffi/shared/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { createScriptedGuard } from "./fallback-guard.ts";
import { startApp, type App } from "../src/app.ts";
import { fauxEnabled } from "../src/config/index.ts";
import { buildFauxModels, scriptedStep } from "../src/harness/faux-script.ts";
import { localHosts, removeDir, TestClient, tempDir, testConfig, waitFor } from "./helpers.ts";

let app: App | undefined;
let dir: string | undefined;
afterEach(async () => {
	await app?.close();
	app = undefined;
	if (dir !== undefined) await removeDir(dir);
	dir = undefined;
});

describe("faux (scripted dev model)", () => {
	it("reads the request behind a household speaker's name, and still says what it heard", () => {
		const step = scriptedStep([{ role: "user", content: "Robin: touch rig-prod t1", timestamp: 5 }]);
		expect(step.content[0]).toMatchObject({ type: "toolCall", name: "bash", arguments: { host: "rig-prod", command: "touch /tmp/e2e-t1" } });
		expect(JSON.stringify(scriptedStep([{ role: "user", content: "Robin: hello", timestamp: 5 }]).content)).toContain("You said: “Robin: hello”");
	});

	it("answers only under AGENT_DEV_FAUX=1", () => {
		expect(fauxEnabled({})).toBe(false);
		expect(fauxEnabled({ AGENT_DEV_FAUX: "0" })).toBe(false);
		expect(fauxEnabled({ AGENT_DEV_FAUX: "1" })).toBe(true);
	});

	it("derives each step from the context only", () => {
		const user = { role: "user", content: "touch rig-prod t1", timestamp: 5 };
		const first = scriptedStep([user]);
		expect(first.content[0]).toMatchObject({ type: "toolCall", name: "bash", arguments: { host: "rig-prod", command: "touch /tmp/e2e-t1" } });
		expect(scriptedStep([user]).content).toEqual(first.content);
		const done = scriptedStep([user, first, { role: "toolResult", content: [{ type: "text", text: "" }], isError: false }]);
		expect(done.content[0]).toMatchObject({ type: "text" });
	});

	it("drives a real run: tools on a host, then an answer", async () => {
		dir = await tempDir();
		const hosts = [{ name: "rig-lab", host: "x.invalid", tier: "lab" as const, tags: [] }];
		const config = testConfig(dir, hosts);
		app = await startApp({
			config,
			guard: createScriptedGuard(),

			port: 0,
			bind: "127.0.0.1",
			modelSetup: buildFauxModels("scripted"),
			envFactory: localHosts(dir),
			webDist: join(dir, "no-web"),
			onReport: () => undefined,
		});
		const client = await TestClient.connect(app.url);
		const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
		const root = hello.rootConversationId;
		await client.request({ type: "subscribe", conversationId: root });
		await client.request({ type: "submit", conversationId: root, text: "fail rig-lab", requestId: "f1" });
		const items = (): Item[] =>
			client.frames.flatMap((f) => ((f.type === "items" || f.type === "snapshot") && f.conversationId === root ? f.items : []));
		await waitFor(() => items().some((i) => i.type === "assistant" && i.text.includes("does not exist")), 15_000, "answer");
		const result = items().find((i): i is ToolResultItem => i.type === "tool_result")!;
		expect(result).toMatchObject({ name: "bash", host: "rig-lab", isError: true, exitCode: 1 });
		client.close();
	});
});
