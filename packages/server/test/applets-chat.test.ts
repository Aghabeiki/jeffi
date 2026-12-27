/** Applets written in chat, in the running daemon: who has the tools, and one applet from the chat to its run. */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AppletDetail, Item } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vitest";
import { submitInput } from "../src/api/frames.ts";
import { CallIndex, entriesToItems } from "../src/api/mapping.ts";
import { parseContent } from "../src/applets/model.ts";
import { AppletStore } from "../src/applets/store.ts";
import type { App } from "../src/app.ts";
import { HA_SECTION, HA_TOKEN_SECRET } from "../src/ha/settings.ts";
import { BUILTIN_SKILLS_DIR, RUNBOOKS_SECTION } from "../src/memory/skills.ts";
import { content } from "./applets-service-rig.ts";
import { realGuard } from "./brain-helpers.ts";
import { MockHa, TOKEN } from "./ha-client-helpers.ts";
import { parseMcpConfig } from "./mcp-config-fixture.ts";
import type { BrainOverrides } from "../src/agents/brain.ts";
import { answer, boot, type Faux, fauxModels, removeDir, sessionCookie, TestClient, tempDir, toolCall, waitFor } from "./helpers.ts";

const TOOLS = ["applet_draft", "applet_edit", "applet_try", "applet_list", "applet_read", "applet_runs"];
const ADMIN = { userId: 1, admin: true, wholeHome: true };

let app: App | undefined;
let dir: string | undefined;
let client: TestClient | undefined;
let home: MockHa | undefined;

afterEach(async () => {
	client?.close();
	await app?.close();
	home?.close();
	if (dir !== undefined) await removeDir(dir);
	app = dir = client = home = undefined;
});

async function start(options: { brain?: BrainOverrides; policy?: Record<string, unknown> } = {}) {
	dir = await tempDir("jeffi-applets-chat-");
	const faux: Faux = fauxModels();
	app = await boot({ dataDir: dir, guard: realGuard(dir, options.policy), faux, ...(options.brain === undefined ? {} : { brain: options.brain }) });
	await sessionCookie(app.url);
	return { app, faux };
}

/** One message in `chat`: the model makes `calls`, then answers. What it was offered and what the calls answered. */
async function ask(a: App, faux: Faux, chat: Conversation, userId: number, calls: [string, Record<string, unknown>][]) {
	const offered = new Set<string>();
	const results: { tool: string; text: string; isError: boolean }[] = [];
	let prompt = "";
	let done = false;
	const id = `call-${Math.random()}`;
	const step =
		(at: number): FauxResponseFactory =>
		(context) => {
			for (const tool of getCurrentTools(context.messages)) offered.add(tool.name);
			prompt = getCurrentSystemPrompt(context.messages) ?? "";
			const answered = context.messages.find((m) => m.role === "toolResult" && m.toolCallId === `${id}-${at - 1}`);
			if (answered?.role === "toolResult") results.push({ tool: answered.toolName, text: answered.content.map((c) => (c.type === "text" ? c.text : "")).join(""), isError: answered.isError });
			const call = calls[at];
			if (call !== undefined) return toolCall(call[0], call[1], `${id}-${at}`);
			done = true;
			return answer("done");
		};
	faux.faux.setResponses(Array.from({ length: calls.length + 1 }, (_, at) => step(at)));
	await submitInput(a.runtime, chat, { text: "about applets", requestId: `r-${Math.random()}` }, userId);
	await waitFor(() => done, 20_000, "the answer");
	await waitFor(async () => ((await chat.entries({ order: "descending" }, 1, undefined, BACKGROUND_CONTEXT)).items[0]?.kind === "pi.assistant"), 20_000, "the stored answer");
	return { offered, results, prompt };
}

const owned = (a: App, userId: number, role: "admin" | "member", visibility: "private" | "household", source?: string) =>
	a.runtime.createConversation({ kind: "chat", title: "", ...(source === undefined ? {} : { source }), owner: { userId, role, canAutomations: false, visibility } });

const SEARCH: [string, Record<string, unknown>] = ["tool_search", { query: "applet draft edit try list read runs", limit: 10 }];

