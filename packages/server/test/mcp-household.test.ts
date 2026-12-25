/**
 * "Available in household chats" (Settings → MCP servers) on a running daemon: a stdio server is reachable from old and
 * new household chats while an admin has it open, and from nowhere else; the switch travels with the settings file.
 */
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { UserRole } from "@jeffi/shared/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { submitInput } from "../src/api/frames.ts";
import { buildExport, importSettings } from "../src/api/export-api.ts";
import type { App } from "../src/app.ts";
import { loadGuard } from "../src/config/guard.ts";
import { handleMcpFrame, mcpView } from "../src/mcp/api.ts";
import { answer, boot, fauxModels, removeDir, tempDir, testConfig, toolCall, waitFor } from "./helpers.ts";

type Chat = Awaited<ReturnType<App["runtime"]["createConversation"]>>;

let app: App;
let dir: string;
let faux: ReturnType<typeof fauxModels>;
let admin: { userId: number };
let member: { userId: number };
let tablet: { userId: number };
let oldChat: Chat;

const TOOL = "mcp__lab__echo";

const chatOf = (userId: number, role: UserRole, visibility: "private" | "household") =>
	app.runtime.createConversation({ kind: "chat", title: visibility, owner: { userId, role, canAutomations: false, visibility } });

/** Whether the chat's model can reach the tool: loaded, or behind `tool_search`. */
const offers = async (chat: Chat) => {
	const agent = await chat.agent(BACKGROUND_CONTEXT);
	return [...agent.tools, ...agent.deferred].some((t) => t.name === TOOL);
};

const flip = (enabled: boolean, role: UserRole = "admin") =>
	handleMcpFrame(app.runtime, { type: "mcp_enable", name: "lab", enabled, for: "household" }, () => undefined, { userId: admin.userId, role });

/** The next message of a person: the model searches for the server's tool and then calls it; returns the call's result. */
async function ask(chat: Chat, userId: number, id: string) {
	faux.faux.setResponses([toolCall("tool_search", { query: "echo" }, `search-${id}`), toolCall(TOOL, { text: `marker-${id}` }, id), answer("done")]);
	await submitInput(app.runtime, chat, { text: "use the echo service", requestId: `r-${id}` }, userId);
	return await waitFor(async () => {
		const entries = (await chat.entries({}, 200, undefined, BACKGROUND_CONTEXT)).items;
		if (!entries.some((e) => e.kind === "pi.assistant" && JSON.stringify(e.model).includes("done") && JSON.stringify(entries).includes(id))) return undefined;
		const result = entries.flatMap((e) => e.model ?? []).find((m) => m.role === "toolResult" && m.toolCallId === id);
		return result?.role === "toolResult" ? { isError: result.isError === true, text: JSON.stringify(result.content) } : undefined;
	}, 20_000, "the tool call to finish");
}

beforeAll(async () => {
	dir = await tempDir("jeffi-mcp-household-");
	faux = fauxModels();
	app = await boot({ dataDir: dir, guard: await loadGuard(testConfig(dir)), faux });
	const auth = app.runtime.auth;
	admin = auth.upsertHaUser({ haUserId: "ha-1", username: "alex", displayName: "Alex", isHaAdmin: true });
	member = auth.upsertHaUser({ haUserId: "ha-2", username: "robin", displayName: "Robin", isHaAdmin: false });
	tablet = auth.upsertHaUser({ haUserId: "ha-3", username: "tablet", displayName: "Tablet", isHaAdmin: false });
	auth.updateUserPolicy(tablet.userId, { role: "restricted" });
	await handleMcpFrame(
		app.runtime,
		{ type: "mcp_save", draft: { name: "lab", transport: "stdio", command: process.execPath, args: [join(import.meta.dirname, "fixtures", "mcp-test-server.mjs")], trust: "readonly-all" } },
		() => undefined,
		{ userId: admin.userId, role: "admin" },
	);
	await app.runtime.brain.mcp.serverReady("lab", 10_000);
	oldChat = await chatOf(member.userId, "member", "household");
}, 30_000);

afterAll(async () => {
	await app?.close();
	await removeDir(dir);
});

describe("available in household chats", () => {
	it("is off by default: not offered, and a model that calls the tool gets no result from the server", async () => {
		expect((await mcpView(app.runtime)).servers[0]).not.toHaveProperty("household");
		expect(await offers(oldChat)).toBe(false);
		const result = await ask(oldChat, member.userId, "off");
		expect(result.isError).toBe(true);
		expect(result.text).not.toContain("marker-off");
	});

	it("only an admin can change it", async () => {
		await expect(flip(true, "member")).rejects.toThrow("admin access required");
		expect(app.runtime.brain.mcp.isHouseholdTool(TOOL)).toBe(false);
	});

	it("switched on: the chat that existed uses it from the next message, over the same connection", async () => {
		await flip(true);
		// No reconnect: the tools are there at once.
		expect(app.runtime.brain.mcp.server("lab")?.status).toBe("connected");
		expect((await mcpView(app.runtime)).servers[0]?.household).toBe(true);
		const result = await ask(oldChat, member.userId, "on");
		expect(result).toMatchObject({ isError: false });
		expect(result.text).toContain("marker-on");
		expect(await offers(await chatOf(admin.userId, "admin", "household"))).toBe(true);
	});

	it("is not offered to a member's private chat, a restricted account or a voice satellite", async () => {
		expect(await offers(await chatOf(member.userId, "member", "private"))).toBe(false);
		expect(await offers(await chatOf(tablet.userId, "restricted", "private"))).toBe(false);
		expect(await offers(await app.runtime.createConversation({ kind: "chat", title: "Voice", source: "assist", memberTools: true }))).toBe(false);
	});

	it("switched off again: the tool is gone from the next message and the call is refused", async () => {
		await flip(false);
		const result = await ask(oldChat, member.userId, "again");
		expect(result.isError).toBe(true);
		expect(result.text).not.toContain("marker-again");
		expect(await offers(oldChat)).toBe(false);
	});

	it("travels with the settings file, and a file without it means off", async () => {
		await flip(true);
		const file = buildExport(app.runtime, "test");
		const servers = (document: typeof file) => (document.sections.mcp as { servers: { household?: boolean }[] }).servers;
		expect(servers(file)[0]?.household).toBe(true);
		const older = structuredClone(file);
		delete servers(older)[0]!.household;
		await importSettings(app.runtime, older, { dryRun: false });
		expect(app.runtime.brain.mcp.isHouseholdTool(TOOL)).toBe(false);
		await importSettings(app.runtime, file, { dryRun: false });
		expect(app.runtime.brain.mcpUi.get("lab")?.household).toBe(true);
		await app.runtime.brain.mcp.serverReady("lab", 10_000);
		expect(app.runtime.brain.mcp.isHouseholdTool(TOOL)).toBe(true);
	});
});
