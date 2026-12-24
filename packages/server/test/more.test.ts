import type { Item, ServerFrame, ToolResultItem } from "@jeffi/shared/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { createScriptedGuard } from "./fallback-guard.ts";
import type { App } from "../src/app.ts";
import { answer, boot, fauxModels, removeDir, TestClient, tempDir, toolCall, waitFor } from "./helpers.ts";

let app: App | undefined;
let dir: string | undefined;
const clients: TestClient[] = [];

afterEach(async () => {
	for (const client of clients.splice(0)) client.close();
	await app?.close();
	app = undefined;
	if (dir !== undefined) await removeDir(dir);
	dir = undefined;
});

function itemsOf(client: TestClient, conversationId: string): Item[] {
	const byId = new Map<string, Item>();
	for (const frame of client.frames) {
		if ((frame.type === "snapshot" || frame.type === "items") && frame.conversationId === conversationId) {
			for (const item of frame.items) byId.set(item.id, item);
		}
	}
	return [...byId.values()].sort((a, b) => Number(a.id) - Number(b.id));
}

function lastLive(client: TestClient): Extract<ServerFrame, { type: "live" }>["live"] | undefined {
	for (let i = client.frames.length - 1; i >= 0; i--) {
		const frame = client.frames[i]!;
		if (frame.type === "live") return frame.live;
		if (frame.type === "snapshot") return frame.live;
	}
	return undefined;
}

describe("models", () => {
	it("a model that is not available boots as not ready and submissions fail no_model", async () => {
		{
			dir = await tempDir();
			const faux = fauxModels();
			faux.setup = { ...faux.setup, ref: { provider: "faux", modelId: "not-a-model" } };
			app = await boot({ dataDir: dir, guard: createScriptedGuard(), faux });
			const client = await TestClient.connect(app.url);
			clients.push(client);
			const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
			expect(hello.agent.modelReady).toBe(false);
			const ack = await client.request({ type: "submit", conversationId: hello.rootConversationId, text: "hi", requestId: "x" });
			expect(ack).toMatchObject({ ok: false, error: "no_model" });
		}
	});
});

describe("busy conversations", () => {
	it("queues a follow-up, withdraws it, and aborts the running tool", async () => {
		dir = await tempDir();
		const faux = fauxModels();
		faux.faux.setResponses([toolCall("bash", { host: "lab", command: "echo begin; sleep 20" }, "c1"), answer("unused")]);
		app = await boot({ dataDir: dir, guard: createScriptedGuard(), faux });
		const client = await TestClient.connect(app.url);
		clients.push(client);
		const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
		const root = hello.rootConversationId;
		await client.request({ type: "subscribe", conversationId: root });
		await client.request({ type: "submit", conversationId: root, text: "start", requestId: "a" });
		await client.next((f) => f.type === "live" && f.live.tools.some((t) => t.callId === "c1" && t.state === "running" && t.output.includes("begin")));
		expect(lastLive(client)?.status).toBe("running");

		const queued = await client.request({ type: "submit", conversationId: root, text: "and then this", requestId: "b", mode: "follow_up" });
		const queuedId = (queued.ok && (queued.data as { submissionId: string }).submissionId) as string;
		await client.next((f) => f.type === "live" && f.live.queue.some((q) => q.id === queuedId && q.mode === "follow_up" && q.text === "and then this"));
		expect((await client.request({ type: "withdraw", conversationId: root, queuedId })).ok).toBe(true);
		await client.next((f) => f.type === "live" && f.live.queue.length === 0);

		expect((await client.request({ type: "abort", conversationId: root })).ok).toBe(true);
		await waitFor(() => lastLive(client)?.status === "idle", 10_000, "idle after abort");
		const result = await waitFor(() => itemsOf(client, root).find((i): i is ToolResultItem => i.type === "tool_result"), 10_000, "aborted result");
		expect(result).toMatchObject({ isError: true, diagnostic: "aborted" });
		expect(itemsOf(client, root).filter((i) => i.type === "user")).toHaveLength(1);
	}, 30_000);
});

describe("load_earlier", () => {
	it("returns older items in ascending order", async () => {
		dir = await tempDir();
		const faux = fauxModels();
		faux.faux.setResponses([answer("one"), answer("two"), answer("three")]);
		app = await boot({ dataDir: dir, guard: createScriptedGuard(), faux });
		const writer = await TestClient.connect(app.url);
		clients.push(writer);
		const hello = await writer.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
		const root = hello.rootConversationId;
		await writer.request({ type: "subscribe", conversationId: root });
		for (const [i, text] of ["a", "b", "c"].entries()) {
			await writer.request({ type: "submit", conversationId: root, text, requestId: text });
			await waitFor(() => itemsOf(writer, root).filter((it) => it.type === "assistant").length === i + 1, 10_000, `answer ${i}`);
		}
		const all = itemsOf(writer, root);
		expect(all.map((i) => (i.type === "user" || i.type === "assistant" ? i.text : i.type))).toEqual(["a", "one", "b", "two", "c", "three"]);
		const pivot = all[4]!; // user "c"
		const reqId = await writer.request({ type: "load_earlier", conversationId: root, beforeId: pivot.id, limit: 10 });
		expect(reqId.ok).toBe(true);
		const earlier = await writer.next<Extract<ServerFrame, { type: "earlier" }>>((f) => f.type === "earlier");
		expect(earlier.items.map((i) => (i.type === "user" || i.type === "assistant" ? i.text : i.type))).toEqual(["a", "one", "b", "two"]);
		expect(earlier.items.every((i) => Number(i.id) < Number(pivot.id))).toBe(true);
		expect(earlier.hasEarlier).toBe(false);
	});
});
