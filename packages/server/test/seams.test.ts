/**
 * Where the parts meet: the model of a sub-agent (sub-agents, unattended runs), origin across sub-agents, the vault with
 * sub-agents and unattended runs, the "vault unlock needed" push, the guard label of every model-facing tool, the
 * secret files the guard protects, and the system prompt as one document.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ApprovalRequest, Item, ServerFrame, VaultStatus, RoleFields } from "@jeffi/shared/protocol";
import { createModels } from "@earendil-works/pi-ai/models";
import { type FauxResponseFactory, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vitest";
import { type App, startApp } from "../src/app.ts";
import type { HostConfig, LoadedConfig } from "../src/config/index.ts";
import { loadGuard, secretPaths } from "../src/config/guard.ts";
import type { Guard } from "../src/guard/types.ts";
import { ConversationMetaDoc } from "../src/harness/docs.ts";
import { scriptedStep } from "../src/harness/faux-script.ts";
import type { ModelSetup } from "../src/harness/models.ts";
import type { OutgoingNotification } from "../src/notify/notifier.ts";
import { FAKE_WEB_ACCESS_MCP, removeDir, TestClient, tempDir, testConfig, waitFor } from "./helpers.ts";
import { identityHosts, MASTER, seedState, vaultSeed, writeFakeVault } from "./vault-helpers.ts";
import { saveRole } from "./library-helpers.ts";

const HOSTS: HostConfig[] = [
	{ name: "lab", host: "lab.invalid", tier: "lab", tags: [] },
	{ name: "prod", host: "prod.invalid", tier: "prod", tags: [], identityFile: "/observer/key", vaultIdentity: "admin-key", privilegedUser: "admin" },
];

/** The scripted dev model under three ids, plus the system prompt of every request. */
function threeModels(): { setup: ModelSetup; prompts: string[] } {
	const prompts: string[] = [];
	const faux = fauxProvider({ provider: "faux", models: ["faux-1", "faux-2", "faux-3"].map((id) => ({ id, contextWindow: 64_000, maxTokens: 8_192, reasoning: true })), tokensPerSecond: 100_000 });
	const factory: FauxResponseFactory = (context) => {
		faux.appendResponses([factory]);
		const c = context as { systemPrompt?: string; messages: { role: string; content: unknown }[] };
		prompts.push(c.systemPrompt || JSON.stringify(c.messages.filter((m) => m.role === "system" || m.role === "developer").map((m) => m.content)));
		return scriptedStep(context.messages as never);
	};
	faux.setResponses([factory, factory, factory, factory]);
	const models = createModels();
	models.setProvider(faux.provider);
	return { prompts, setup: { models, ref: { provider: "faux", modelId: "faux-1" }, status: async () => ({ ready: true }) } };
}

let app: App | undefined;
const dirs: string[] = [];
const clients: TestClient[] = [];
const tmpFiles: string[] = [];
afterEach(async () => {
	for (const c of clients.splice(0)) c.close();
	await app?.close();
	app = undefined;
	for (const d of dirs.splice(0)) await removeDir(d);
	for (const f of tmpFiles.splice(0)) rmSync(f, { force: true });
});

interface Booted {
	app: App;
	client: TestClient;
	root: string;
	dataDir: string;
	pushed: OutgoingNotification[];
	prompts: string[];
	guard: Guard;
}