describe("who has the applet tools", () => {
	it("an admin's private chat and Main do, with the two lines that say so", async () => {
		const { app: a, faux } = await start();
		const main = (await a.runtime.harness.conversation(a.runtime.rootId as ConversationId, BACKGROUND_CONTEXT))!;
		for (const [chat, name, id] of [[await owned(a, ADMIN.userId, "admin", "private"), "Private", 1], [main, "Main", 2]] as const) {
			const { offered, results, prompt } = await ask(a, faux, chat, ADMIN.userId, [SEARCH, ["applet_draft", content({ name })], ["applet_try", { id, runs: [{}] }], ["applet_list", {}]]);
			expect([...offered]).toEqual(expect.arrayContaining(TOOLS));
			expect(results.map((r) => [r.tool, r.isError])).toEqual([["tool_search", false], ["applet_draft", false], ["applet_try", false], ["applet_list", false]]);
			expect(prompt).toContain("connect an app or web API to Home Assistant (no host or vault needed; keys go in Settings → Applet secrets, never in chat)");
			expect(prompt).toContain("load the write-applets runbook first (tool_search, skill_read), then draft");
			expect(prompt).toContain("Connect an app or web API to Home Assistant, or write any other applet");
		}
		expect(a.runtime.applets.list(ADMIN)).toHaveLength(2);
	});

	it("a household chat, a voice chat and a member's chat do not, also by name", async () => {
		const { app: a, faux } = await start();
		const sam = a.runtime.auth.upsertHaUser({ haUserId: "ha-sam", username: "sam", displayName: "Sam", isHaAdmin: false });
		const chats = [
			[await owned(a, ADMIN.userId, "admin", "household"), ADMIN.userId],
			[await owned(a, ADMIN.userId, "admin", "private", "assist"), ADMIN.userId],
			[await owned(a, sam.userId, "member", "private"), sam.userId],
		] as const;
		for (const [chat, userId] of chats) {
			const { offered, results, prompt } = await ask(a, faux, chat, userId, TOOLS.map((name) => [name, name === "applet_draft" ? content() : { id: 1 }]));
			expect([...offered].filter((name) => name.startsWith("applet_"))).toEqual([]);
			expect(results.map((r) => r.isError)).toEqual(TOOLS.map(() => true));
			expect(prompt).not.toContain("applet");
		}
		expect(a.runtime.applets.list(ADMIN)).toEqual([]);
	});
});

describe("from the chat to a run", () => {
	it("drafts, is approved and started over the socket, runs on its trigger, and the chat reads the run", async () => {
		const { app: a, faux } = await start();
		home = new MockHa();
		const host = await home.listen();
		a.runtime.settings.secrets.set(HA_TOKEN_SECRET, TOKEN);
		a.runtime.settings.save(HA_SECTION, { mode: "external", url: `http://${host}` });
		await a.runtime.ha.reconfigure();

		const chat = await owned(a, ADMIN.userId, "admin", "private");
		const draft = content({ triggers: [{ kind: "event", event: "bins_out" }] }, "return 'bins are ' + ctx.trigger.data.colour");
		const drafted = await ask(a, faux, chat, ADMIN.userId, [SEARCH, ["applet_draft", draft], ["applet_list", {}]]);
		expect(drafted.results.at(-1)!.text).toMatch(/Home Assistant's notify services:\n<untrusted source="home-assistant:notify-services">\n\["notify.mobile_app_pixel","notify.notify"\]/);

		// The draft card of the web step is drawn from this.
		const entries = (await chat.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT)).items;
		const cards = entriesToItems(entries, new CallIndex(), a.runtime.guard).flatMap((i: Item) => (i.type === "tool_result" && i.info?.applet !== undefined ? [i.info.applet] : []));
		expect(cards).toEqual([{ id: 1, version: 1, revision: 1 }]);

		client = await TestClient.connect(a.url);
		const request = async (frame: Parameters<TestClient["request"]>[0]) => {
			const ack = await client!.request(frame);
			expect([frame.type, ack.ok, ack.ok ? "" : ack.error]).toEqual([frame.type, true, ""]);
			return ack.ok ? ack.data : undefined;
		};
		const detail = (await request({ type: "applet_read", id: 1 })) as unknown as AppletDetail;
		await request({ type: "applet_approve", id: 1, revision: 1, hash: detail.versions[0]!.hash });
		await request({ type: "applet_start", id: 1, version: 1 });

		await waitFor(() => [...(home!.subscriptions.values())].some((types) => [...types.values()].includes("bins_out")), 5_000, "the subscription");
		home.emit({ event_type: "bins_out", data: { colour: "green" } });
		await waitFor(() => a.runtime.applets.runs(1, ADMIN).runs.find((r) => r.ok !== undefined), 5_000, "the run");

		const { results } = await ask(a, faux, chat, ADMIN.userId, [["applet_runs", { id: 1 }]]);
		expect(results[0]).toMatchObject({ tool: "applet_runs", isError: false });
		expect(results[0]!.text).toContain('"trigger":"event"');
		expect(results[0]!.text).toContain("bins are green");
	});
});

