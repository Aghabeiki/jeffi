import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Item, ServerFrame, ToolResultItem } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc, type SubmissionId } from "@earendil-works/pi-durable";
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

describe("durability", () => {
	it("a pending approval survives a restart and approving it completes the run", async () => {
		dir = await tempDir();
		const guard = createScriptedGuard((input) =>
			input.tool === "bash" ? { action: "ask", class: "write", rule: "test.ask", reason: "needs approval" } : { action: "allow", class: "read", rule: "t", reason: "ok" },
		);
		const faux = fauxModels();
		faux.faux.setResponses([toolCall("bash", { host: "lab", command: "echo ran >> marker; cat marker" }, "c1"), answer("all done")]);
		app = await boot({ dataDir: dir, guard, faux });
		let client = await TestClient.connect(app.url);
		clients.push(client);
		const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
		const root = hello.rootConversationId;
		const submitted = await client.request({ type: "submit", conversationId: root, text: "run it", requestId: "r1" });
		const submissionId = (submitted.ok && (submitted.data as { submissionId: string }).submissionId) as string;
		const before = await client.next<Extract<ServerFrame, { type: "approvals" }>>((f) => f.type === "approvals" && f.approvals.length === 1);
		const pending = before.approvals[0]!;

		// Stop the whole daemon while the call is parked.
		client.close();
		await app.close();
		app = undefined;

		app = await boot({ dataDir: dir, guard, faux });
		// Rediscovered from durable state (task memos), not memory.
		const listed = await waitFor(() => app!.runtime.approvals.list()[0], 10_000, "rediscovered approval");
		expect(listed).toEqual(pending);
		client = await TestClient.connect(app.url);
		clients.push(client);
		const hello2 = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
		expect(hello2.conversations.find((c) => c.id === root)?.status).toBe("waiting_approval");
		const frame = await client.next<Extract<ServerFrame, { type: "approvals" }>>((f) => f.type === "approvals" && f.approvals.length === 1);
		expect(frame.approvals[0]).toEqual(pending);
		await client.request({ type: "subscribe", conversationId: root });
		expect((await client.request({ type: "approve", approvalId: pending.id, decision: "allow_once" })).ok).toBe(true);

		const submission = await app.runtime.harness.submission(Number(submissionId) as SubmissionId, BACKGROUND_CONTEXT);
		expect((await submission!.wait(BACKGROUND_CONTEXT)).status).toBe("done");
		await waitFor(() => itemsOf(client, root).some((i) => i.type === "assistant" && i.text === "all done"), 10_000, "answer");
		const result = itemsOf(client, root).find((i): i is ToolResultItem => i.type === "tool_result");
		expect(result).toMatchObject({ isError: false, exitCode: 0, output: "ran\n", approval: { decision: "allow_once" } });
		expect(readFileSync(join(dir, "hosts", "lab", "marker"), "utf8")).toBe("ran\n");
	});

	it("bash cut off by a restart yields `interrupted` and is not run again", async () => {
		dir = await tempDir();
		const guard = createScriptedGuard();
		const faux = fauxModels();
		faux.faux.setResponses([toolCall("bash", { host: "lab", command: "echo started >> runs; echo started; sleep 30" }, "c1"), answer("I will verify state first.")]);
		app = await boot({ dataDir: dir, guard, faux });
		const root = app.runtime.rootId;
		const conversation = (await app.runtime.conversation(root))!;
		const submission = await conversation.submit({ type: "input", content: "go", requestId: "r1" }, BACKGROUND_CONTEXT);
		await waitFor(async () => {
			const live = await app!.runtime.harness.snapshot(LiveDoc, root, BACKGROUND_CONTEXT);
			return live?.tools?.[0]?.output?.includes("started");
		}, 10_000, "bash output");
		await app.close();
		app = undefined;

		app = await boot({ dataDir: dir, guard, faux });
		const again = await app.runtime.harness.submission(submission.id, BACKGROUND_CONTEXT);
		expect((await again!.wait(BACKGROUND_CONTEXT)).status).toBe("done");
		const client = await TestClient.connect(app.url);
		clients.push(client);
		await client.next((f) => f.type === "hello");
		await client.request({ type: "subscribe", conversationId: String(root) });
		const result = await waitFor(() => itemsOf(client, String(root)).find((i): i is ToolResultItem => i.type === "tool_result"), 10_000, "result");
		expect(result).toMatchObject({ isError: true, diagnostic: "interrupted", host: "lab", name: "bash" });
		expect(result.output).toContain("started");
		// Not re-run after the restart.
		expect(readFileSync(join(dir, "hosts", "lab", "runs"), "utf8")).toBe("started\n");
	}, 30_000);
});