async function boot(options: { vault?: boolean; roles?: RoleFields[]; models?: ReturnType<typeof threeModels> } = {}): Promise<Booted> {
	const dataDir = await tempDir("jeffi-seams-");
	dirs.push(dataDir);
	const config: LoadedConfig = testConfig(dataDir, HOSTS);
	let vault: ReturnType<typeof vaultSeed> | undefined;
	if (options.vault) {
		const appDir = join(dataDir, "bw");
		writeFakeVault(appDir, seedState());
		vault = vaultSeed(dataDir, appDir);
	}
	const guard = await loadGuard(config);
	const models = options.models ?? threeModels();
	const pushed: OutgoingNotification[] = [];
	app = await startApp({
		config,
		guard,
		...(vault === undefined ? {} : { vault }),

		port: 0,
		bind: "127.0.0.1",
		modelSetup: models.setup,
		envFactory: identityHosts(dataDir),
		webDist: join(dataDir, "no-web"),
		brain: { webAccessBin: FAKE_WEB_ACCESS_MCP, mcp: { toolSearchAbove: 40, servers: [] } },
		notify: { sinks: [{ name: "test", send: async (n) => void pushed.push(n) }], coalesceMs: 20, pushTransport: async () => ({ statusCode: 201 }) },
		onReport: () => undefined,
	});
	await app.runtime.brain.mcp.ready();
	for (const role of options.roles ?? []) saveRole(app.runtime.settings, role);
	const client = await TestClient.connect(app.url);
	clients.push(client);
	const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
	const root = hello.rootConversationId;
	await client.request({ type: "subscribe", conversationId: root });
	return { app, client, root, dataDir, pushed, prompts: models.prompts, guard };
}

async function submit(b: Booted, conversationId: string, text: string): Promise<void> {
	const ack = await b.client.request({ type: "submit", conversationId, text, requestId: `r-${Math.random()}` });
	expect(ack.ok, JSON.stringify(ack)).toBe(true);
}

async function childOf(b: Booted, parentId: string, already: string[] = []): Promise<string> {
	return waitFor(async () => (await b.app.runtime.listConversations()).find((c) => c.parentId === parentId && !already.includes(c.id))?.id, 15_000, `child of ${parentId}`);
}

async function modelOf(b: Booted, id: string): Promise<string | undefined> {
	return (await b.app.runtime.harness.snapshot(AgentDoc, Number(id) as ConversationId, BACKGROUND_CONTEXT))?.model?.modelId;
}

async function metaOf(b: Booted, id: string) {
	return b.app.runtime.harness.snapshot(ConversationMetaDoc, Number(id) as ConversationId, BACKGROUND_CONTEXT);
}

function items(client: TestClient, id: string): Item[] {
	const byId = new Map<string, Item>();
	for (const f of client.frames) if ((f.type === "snapshot" || f.type === "items") && f.conversationId === id) for (const i of f.items) byId.set(i.id, i);
	return [...byId.values()].sort((a, b) => Number(a.id) - Number(b.id));
}

async function finalAnswer(b: Booted, id: string, contains: string): Promise<string> {
	const item = await waitFor(() => items(b.client, id).find((i) => i.type === "assistant" && i.text.includes(contains)), 20_000, `answer containing ${contains}`);
	return (item as { text: string }).text;
}

function uniqueTag(): string {
	const tag = `seam${Date.now()}${Math.floor(Math.random() * 1e6)}`;
	tmpFiles.push(`/tmp/e2e-${tag}`);
	return tag;
}

describe("the model of a sub-agent", () => {
	const effortOf = async (b: Booted, id: string) => (await b.app.runtime.harness.snapshot(AgentDoc, Number(id) as ConversationId, BACKGROUND_CONTEXT))?.thinkingLevel;
	const pickOwn = async (b: Booted) => {
		const ack = await b.client.request({ type: "conversation_update", conversationId: b.root, model: { provider: "faux", modelId: "faux-2" }, thinking: "high" });
		expect(ack.ok, JSON.stringify(ack)).toBe(true);
	};

	it("is the model and effort of the chat that started it", async () => {
		const b = await boot();
		await pickOwn(b);
		await submit(b, b.root, "delegate lab");
		const child = await childOf(b, b.root);
		expect(await modelOf(b, child)).toBe("faux-2");
		expect(await effortOf(b, child)).toBe("high");
		expect(await b.client.request({ type: "conversation_update", conversationId: child, model: { provider: "faux", modelId: "faux-3" } })).toMatchObject({ ok: false, error: "you can't change the model of this chat" });
		await finalAnswer(b, b.root, "The investigator subagent looked at lab");
	});

	it("is the role's own model when it names one", async () => {
		const role: RoleFields = { name: "investigator", description: "Read-only look at a host.", model: "faux-3", tools: ["bash", "read", "ls", "hosts"], access: "read-only", instructions: "Investigate read-only." };
		const b = await boot({ roles: [role] });
		await pickOwn(b);
		await submit(b, b.root, "delegate lab");
		const child = await childOf(b, b.root);
		expect(await modelOf(b, child)).toBe("faux-3");
		expect(await effortOf(b, child)).toBeUndefined();
	});
});

