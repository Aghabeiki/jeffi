/** The `show` tool in the running server: the drawing lives in the call, the result is one line, and where it is refused. */
import type { ToolResultItem } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../src/app.ts";
import { ask, bootBrain, connect, itemsOf, toolResults, waitFor } from "./brain-helpers.ts";
import { removeDir, tempDir } from "./helpers.ts";

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><text x="1" y="5">42</text></svg>';
const show = (args: Record<string, unknown>) => `call show ${JSON.stringify({ title: "Answer", alt: "The number 42", ...args })}`;

let app: App;
let dir: string;
beforeAll(async () => {
	dir = await tempDir("jeffi-drawing-");
	app = await bootBrain({ dataDir: dir });
});
afterAll(async () => {
	await app.close();
	await removeDir(dir);
});

const offered = async (id: number) => (await app.runtime.harness.snapshot(AgentDoc, id as ConversationId, BACKGROUND_CONTEXT))?.tools;
const last = async (id: number) => (await toolResults(app, id)).at(-1)!;

describe("the show tool", () => {
	it("runs without approval, keeps the drawing in the call and answers in one line", async () => {
		const { client, root } = await connect(app);
		await client.request({ type: "subscribe", conversationId: root });
		await ask(app, show({ svg: SVG }));
		const item = await waitFor(() => itemsOf(client, root).find((i): i is ToolResultItem => i.type === "tool_result" && i.name === "show"), 10_000, "the result item");
		expect(item).toMatchObject({ isError: false, arguments: { title: "Answer", svg: SVG }, verdict: { class: "read", action: "allow" } });
		expect(item.output).toBe("The user now sees “Answer” in the chat. Do not repeat its source.");
		client.close();
	});

	it("says why a drawing is refused", async () => {
		await ask(app, show({ svg: '<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>' }));
		expect(await last(app.runtime.rootId as number)).toMatchObject({ isError: true, text: expect.stringMatching(/Not shown: <script> is not allowed/) });
	});

	it("is offered to a member's and a household chat, not to a voice chat", async () => {
		const create = async (source: string, visibility: "private" | "household") =>
			(await app.runtime.createConversation({ kind: "chat", source, owner: { userId: 999, role: "member", canAutomations: false, visibility } })).id as number;
		expect(await offered(await create("owner", "private"))).toContain("show");
		expect(await offered(await create("owner", "household"))).toContain("show");
		const voice = await create("assist", "private");
		expect(await offered(voice)).not.toContain("show");
		await app.runtime.syncConversationTools(String(voice));
		expect(await offered(voice)).not.toContain("show");
		// A satellite's chat has no owner at all.
		const satellite = (await app.runtime.createConversation({ kind: "chat", source: "assist", memberTools: true })).id as number;
		expect(await offered(satellite)).not.toContain("show");
	});

	it("refuses in a run nobody watches (read-only sub-agents run as one)", async () => {
		const id = (await app.runtime.createConversation({ kind: "subagent" })).id as number;
		await ask(app, show({ svg: SVG }), id);
		expect(await last(id)).toMatchObject({ isError: true, text: expect.stringContaining("Nobody watches this run") });
	});
});
