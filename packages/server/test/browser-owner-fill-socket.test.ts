/**
 * "Fill from vault" over one real WebSocket (a real ApiServer): the owner's answer to the card arrives on the SAME socket as
 * the request, and the server handles a socket's frames in order. So `browser_fill` must ack at once and the fill run on
 * in the background; if the ack waited for the answer, the `approve` frame would queue behind it and both would hang.
 */
import type { ServerFrame } from "@jeffi/shared/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createScriptedGuard } from "./fallback-guard.ts";
import type { App } from "../src/app.ts";
import { fillLoginForm, locateLoginForm, type LoginForm } from "../src/browser/fill.ts";
import { OwnerFills, type OwnerFillSession } from "../src/browser/owner-fill.ts";
import { boot, fauxModels, removeDir, TestClient, tempDir, waitFor } from "./helpers.ts";

vi.mock("../src/browser/fill.ts", async (original) => ({ ...(await original<typeof import("../src/browser/fill.ts")>()), locateLoginForm: vi.fn(), fillLoginForm: vi.fn() }));

let app: App | undefined;
let dir: string | undefined;
let client: TestClient | undefined;
afterEach(async () => {
	client?.close();
	await app?.close();
	app = undefined;
	if (dir !== undefined) await removeDir(dir);
	dir = undefined;
});

describe("browser_fill and approve on one socket", () => {
	it("acks the request at once, then the approve on the same socket, and the fill completes with its result in the state", async () => {
		dir = await tempDir();
		app = await boot({ dataDir: dir, guard: createScriptedGuard(() => ({ action: "allow", class: "read", rule: "t", reason: "ok" })), faux: fauxModels() });
		client = await TestClient.connect(app.url);
		const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
		const conversationId = hello.rootConversationId;

		const origin = "https://app.example.com";
		vi.mocked(locateLoginForm).mockResolvedValue({ origin, codeOnly: false } as LoginForm);
		vi.mocked(fillLoginForm).mockResolvedValue({ text: "filled", origin, filled: ["username", "password"] });
		let changes = 0;
		const vault = { unlocked: true, loginCandidates: async () => [{ id: "a", itemName: "A", label: "me@mail", username: "me@mail", hasTotp: false }], login: async () => Promise.reject(new Error("unused")), mask: { add: () => undefined } };
		const fills = new OwnerFills({ deps: () => ({ vault, prompts: app!.runtime.approvals.live }) as never, onChange: () => changes++ });
		const session = { conversationId, origin: () => origin, stopped: false } as unknown as OwnerFillSession;
		app.runtime.browser.fill = (id) => fills.start({ ...session, conversationId: id });

		const asked = await client.request({ type: "browser_fill", conversationId });
		expect(asked).toMatchObject({ ok: true, data: { outcome: "asked" } });
		expect(fills.state(conversationId)).toBe("approval");

		const card = await client.next<Extract<ServerFrame, { type: "approvals" }>>((f) => f.type === "approvals" && f.approvals.some((a) => a.vault?.action === "login"));
		const approvalId = card.approvals.find((a) => a.vault?.action === "login")!.id;
		expect(await client.request({ type: "approve", approvalId, decision: "allow_once" })).toMatchObject({ ok: true });

		await waitFor(() => fills.result(conversationId), 5_000, "fill result");
		expect(fills.result(conversationId)).toEqual({ outcome: "filled", text: "Filled username + password for app.example.com." });
		expect(vi.mocked(fillLoginForm)).toHaveBeenCalledOnce();
		expect(changes).toBeGreaterThan(0);
	});

	it("an approve on a socket is acked at once while a slow frame still holds the socket's queue", async () => {
		dir = await tempDir();
		app = await boot({ dataDir: dir, guard: createScriptedGuard(() => ({ action: "allow", class: "read", rule: "t", reason: "ok" })), faux: fauxModels() });
		client = await TestClient.connect(app.url);
		const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
		const conversationId = hello.rootConversationId;
		const origin = "https://app.example.com";
		vi.mocked(locateLoginForm).mockResolvedValue({ origin, codeOnly: false } as LoginForm);
		vi.mocked(fillLoginForm).mockResolvedValue({ text: "filled", origin, filled: ["password"] });
		const vault = { unlocked: true, loginCandidates: async () => [{ id: "a", itemName: "A", label: "me", hasTotp: false }], login: async () => Promise.reject(new Error("unused")), mask: { add: () => undefined } };
		const fills = new OwnerFills({ deps: () => ({ vault, prompts: app!.runtime.approvals.live }) as never, onChange: () => undefined });
		app.runtime.browser.fill = (id) => fills.start({ conversationId: id, origin: () => origin, stopped: false } as unknown as OwnerFillSession);
		let release!: () => void;
		app.runtime.browser.stop = () => new Promise<boolean>((resolve) => (release = () => resolve(true)));

		await client.request({ type: "browser_fill", conversationId });
		const card = await client.next<Extract<ServerFrame, { type: "approvals" }>>((f) => f.type === "approvals" && f.approvals.some((a) => a.vault?.action === "login"));
		const approvalId = card.approvals.find((a) => a.vault?.action === "login")!.id;
		// A slow frame on the same socket: its ack is not sent until released.
		const slow = client.request({ type: "browser_stop", conversationId });
		await new Promise((resolve) => setTimeout(resolve, 50));
		const answered = await Promise.race([client.request({ type: "approve", approvalId, decision: "allow_once" }), new Promise((resolve) => setTimeout(() => resolve("blocked"), 3_000))]);
		expect(answered).toMatchObject({ ok: true });
		release();
		await slow;
	});

	it("Stop and vault_unlock are answered while a slow frame still holds the socket's queue", async () => {
		dir = await tempDir();
		app = await boot({ dataDir: dir, guard: createScriptedGuard(() => ({ action: "allow", class: "read", rule: "t", reason: "ok" })), faux: fauxModels() });
		client = await TestClient.connect(app.url);
		const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
		const conversationId = hello.rootConversationId;
		let release!: () => void;
		app.runtime.browser.stop = () => new Promise<boolean>((resolve) => (release = () => resolve(true)));
		const slow = client.request({ type: "browser_stop", conversationId });
		await new Promise((resolve) => setTimeout(resolve, 50));
		const answered = (frame: Parameters<TestClient["request"]>[0]) => Promise.race([client!.request(frame), new Promise((resolve) => setTimeout(() => resolve("blocked"), 1_500))]);
		expect(await answered({ type: "abort", conversationId })).toMatchObject({ ok: true });
		expect(await answered({ type: "vault_unlock", password: "x" })).toMatchObject({ ok: false });
		release();
		await slow;
	});
});