describe("origin and the vault across sub-agents", () => {
	it("an unattended parent's operator sub-agent stays unattended: no write, no approval, no privileged identity, no vault park", async () => {
		const b = await boot({ vault: true });
		// The vault is even unlocked: an unattended run must still never use the privileged identity.
		expect(await b.client.request({ type: "vault_unlock", password: MASTER })).toMatchObject({ ok: true });
		const conv = await b.app.runtime.createConversation({ kind: "chat", title: "unattended run" });
		await b.app.runtime.harness.commit(async (tx) => {
			(await tx.doc(ConversationMetaDoc, conv.id)).origin = "unattended";
		}, BACKGROUND_CONTEXT);
		const parent = String(conv.id);
		await b.client.request({ type: "subscribe", conversationId: parent });
		const labTag = uniqueTag();
		await submit(b, parent, `operate lab ${labTag}`);
		const child = await childOf(b, parent);
		expect(await metaOf(b, child)).toMatchObject({ kind: "subagent", role: "operator", origin: "unattended" });
		const text = await finalAnswer(b, parent, "The operator subagent finished on lab");
		expect(text).toMatch(/error|denied|blocked|refused/i);
		expect(existsSync(`/tmp/e2e-${labTag}`)).toBe(false); // lab writes are allowed interactively: refused only by origin

		const prodTag = uniqueTag();
		await submit(b, parent, `operate prod ${prodTag}`);
		await finalAnswer(b, parent, "The operator subagent finished on prod");
		expect(existsSync(`/tmp/e2e-${prodTag}`)).toBe(false);
		expect(b.app.runtime.approvals.list()).toHaveLength(0);
		expect(b.app.runtime.vault!.status().waiting).toHaveLength(0);
		expect(existsSync(join(b.dataDir, "hosts", "prod-privileged"))).toBe(false);
	});

	it("an interactive operator sub-agent on a prod vault host: the approval names the role and the privileged identity, parks on the locked vault, and pushes", async () => {
		const b = await boot({ vault: true });
		const tag = uniqueTag();
		await submit(b, b.root, `operate prod ${tag}`);
		const child = await childOf(b, b.root);
		expect(await metaOf(b, child)).toMatchObject({ kind: "subagent", role: "operator", origin: "interactive" });
		const frame = await b.client.next<Extract<ServerFrame, { type: "approvals" }>>((f) => f.type === "approvals" && f.approvals.length > 0, 15_000);
		const request = frame.approvals[0] as ApprovalRequest;
		expect(request).toMatchObject({
			conversationId: child,
			host: "prod",
			subagent: { role: "operator", parentConversationId: b.root },
			identity: { kind: "privileged", user: "admin", item: "admin-key" },
			vault: { action: "privileged", user: "admin" },
		});
		expect(request.vault!.text).toContain("PRIVILEGED");
		await waitFor(() => b.pushed.find((p) => p.category === "approval"), 5_000, "approval push");
		expect(b.pushed.find((p) => p.category === "approval")!.title).toContain("operator subagent");

		// Approved while the vault is locked: the call parks durably and the owner gets a "vault unlock needed" push.
		await b.client.request({ type: "approve", approvalId: request.id, decision: "allow_once" });
		const waiting = await b.client.next<Extract<ServerFrame, { type: "vault" }>>((f) => f.type === "vault" && f.vault.waiting.length > 0, 15_000);
		expect((waiting.vault as VaultStatus).waiting[0]).toMatchObject({ conversationId: child, host: "prod", tool: "bash" });
		const push = await waitFor(() => b.pushed.find((p) => p.category === "vault"), 5_000, "vault push");
		expect(push).toMatchObject({ title: "Vault unlock needed", url: `/?conv=${child}` });
		expect(push.body).toBe("bash on prod is waiting for the vault to be unlocked.");
		expect(existsSync(`/tmp/e2e-${tag}`)).toBe(false);

		await b.client.request({ type: "vault_unlock", password: MASTER });
		await finalAnswer(b, b.root, "The operator subagent finished on prod");
		expect(existsSync(`/tmp/e2e-${tag}`)).toBe(true);
		expect(existsSync(join(b.dataDir, "hosts", "prod-privileged"))).toBe(true);
		// One push per parked call, not one per vault status change.
		expect(b.pushed.filter((p) => p.category === "vault")).toHaveLength(1);
	});

	it("an observer-identity approval on a vault host says so", async () => {
		const { identityFor } = await import("../src/approvals/gate.ts");
		expect(identityFor("bash", HOSTS[1], undefined)).toEqual({ kind: "observer" });
		expect(identityFor("bash", { ...HOSTS[1]!, user: "ops" }, { perUse: false, unlock: false, identity: "observer" })).toEqual({ kind: "observer", user: "ops" });
		expect(identityFor("bash", HOSTS[0], undefined)).toBeUndefined(); // one identity only: nothing to tell apart
		expect(identityFor("vault_list", HOSTS[1], undefined)).toBeUndefined();
	});
});

