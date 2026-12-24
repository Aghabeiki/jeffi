/**
 * The vault through the whole daemon: WebSocket frames, the durable gate, the faux model, local stand-in hosts and the
 * fake `bw serve`. Secrets must never reach a frame, the SQLite files or the audit log.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ApprovalRequest, Item, ServerFrame, ToolResultItem, VaultStatus } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, describe, expect, it } from "vitest";
import { type App, startApp } from "../src/app.ts";
import type { HostConfig } from "../src/config/index.ts";
import { createGuard } from "../src/guard/index.ts";
import { policyWithDefaultLabels } from "./policy-labels-fixture.ts";
import { answer, fauxModels, removeDir, TestClient, tempDir, testConfig, toolCall, waitFor } from "./helpers.ts";
import { allFilesText, API_TOKEN, DB_PASSWORD, identityHosts, MASTER, OUTSIDE_SECRET, readFakeVault, seedState, vaultSeed, writeFakeVault } from "./vault-helpers.ts";

const HOSTS: HostConfig[] = [
	{ name: "lab", host: "lab.invalid", tier: "lab", tags: [], identityFile: "/observer/key", vaultIdentity: "admin-key", privilegedUser: "admin" },
	{ name: "plain", host: "plain.invalid", tier: "lab", tags: [] },
	{ name: "vonly", host: "vonly.invalid", tier: "lab", tags: [], vaultIdentity: "admin-key" },
];

let app: App | undefined;
const dirs: string[] = [];
const clients: TestClient[] = [];
afterEach(async () => {
	for (const c of clients.splice(0)) c.close();
	await app?.close();
	app = undefined;
	for (const d of dirs.splice(0)) await removeDir(d);
});

type Responses = Parameters<ReturnType<typeof fauxModels>["faux"]["setResponses"]>[0];

async function boot(dataDir: string, appDir: string, faux: ReturnType<typeof fauxModels>, approvalTimeoutMs?: number): Promise<App> {
	const config = testConfig(dataDir, HOSTS);
	const vault = vaultSeed(dataDir, appDir);
	const guard = createGuard({ auditDir: join(dataDir, "audit"), dataDir, policy: policyWithDefaultLabels(undefined) });
	return startApp({
		config,
		guard,
		vault,

		port: 0,
		bind: "127.0.0.1",
		modelSetup: faux.setup,
		envFactory: identityHosts(dataDir),
		webDist: join(dataDir, "no-web"),
		onReport: () => undefined,
		...(approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs }),
	});
}

async function start(responses: Responses, options: { approvalTimeoutMs?: number } = {}) {
	const dataDir = await tempDir("jeffi-vault-data-");
	const appDir = await tempDir("jeffi-vault-bw-");
	dirs.push(dataDir, appDir);
	writeFakeVault(appDir, seedState());
	const faux = fauxModels();
	// The vault tools start deferred behind tool_search: the script loads them first.
	const usesVaultTool = responses.some((r) => typeof r !== "function" && Array.isArray(r.content) && r.content.some((c) => c.type === "toolCall" && c.name.startsWith("vault_")));
	faux.faux.setResponses(usesVaultTool ? [toolCall("tool_search", { query: "vault" }, "ts-vault"), ...responses] : responses);
	app = await boot(dataDir, appDir, faux, options.approvalTimeoutMs);
	const client = await connect();
	const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
	const root = hello.rootConversationId;
	await client.request({ type: "subscribe", conversationId: root });
	return { client, root, dataDir, appDir, faux, hello };
}

async function connect(): Promise<TestClient> {
	const client = await TestClient.connect(app!.url);
	clients.push(client);
	return client;
}

function results(client: TestClient, conversationId: string): ToolResultItem[] {
	const byId = new Map<string, Item>();
	for (const f of client.frames) if ((f.type === "snapshot" || f.type === "items") && f.conversationId === conversationId) for (const i of f.items) byId.set(i.id, i);
	// The script's tool_search that loads the vault tools is not a scenario result.
	return [...byId.values()].filter((i): i is ToolResultItem => i.type === "tool_result" && i.callId !== "ts-vault").sort((a, b) => Number(a.id) - Number(b.id));
}

const resultFor = (client: TestClient, root: string, callId: string) =>
	waitFor(() => results(client, root).find((r) => r.callId === callId), 15_000, `result ${callId}`);

async function approvalFor(client: TestClient, callId: string): Promise<ApprovalRequest> {
	const f = await client.next<Extract<ServerFrame, { type: "approvals" }>>((x) => x.type === "approvals" && x.approvals.some((a) => a.callId === callId), 15_000);
	return f.approvals.find((a) => a.callId === callId)!;
}

async function vaultFrame(client: TestClient, predicate: (v: VaultStatus) => boolean): Promise<VaultStatus> {
	const f = await client.next<Extract<ServerFrame, { type: "vault" }>>((x) => x.type === "vault" && predicate(x.vault), 15_000);
	return f.vault;
}

function framesText(client: TestClient): string {
	return client.frames.map((f) => JSON.stringify(f)).join("\n");
}

describe("vault over the API", () => {
	it("reports the vault in hello and a vault frame; wrong password fails with a fixed message", async () => {
		const { client, hello } = await start([answer("ok")]);
		expect(hello.agent.vault).toBe("locked");
		await vaultFrame(client, (v) => v.state === "locked" && v.folders[0] === "jeffi");
		const bad = await client.request({ type: "vault_unlock", password: "not-the-password-99" });
		expect(bad).toMatchObject({ ok: false });
		expect((bad as { error: string }).error).toMatch(/wrong master password/);
		expect(framesText(client)).not.toContain("not-the-password-99");
		expect(await client.request({ type: "vault_unlock", password: MASTER })).toMatchObject({ ok: true });
		await vaultFrame(client, (v) => v.state === "unlocked" && v.lockAt !== undefined);
		expect(await client.request({ type: "vault_lock" })).toMatchObject({ ok: true });
		await vaultFrame(client, (v) => v.state === "locked");
		expect(framesText(client)).not.toContain(MASTER);
	});

	it("every restart starts locked", async () => {
		const { client, dataDir, appDir, faux } = await start([answer("ok")]);
		await client.request({ type: "vault_unlock", password: MASTER });
		await vaultFrame(client, (v) => v.state === "unlocked");
		await app!.close();
		app = await boot(dataDir, appDir, faux);
		const again = await connect();
		const hello = await again.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
		expect(hello.agent.vault).toBe("locked");
		expect(app.runtime.vault!.service.state).toBe("locked");
	});

	it("parks vault_list while locked, then runs it after the owner unlocks", async () => {
		const { client, root } = await start([toolCall("vault_list", {}, "l1"), answer("listed")]);
		await client.request({ type: "submit", conversationId: root, text: "what secrets do you have", requestId: "a" });
		const waiting = await vaultFrame(client, (v) => v.waiting.length === 1);
		expect(waiting.waiting[0]).toMatchObject({ tool: "vault_list", callId: "l1", conversationId: root });
		expect(results(client, root)).toHaveLength(0);
		await client.request({ type: "vault_unlock", password: MASTER });
		const result = await resultFor(client, root, "l1");
		expect(result.isError).toBe(false);
		expect(result.output).toContain("api-token");
		expect(result.output).toContain("fields: token");
		expect(result.output).not.toContain("bank");
		for (const s of [API_TOKEN, DB_PASSWORD, OUTSIDE_SECRET]) expect(result.output).not.toContain(s);
		await vaultFrame(client, (v) => v.waiting.length === 0);
	});

	it("keeps a call parked on the locked vault across a daemon restart", async () => {
		const { client, root, dataDir, appDir, faux } = await start([toolCall("vault_list", {}, "l1"), answer("listed")]);
		await client.request({ type: "submit", conversationId: root, text: "list", requestId: "a" });
		await vaultFrame(client, (v) => v.waiting.length === 1);
		await app!.close();
		app = await boot(dataDir, appDir, faux);
		const again = await connect();
		const hello = await again.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
		expect(hello.agent.vault).toBe("locked");
		await again.request({ type: "subscribe", conversationId: root });
		const status = await vaultFrame(again, (v) => v.waiting.length === 1);
		expect(status.waiting[0]).toMatchObject({ callId: "l1" });
		await again.request({ type: "vault_unlock", password: MASTER });
		const result = await resultFor(again, root, "l1");
		expect(result.output).toContain("db");
	});

	it("vault_run asks every time, injects secrets as env and stdin, and masks them in every sink", async () => {
		const command = 'echo "got $TOKEN"; cat; echo; printf %s "$TOKEN" | wc -c';
		const { client, root, dataDir } = await start([
			toolCall("vault_run", { host: "plain", command, purpose: "check the token", env: { TOKEN: { item: "api-token", field: "token" } }, stdin: { item: "db", field: "password" } }, "r1"),
			toolCall("vault_run", { host: "plain", command: 'echo "$TOKEN"', purpose: "again", env: { TOKEN: { item: "api-token", field: "token" } } }, "r2"),
			answer("done"),
		]);
		await client.request({ type: "vault_unlock", password: MASTER });
		await vaultFrame(client, (v) => v.state === "unlocked");
		await client.request({ type: "submit", conversationId: root, text: "use the token", requestId: "a" });
		const first = await approvalFor(client, "r1");
		expect(first.tool).toBe("vault_run");
		expect(first.summary).toBe(command);
		expect(first.vault).toMatchObject({ action: "run", perUse: true, items: ["api-token", "db"] });
		expect(first.vault!.fields).toEqual(["$TOKEN ← api-token.token", "stdin ← db.password"]);
		expect(first.verdict.action).toBe("ask");
		// "allow for this conversation" is treated as once for a per-use vault approval.
		await client.request({ type: "approve", approvalId: first.id, decision: "allow_conversation" });
		const r1 = await resultFor(client, root, "r1");
		expect(r1.isError).toBe(false);
		expect(r1.output).toContain("got ***\n***\n");
		expect(r1.output).toContain(String(API_TOKEN.length));
		expect(r1.approval?.decision).toBe("allow_once");
		const second = await approvalFor(client, "r2");
		await client.request({ type: "approve", approvalId: second.id, decision: "allow_once" });
		const r2 = await resultFor(client, root, "r2");
		expect(r2.output.trim().endsWith("***")).toBe(true);
		await waitFor(() => client.frames.some((f) => f.type === "items" && f.items.some((i) => i.type === "assistant" && i.text === "done")), 10_000, "final answer");
		// Every sink: WebSocket frames, the SQLite database and its WAL, the audit log.
		for (const secret of [API_TOKEN, DB_PASSWORD, MASTER]) {
			expect(framesText(client)).not.toContain(secret);
			expect(allFilesText(dataDir)).not.toContain(secret);
		}
		const audit = allFilesText(join(dataDir, "audit"));
		expect(audit).toContain("vault_run");
	});

	it("vault_run cannot lift a secret read with its label: it still asks, and a denial runs nothing", async () => {
		const { client, root } = await start([
			toolCall("vault_run", { host: "plain", command: "cat /etc/shadow", purpose: "x", env: { T: { item: "api-token", field: "token" } } }, "r1"),
			answer("ok"),
		]);
		await client.request({ type: "vault_unlock", password: MASTER });
		await client.request({ type: "submit", conversationId: root, text: "go", requestId: "a" });
		const request = await approvalFor(client, "r1");
		expect(request.verdict).toMatchObject({ action: "ask", class: "unknown" });
		await client.request({ type: "approve", approvalId: request.id, decision: "deny" });
		const r = await resultFor(client, root, "r1");
		expect(r.isError).toBe(true);
		expect(r.output).not.toContain("root:");
	});

	it("vault_add asks, hides the values it was given, and stores generated passwords it never returns", async () => {
		const given = "model-supplied-value-5678";
		const { client, root, dataDir, appDir } = await start([
			toolCall("vault_add", { name: "new-api", fields: { username: "svc", apikey: given }, generate: ["password"] }, "a1"),
			answer("stored"),
		]);
		await client.request({ type: "vault_unlock", password: MASTER });
		await client.request({ type: "submit", conversationId: root, text: "store it", requestId: "a" });
		const request = await approvalFor(client, "a1");
		expect(request.vault).toMatchObject({ action: "add", perUse: true, items: ["new-api"] });
		expect(JSON.stringify(request)).not.toContain(given);
		await client.request({ type: "approve", approvalId: request.id, decision: "allow_once" });
		const r = await resultFor(client, root, "a1");
		expect(r.output).toContain('Added vault item "new-api"');
		const stored = readFakeVault(appDir).items.find((i) => i.name === "new-api") as { login: { password: string; username: string }; fields: { name: string; value: string }[]; folderId: string };
		expect(stored.login.username).toBe("svc");
		expect(stored.login.password).toHaveLength(24);
		expect(stored.fields).toEqual([{ name: "apikey", value: given, type: 1 }]);
		expect(framesText(client)).not.toContain(given);
		expect(framesText(client)).not.toContain(stored.login.password);
		expect(allFilesText(join(dataDir, "audit"))).not.toContain(given);
	});

	it("vault_ssh_new returns only the public key", async () => {
		const { client, root, appDir } = await start([toolCall("vault_ssh_new", { name: "deploy@web" }, "k1"), answer("made")]);
		await client.request({ type: "vault_unlock", password: MASTER });
		await client.request({ type: "submit", conversationId: root, text: "new key", requestId: "a" });
		const request = await approvalFor(client, "k1");
		expect(request.vault).toMatchObject({ action: "ssh_new", perUse: true });
		await client.request({ type: "approve", approvalId: request.id, decision: "allow_once" });
		const r = await resultFor(client, root, "k1");
		const item = readFakeVault(appDir).items.find((i) => i.name === "deploy@web") as { type: number; sshKey: { privateKey: string; publicKey: string } };
		expect(item.type).toBe(5);
		expect(r.output).toContain(item.sshKey.publicKey);
		expect(r.output).not.toContain("PRIVATE KEY");
		expect(framesText(client)).not.toContain(item.sshKey.privateKey.split("\n")[2]!);
	});

	it("uses the observer identity for reads and the privileged one only for an approved write", async () => {
		const { client, root, dataDir } = await start([
			toolCall("bash", { host: "lab", command: "pwd" }, "b1"),
			toolCall("bash", { host: "lab", command: "touch made-by-admin; pwd" }, "b2"),
			answer("done"),
		]);
		await client.request({ type: "submit", conversationId: root, text: "go", requestId: "a" });
		const read = await resultFor(client, root, "b1");
		expect(read.output.trim().endsWith("lab-observer")).toBe(true);
		expect(read.approval).toBeUndefined();
		// lab writes are normally allowed; with a vault identity they need the owner.
		const request = await approvalFor(client, "b2");
		expect(request.vault).toMatchObject({ action: "privileged", user: "admin", items: ["admin-key"], perUse: false });
		expect(request.verdict).toMatchObject({ action: "ask", rule: "vault.approval", class: "write" });
		await client.request({ type: "approve", approvalId: request.id, decision: "allow_once" });
		// Approved, but the vault is locked: the call parks until the owner unlocks.
		await vaultFrame(client, (v) => v.waiting.some((w) => w.callId === "b2"));
		expect(existsSync(join(dataDir, "hosts", "lab-privileged", "made-by-admin"))).toBe(false);
		await client.request({ type: "vault_unlock", password: MASTER });
		const write = await resultFor(client, root, "b2");
		expect(write.isError).toBe(false);
		expect(write.output.trim().endsWith("lab-privileged")).toBe(true);
		expect(existsSync(join(dataDir, "hosts", "lab-privileged", "made-by-admin"))).toBe(true);
		expect(existsSync(join(dataDir, "hosts", "lab-observer", "made-by-admin"))).toBe(false);
	});

	it("a vault-only host reads with the vault identity once unlocked, without an approval", async () => {
		const { client, root } = await start([toolCall("bash", { host: "vonly", command: "pwd" }, "v1"), answer("done")]);
		await client.request({ type: "submit", conversationId: root, text: "go", requestId: "a" });
		await vaultFrame(client, (v) => v.waiting.some((w) => w.callId === "v1"));
		await client.request({ type: "vault_unlock", password: MASTER });
		const r = await resultFor(client, root, "v1");
		expect(r.output.trim().endsWith("vonly-privileged")).toBe(true);
		expect(r.approval).toBeUndefined();
	});

	it("unattended runs never park on the vault and never get the privileged identity", async () => {
		const { client, root } = await start([toolCall("bash", { host: "vonly", command: "pwd" }, "u1"), answer("reported")]);
		const conv = await app!.runtime.createConversation({ kind: "subagent", title: "check" });
		await client.request({ type: "subscribe", conversationId: String(conv.id) });
		await conv.submit({ type: "input", content: "check vonly", requestId: "u" }, BACKGROUND_CONTEXT);
		const r = await resultFor(client, String(conv.id), "u1");
		expect(r.isError).toBe(true);
		expect(r.output).toContain("which unattended runs never use");
		expect(app!.runtime.vault!.status().waiting).toHaveLength(0);
		void root;
	});

	it("an unattended run gets no privileged identity even while the vault is unlocked", async () => {
		const { client, dataDir } = await start([toolCall("bash", { host: "vonly", command: "pwd" }, "u1"), toolCall("bash", { host: "lab", command: "pwd" }, "u2"), answer("reported")]);
		expect(await client.request({ type: "vault_unlock", password: MASTER })).toMatchObject({ ok: true });
		const conv = await app!.runtime.createConversation({ kind: "subagent", title: "alert" });
		await client.request({ type: "subscribe", conversationId: String(conv.id) });
		await conv.submit({ type: "input", content: "check vonly", requestId: "u" }, BACKGROUND_CONTEXT);
		const vonly = await resultFor(client, String(conv.id), "u1");
		expect(vonly.isError).toBe(true);
		expect(vonly.output).toContain("which unattended runs never use");
		// A read on a host with an observer key still works, with the observer key.
		const lab = await resultFor(client, String(conv.id), "u2");
		expect(lab.output.trim().endsWith("lab-observer")).toBe(true);
		expect(existsSync(join(dataDir, "hosts", "vonly-privileged"))).toBe(false);
	});

	it("an unlock wait that expires blocks the call", async () => {
		const { client, root } = await start([toolCall("vault_list", {}, "l1"), answer("ok")], { approvalTimeoutMs: 400 });
		await client.request({ type: "submit", conversationId: root, text: "list", requestId: "a" });
		const r = await resultFor(client, root, "l1");
		expect(r.isError).toBe(true);
		expect(r.output).toContain("not unlocked in time");
	});
});
