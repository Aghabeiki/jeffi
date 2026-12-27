/** `runbook_save` through the real gate: asked with the whole text, saved on approval, nothing without it. */
import type { ServerFrame } from "@jeffi/shared/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../src/app.ts";
import { RUNBOOKS_SECTION } from "../src/memory/skills.ts";
import { bootBrain, children, connect, toolResults, waitFor } from "./brain-helpers.ts";
import { removeDir, tempDir, type TestClient } from "./helpers.ts";
import { saveRole, saveRunbook } from "./library-helpers.ts";

let app: App | undefined;
let client: TestClient | undefined;
let dir: string | undefined;
afterEach(async () => {
	client?.close();
	await app?.close();
	app = undefined;
	if (dir !== undefined) await removeDir(dir);
});

const BOOK = { name: "evening-check", description: "When the day ends.", body: "1. Look at the **doors**.\n2. Say what is open." };

async function boot() {
	dir = await tempDir("jeffi-runbook-save-");
	app = await bootBrain({ dataDir: dir });
	const connected = await connect(app);
	client = connected.client;
	return connected.root;
}

const ask = async (root: string, args: Record<string, unknown>) => {
	expect((await client!.request({ type: "submit", conversationId: root, text: `call runbook_save ${JSON.stringify(args)}`, requestId: `r-${Math.random()}` })).ok).toBe(true);
};
const card = async (root: string) => {
	await waitFor(() => app!.runtime.approvals.list(root).length > 0, 20_000, "approval");
	return app!.runtime.approvals.list(root)[0]!;
};
const results = async (root: string, count: number) => {
	await waitFor(async () => (await toolResults(app!, Number(root))).filter((r) => r.toolName === "runbook_save").length === count, 20_000, "result");
	return (await toolResults(app!, Number(root))).filter((r) => r.toolName === "runbook_save").at(-1)!;
};

describe("runbook_save through the gate", () => {
	it("asks with the whole text, saves it once approved and puts it in the index; a denied one saves nothing", async () => {
		const root = await boot();
		await ask(root, BOOK);
		const first = await card(root);
		expect(first).toMatchObject({
			tool: "runbook_save",
			summary: "New runbook evening-check",
			verdict: { action: "ask", class: "destructive", rule: "actor.runbook-save" },
			changes: [
				{ where: "Description", after: BOOK.description },
				{ where: "Text", after: BOOK.body },
			],
		});
		expect(first.grant).toBeUndefined();
		expect(first).not.toHaveProperty("seen");
		expect(app!.runtime.settings.revision(RUNBOOKS_SECTION)).toBe(0);
		expect((await client!.request({ type: "approve", approvalId: first.id, decision: "deny" })).ok).toBe(true);
		expect(await results(root, 1)).toMatchObject({ isError: true });
		expect(app!.runtime.brain.skills.custom()).toEqual([]);

		await ask(root, BOOK);
		const second = await card(root);
		expect((await client!.request({ type: "approve", approvalId: second.id, decision: "allow_once" })).ok).toBe(true);
		expect(await results(root, 2)).toMatchObject({ isError: false, text: "Saved the runbook evening-check (new)." });
		expect(app!.runtime.brain.skills.custom()).toMatchObject([BOOK]);
		expect(app!.runtime.brain.skills.index()).toContain("- evening-check: When the day ends.");
		await client!.next<Extract<ServerFrame, { type: "settings_view" }>>((f) => f.type === "settings_view" && f.view.section === "runbooks");
	});

	it("saves nothing over a runbook that changed while the card waited", async () => {
		const root = await boot();
		await ask(root, BOOK);
		const waiting = await card(root);
		saveRunbook(app!.runtime.settings, { ...BOOK, body: "Written in Settings meanwhile." });
		expect((await client!.request({ type: "approve", approvalId: waiting.id, decision: "allow_once" })).ok).toBe(true);
		expect((await results(root, 1)).text).toMatch(/changed while the approval waited/);
		expect(app!.runtime.brain.skills.custom()[0]!.body).toBe("Written in Settings meanwhile.");
	});

	it("never asks for a sub-agent, not even one whose role may do what the chat may", async () => {
		const root = await boot();
		saveRole(app!.runtime.settings, { name: "writer", description: "Writes.", tools: ["runbook_save"], access: "inherit", instructions: "Write." });
		const task = `call runbook_save ${JSON.stringify(BOOK)}`;
		expect((await client!.request({ type: "submit", conversationId: root, text: `call subagent ${JSON.stringify({ role: "writer", task })}`, requestId: "s1" })).ok).toBe(true);
		await waitFor(async () => (await toolResults(app!, Number(root))).some((r) => r.toolName === "subagent"), 20_000, "report");
		const [child] = await children(app!, Number(root));
		const [result] = await toolResults(app!, child!.id);
		expect(result).toMatchObject({ toolName: "runbook_save", isError: true });
		expect(result!.text).toMatch(/not available to a sub-agent/);
		expect(app!.runtime.brain.skills.custom()).toEqual([]);
	});

	it("does not ask about a change that the card would have to shorten", async () => {
		const root = await boot();
		// Under 16 KB, but each hidden character is written out on the card.
		saveRunbook(app!.runtime.settings, { ...BOOK, body: `x${"\u200b".repeat(3000)}` });
		await ask(root, BOOK);
		expect((await results(root, 1)).text).toMatch(/too long to show whole/);
		expect(app!.runtime.approvals.list(root)).toEqual([]);
	});
});