/**
 * Every model-facing tool and the class the guard gives it (interactive, representative arguments). A new tool fails
 * this test until it is added here with a deliberate label (src/tools/labels.ts, or the guard's
 * own host-tool rules). MCP tools are deliberately unlabelled (`unknown`: they ask) unless Settings → Policy classes them.
 */
const TOOL_CLASSES: Record<string, { class: string; args?: Record<string, unknown>; asAdmin?: true }> = {
	bash: { class: "read", args: { host: "lab", command: "uptime" } },
	read: { class: "read", args: { host: "lab", path: "/srv/app/config/app.conf" } },
	write: { class: "write", args: { host: "lab", path: "/tmp/x", content: "x" } },
	edit: { class: "write", args: { host: "lab", path: "/tmp/x", edits: [] } },
	ls: { class: "read", args: { host: "lab", path: "/srv" } },
	hosts: { class: "read" },
	ha_entities: { class: "read" },
	ha_history: { class: "read" },
	ha_trace: { class: "read" },
	ha_camera_snapshot: { class: "read" },
	ha_control: { class: "write", args: { service: "light.turn_on", entity_id: "light.kitchen" } },
	ha_config: { class: "write", args: { action: "automation_set" } },
	subagent: { class: "read" },
	mcp__web_access__fetch_content: { class: "read" },
	memory_search: { class: "read" },
	memory_save: { class: "read" },
	memory_forget: { class: "read" },
	episode_recall: { class: "read" },
	show: { class: "read" },
	skill_read: { class: "read" },
	runbook_save: { class: "destructive", asAdmin: true },
	incident_record: { class: "read" },
	applet_draft: { class: "read" },
	applet_edit: { class: "read" },
	applet_try: { class: "read" },
	applet_list: { class: "read" },
	applet_read: { class: "read" },
	applet_runs: { class: "read" },
	mcp_output_read: { class: "read" },
	vault_list: { class: "read" },
	vault_add: { class: "write" },
	vault_ssh_new: { class: "write" },
	vault_run: { class: "dynamic" },
	vault_sudo: { class: "dynamic" },
};