const GUIDE_FILES = ["examples/family-budget.md", "examples/daycare.md", "examples/morning-brief.md"];
const guide = (file: string) => readFileSync(join(BUILTIN_SKILLS_DIR, "write-applets", file), "utf8");
const readGuide = (file?: string): [string, Record<string, unknown>] => ["skill_read", { name: "write-applets", ...(file === undefined ? {} : { file }) }];
const MCP_SERVER = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mcp-test-server.mjs");
/** Code that name-based redaction changes. */
const NAMED = 'await later("3m", { key: "turn_off" }); const token = "city_api_key"';

describe("what the model reads of Jeffi's own code", () => {
	it("is the built-in guide and the saved applet as written, while the app still shows them redacted", async () => {
		const { app: a, faux } = await start();
		const chat = await owned(a, ADMIN.userId, "admin", "private");
		const settings = { followUps: [{ key: "turn_off", name: "Off" }], secrets: ["city_api_key"] };
		const body = `${NAMED};\nreturn "password=" + token;`;
		const personal = 'return { token: person.name, key: shared };';
		const draft = content(settings, body, personal);
		const { results } = await ask(a, faux, chat, ADMIN.userId, [
			["tool_search", { query: "skill_read applet draft read" }],
			readGuide(),
			...GUIDE_FILES.map((file) => readGuide(file)),
			["applet_draft", draft],
			["applet_read", { id: 1 }],
		]);
		const [, main, ...rest] = results;
		expect(main!.text).toBe(`${guide("SKILL.md")}\n\n(Other files in this skill: ${[...GUIDE_FILES].sort().join(", ")})`);
		expect(rest.slice(0, 3).map((r) => r.text)).toEqual(GUIDE_FILES.map(guide));

		const read = rest.at(-1)!.text;
		expect(read).toContain(`settings: ${JSON.stringify(parseContent(draft).settings)}`);
		expect(read).toContain(`run:\n\`\`\`js\n${body}\n\`\`\``);
		expect(read).toContain(`forPerson:\n\`\`\`js\n${personal}\n\`\`\``);

		// What people see of the same results keeps the full redaction.
		const entries = (await chat.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT)).items;
		const shown = entriesToItems(entries, new CallIndex(), a.runtime.guard).flatMap((i: Item) => (i.type === "tool_result" ? [i] : []));
		for (const tool of ["skill_read", "applet_read"]) expect(shown.findLast((i) => i.name === tool)!.output).toContain("[REDACTED]");
		expect(shown.findLast((i) => i.name === "applet_read")!.output).not.toContain('key: "turn_off"');
	});

	it("reads why a draft is refused, with nothing of the reason redacted", async () => {
		const { app: a, faux } = await start();
		const chat = await owned(a, ADMIN.userId, "admin", "private");
		const fields = { personalFields: [{ type: "text", key: "station", name: "Station" }] };
		const drafts = [
			{ ...content(), run: 'const key = secrets.get("city_api_key")' },
			{ ...content(fields), forPerson: "return person.fields.apiKey" },
			{ ...content(), run: "return [REDACTED]" },
		];
		const { results } = await ask(a, faux, chat, ADMIN.userId, [["tool_search", { query: "applet draft" }], ...drafts.map((d): [string, Record<string, unknown>] => ["applet_draft", d])]);
		const reasons = [
			'run, line 1: "=" takes the promise of secrets.get("city_api_key"), not its value. Write "await secrets.get("city_api_key")" there.',
			'forPerson, line 1: person.fields has no "apiKey" (personalFields declares: station). Use a declared name, or add the field to personalFields.',
			"run, line 1: it holds [REDACTED], which is how hidden text looks and not code. Write the real value there.",
		];
		for (const [at, reason] of reasons.entries()) expect(results[at + 1]!.text).toContain(reason);
		expect(a.runtime.applets.list(ADMIN)).toEqual([]);
	});

	it("still hides saved secrets, vault values and keys, and redacts everything else in full", async () => {
		const { app: a, faux } = await start({
			brain: { mcp: parseMcpConfig({ servers: { test: { command: process.execPath, args: [MCP_SERVER] } } }, "test servers") },
			policy: { tools: { mcp__test__echo: "read" } },
		});
		await a.runtime.brain.mcp.ready();
		const chat = await owned(a, ADMIN.userId, "admin", "private");
		const search: [string, Record<string, unknown>] = ["tool_search", { query: "skill_read applet draft read runs mcp__test__echo" }];
		await ask(a, faux, chat, ADMIN.userId, [search, ["applet_draft", content()]]);

		// Saved after the draft was written: the draft check would have refused them.
		const token = `ghp_${"a1".repeat(12)}`;
		const body = `${NAMED};\nawait store.set("password=open-sesame-1", 1);\n// saved-secret-7731 vault-value-5512 ${token} https://me:hunter22@example.com/x\nreturn ${JSON.stringify(NAMED)};`;
		const parsed = parseContent(content({ followUps: [{ key: "turn_off", name: "Off" }] }, body));
		new AppletStore(a.runtime.settings.db).putDraft(1, { ...parsed, version: 1, revision: 2, hash: "h" });
		// The first two also stand in the guide and in an example.
		a.runtime.settings.secrets.set("applets/in_code", "saved-secret-7731");
		a.runtime.settings.secrets.set("applets/in_guide", "Writing applets");
		a.runtime.vaultRuntime.mask.add(["vault-value-5512", "sendMessages"]);

		const code = await ask(a, faux, chat, ADMIN.userId, [search, ["applet_read", { id: 1 }], readGuide(), readGuide("examples/daycare.md")]);
		const [, read, main, daycare] = code.results.map((r) => r.text);
		expect(read).toContain(NAMED);
		for (const hidden of ["saved-secret-7731", "vault-value-5512", token, "hunter22"]) expect(read).not.toContain(hidden);
		expect(read).toContain("// *** *** ghp_[REDACTED] https://me:[REDACTED]@example.com/x");
		expect(main).toContain("# ***");
		expect(daycare).toContain('await step("Messages", ***);');
		expect(daycare).not.toContain("sendMessages");

		a.runtime.applets.approve(1, { revision: 2, hash: "h" });
		a.runtime.applets.start(1, 1);
		a.runtime.applets.trigger(1, "event");
		await waitFor(() => a.runtime.applets.runs(1, ADMIN).runs.find((r) => r.ok !== undefined), 5_000, "the run");
		a.runtime.settings.save(RUNBOOKS_SECTION, { runbooks: [{ name: "write-applets", description: "Mine.", body: NAMED, updatedAt: 0 }] });

		const full = await ask(a, faux, chat, ADMIN.userId, [search, ["applet_read", { id: 1 }], ["applet_runs", { id: 1 }], readGuide(), ["mcp__test__echo", { text: NAMED }]]);
		const [, state, runs, runbook, echo] = full.results.map((r) => r.text);
		// The same answer: the code as written, a secret in a store entry's name redacted.
		expect(state).toContain(NAMED);
		expect(state!.slice(state!.indexOf("applet-store-keys"))).toContain('"name":"password=[REDACTED]"');
		for (const other of [runs, runbook, echo]) {
			expect(other).toContain("key: [REDACTED]");
			expect(other).not.toContain('key: "turn_off"');
		}
	});
});