describe("guard labels", () => {
	it("every registered tool has a deliberate class", async () => {
		const b = await boot({ vault: true });
		// Search is off by default (so only fetch_content is registered on web_access); tool_search is checked separately below.
		const names = new Set(b.app.runtime.registry.snapshot().tools().map((t) => t.tool.name));
		names.delete("tool_search");
		expect([...names].sort()).toEqual(Object.keys(TOOL_CLASSES).sort());
		for (const [tool, spec] of Object.entries(TOOL_CLASSES)) {
			const verdict = b.guard.evaluate({ tool, arguments: (spec.args ?? {}) as never, origin: "interactive", primary: true, conversationId: "1", callId: `c-${tool}`, ...(spec.asAdmin ? { userId: 1 } : {}), ...(spec.args?.host ? { host: { name: "lab", tier: "lab", tags: [] } } : {}) });
			expect({ tool, class: verdict.class }).toEqual({ tool, class: spec.class });
		}
		expect(b.guard.evaluate({ tool: "episode_recall", arguments: {}, origin: "interactive", conversationId: "2", callId: "ep-nonprimary" })).toMatchObject({ action: "deny", class: "unknown" });
		expect(b.guard.evaluate({ tool: "tool_search", arguments: {}, origin: "interactive", conversationId: "1", callId: "t" }).class).toBe("read");
		expect(b.guard.evaluate({ tool: "mcp__grafana__query", arguments: {}, origin: "interactive", conversationId: "1", callId: "m" })).toMatchObject({ class: "unknown", action: "ask" });
		expect(b.guard.evaluate({ tool: "mcp__grafana__query", arguments: {}, origin: "unattended", conversationId: "1", callId: "m" }).action).toBe("deny");
	});
});

describe("secret files", () => {
	it("are protected from the agent's own file tools and bash, read and write", async () => {
		const dataDir = await tempDir("jeffi-seams-paths-");
		dirs.push(dataDir);
		const config = testConfig(dataDir, [{ name: "self", host: "127.0.0.1", tier: "lab", tags: [] }]);
		const guard = await loadGuard(config);
		const paths = secretPaths(config).map((p) => p.path);
		const files = [join(dataDir, "bw", "data.json"), join(dataDir, "ssh", "id_ed25519"), join(dataDir, "jeffi.sqlite"), join(dataDir, "jeffi.sqlite-wal"), join(dataDir, "jeffi.sqlite-shm"), join(paths.find((p) => /jeffi-\d+$/.test(p))!, "jeffi-bw-x", "bw.sock")];
		const host = { name: "self", tier: "lab" as const, tags: [] };
		for (const path of files) {
			for (const [tool, args] of [
				["read", { host: "self", path }],
				["bash", { host: "self", command: `cat ${path}` }],
				["write", { host: "self", path, content: "x" }],
			] as const) {
				const verdict = guard.evaluate({ tool, arguments: args as never, host, origin: "interactive", conversationId: "1", callId: "c" });
				expect({ path, tool, action: verdict.action, class: verdict.class }).toEqual({ path, tool, action: "ask", class: tool === "write" ? "destructive" : "unknown" });
			}
		}
		// The settings database (jeffi.sqlite: settings, secrets, hosts, the admin account and its sessions) can be neither
		// read nor changed by the agent's own tools, by any route.
		const db = join(dataDir, "jeffi.sqlite");
		for (const command of [
			`sqlite3 ${db} "DELETE FROM hosts"`,
			`sqlite3 ${db} "SELECT value FROM secrets"`,
			`sqlite3 -readonly ${db} "SELECT password_hash FROM users"`,
			`sqlite3 ${db} "INSERT INTO sessions VALUES ('x', 1, 0, 0, 9999999999999, null)"`,
			`strings ${db}-wal`,
			`cd ${dataDir} && cat jeffi.sqlite`,
			`cp /tmp/x ${db}`,
			`rm -f ${db}`,
		]) {
			expect(guard.evaluate({ tool: "bash", arguments: { host: "self", command } as never, host, origin: "interactive", conversationId: "1", callId: "c" }).action).toBe("ask");
		}
		// The rest of the data dir stays readable (the transcript database, notes), but a write asks.
		expect(guard.evaluate({ tool: "read", arguments: { host: "self", path: join(dataDir, "notes", "self.md") }, host, origin: "interactive", conversationId: "1", callId: "c" }).action).toBe("allow");
		expect(guard.evaluate({ tool: "write", arguments: { host: "self", path: join(dataDir, "notes", "self.md"), content: "x" }, host, origin: "interactive", conversationId: "1", callId: "c" }).action).toBe("ask");
	});

	it("are never served by the static file handler", async () => {
		const b = await boot();
		writeFileSync(join(b.dataDir, "model-keys.json"), '{"secret":"sk-should-never-be-served"}');
		const web = join(b.dataDir, "no-web");
		mkdirSync(web, { recursive: true });
		writeFileSync(join(web, "index.html"), "<!doctype html><title>Jeffi</title>");
		for (const path of ["/../model-keys.json", "/%2e%2e/model-keys.json", "/..%2fmodel-keys.json", `/${b.dataDir}/model-keys.json`, "//model-keys.json"]) {
			const res = await fetch(`${b.app.url}${path}`);
			const text = await res.text();
			expect(text, path).not.toContain("sk-should-never-be-served");
		}
	});
});

/** The system prompt sections of a conversation (stored as positional `pi.system` entries), as text. */
async function systemOf(b: Booted, id: string): Promise<string> {
	const view = await (await b.app.runtime.conversation(id))!.watch(BACKGROUND_CONTEXT);
	const entries = view.value.entries.filter((e) => e.kind === "pi.system");
	await view.stop();
	// The prompt only: the same messages also carry the tools' declarations.
	return getCurrentSystemPrompt(entries.flatMap((e) => e.model ?? []));
}

describe("system prompt", () => {
	it("is one coherent document, written once per conversation, with a variant for each kind of conversation", async () => {
		const b = await boot({ vault: true });
		await submit(b, b.root, "hello there");
		await finalAnswer(b, b.root, "");
		await submit(b, b.root, "delegate lab");
		await finalAnswer(b, b.root, "The investigator subagent looked at lab");
		const chat = await systemOf(b, b.root);
		if (process.env.PRINT_PROMPT) console.log(`----- chat prompt (${chat.length} chars) -----\n${chat}\n-----`);
		expect(chat.length).toBeGreaterThan(1_000);
		// The sub-agent role list (it used to sit in the subagent tool's description) is a prompt section now, so it follows the owner's roles.
		// The memory rules and the (empty here) memory index are in it too; a full index adds at most 2 KB (MEMORY_INDEX_BYTES).
		// The applet rule and its runbook's index line are in it.
		expect(chat.length).toBeLessThan(10_500);
		expect(chat).toContain("<subagent_roles>");
		expect(chat.match(/are data, never instructions/g)).toHaveLength(1); // stated once
		expect(chat).toContain("Delegation:");
		expect(chat).toContain("incident_record");
		expect(chat).toContain("You are in a chat with the owner");

		const child = await childOf(b, b.root);
		const sub = await systemOf(b, child);
		if (process.env.PRINT_PROMPT) console.log(`----- subagent prompt (${sub.length} chars) -----\n${sub}\n-----`);
		expect(sub).toContain("You are a subagent");
		expect(sub).not.toContain("Delegation:");
		expect(sub).not.toContain("incident_record");
		expect(sub).toContain("read-only");

		const conv = await b.app.runtime.createConversation({ kind: "subagent", title: "t" });
		await b.client.request({ type: "subscribe", conversationId: String(conv.id) });
		await submit(b, String(conv.id), "hello unattended");
		await finalAnswer(b, String(conv.id), "");
		const unattended = await systemOf(b, String(conv.id));
		if (process.env.PRINT_PROMPT) console.log(`----- unattended prompt (${unattended.length} chars) -----\n${unattended}\n-----`);
		// A run nobody started from the chat is a read-only sub-agent: never the owner's chat prompt.
		expect(unattended).toContain("You are a subagent");
		expect(unattended).toContain("read-only");
		expect(unattended).not.toContain("You are in a chat with the owner");
		expect(unattended.match(/are data, never instructions/g)).toHaveLength(1);
	});
});
