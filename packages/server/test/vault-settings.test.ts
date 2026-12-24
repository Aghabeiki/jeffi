/**
 * Settings → Vault through the whole daemon: turn the vault on (live, no restart), choose the
 * Bitwarden server, log the fake `bw` in with a personal API key, unlock, let the agent use vault_list, lock, turn it
 * off. The API key and the master password never reach argv, a log, a frame, the audit
 * log or the data dir. Never talks to Bitwarden.
 */
import { SettingsStore } from "../src/store/settings.ts";
import { VAULT_SECTION } from "../src/vault/settings.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ServerFrame, ToolResultItem, VaultStatus } from "@jeffi/shared/protocol";
import type { FauxResponseFactory } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type App, startApp } from "../src/app.ts";
import { secretPaths } from "../src/config/guard.ts";
import { createGuard } from "../src/guard/index.ts";
import { NO_VAULT_RULES, SUDO_RULES } from "../src/harness/prompt.ts";
import { policyWithDefaultLabels } from "./policy-labels-fixture.ts";
import { answer, fauxModels, removeDir, TestClient, tempDir, testConfig, toolCall, waitFor } from "./helpers.ts";
import { allFilesText, API_TOKEN, FAKE_BW, MASTER, readFakeVault, saveVault, seedState, vaultView, writeFakeVault } from "./vault-helpers.ts";

const CLIENT_ID = "user.0f1e2d3c-4b5a-6978-8897-a6b5c4d3e2f1";
const CLIENT_SECRET = "test-only-client-secret-000000";
const EMAIL = "owner@vault.example";

let app: App | undefined;
const dirs: string[] = [];
const clients: TestClient[] = [];
afterEach(async () => {
	for (const c of clients.splice(0)) c.close();
	await app?.close();
	app = undefined;
	vi.restoreAllMocks();
	for (const d of dirs.splice(0)) await removeDir(d);
});

/** What every model request saw: its system prompt and the names of the tools offered. */
type Seen = { prompt: string; tools: string[] };

async function start(options: { steps?: ((seen: Seen) => ReturnType<typeof answer>)[] } = {}) {
	const dataDir = await tempDir("jeffi-vset-data-");
	// The fake bw keeps its state (and its run log) outside the data dir, so the data-dir scans stay meaningful.
	const appDir = await tempDir("jeffi-vset-bw-");
	dirs.push(dataDir, appDir);
	writeFakeVault(appDir, { ...seedState(), loggedIn: false, email: EMAIL, apiKey: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET } } as never);
	const faux = fauxModels();
	const seen: Seen[] = [];
	const steps = options.steps ?? [() => answer("ok")];
	faux.faux.setResponses(
		steps.map(
			(step): FauxResponseFactory =>
				(context) => {
					// The system prompt is the latest system entry's sections; tools arrive as toolsAdded/toolsRemoved deltas.
					type SystemEntry = { role: string; sections?: Record<string, string>; toolsAdded?: ({ name: string } | string)[]; toolsRemoved?: ({ name: string } | string)[] };
					const system = (context.messages as unknown as SystemEntry[]).filter((m) => m.role === "system");
					// Later system entries replace the sections they carry.
					const prompt = Object.values(Object.assign({}, ...system.map((m) => m.sections ?? {})) as Record<string, string>).join("\n");
					const tools = new Set<string>();
					const name = (t: { name: string } | string) => (typeof t === "string" ? t : t.name);
					for (const m of system) {
						for (const t of m.toolsAdded ?? []) tools.add(name(t));
						for (const t of m.toolsRemoved ?? []) tools.delete(name(t));
					}
					const s = { prompt, tools: [...tools] };
					seen.push(s);
					return step(s);
				},
		),
	);
	const config = testConfig(dataDir, []);
	const guard = createGuard({ auditDir: join(dataDir, "audit"), dataDir, policy: policyWithDefaultLabels(undefined), protectedPaths: secretPaths(config) });
	const logs: string[] = [];
	for (const method of ["log", "warn", "error", "info", "debug"] as const) {
		vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
	}
	app = await startApp({
		config,
		guard,

		port: 0,
		bind: "127.0.0.1",
		modelSetup: faux.setup,
		webDist: join(dataDir, "no-web"),
		onReport: () => undefined,
		vault: { bwPath: FAKE_BW, appDataDir: appDir },
	});
	const client = await TestClient.connect(app.url);
	clients.push(client);
	const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
	const root = hello.rootConversationId;
	await client.request({ type: "subscribe", conversationId: root });
	return { client, root, dataDir, appDir, hello, seen, logs, guard };
}

const settings = vaultView;

async function vaultFrame(client: TestClient, predicate: (v: VaultStatus) => boolean): Promise<VaultStatus> {
	const f = await client.next<Extract<ServerFrame, { type: "vault" }>>((x) => x.type === "vault" && predicate(x.vault), 15_000);
	return f.vault;
}

function results(client: TestClient, conversationId: string): ToolResultItem[] {
	const out: ToolResultItem[] = [];
	for (const f of client.frames) if ((f.type === "snapshot" || f.type === "items") && f.conversationId === conversationId) for (const i of f.items) if (i.type === "tool_result") out.push(i);
	return out;
}

const runs = (appDir: string) =>
	readFileSync(join(appDir, "fake-bw-runs.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l) as { argv: string[]; env: Record<string, string>; BW_CLIENTSECRET_SET?: boolean; BW_CLIENTSECRET_MATCHES?: boolean });

describe("Settings → Vault: folders", () => {
	it("lists the real folder NAMES only while unlocked; a missing configured folder is reported by count, never by item names", async () => {
		const { client } = await start();
		// Never chosen: no default folder, the agent sees nothing.
		expect(await saveVault(client, { enabled: true })).toMatchObject({ ok: true });
		expect((await settings(client, (v) => v.enabled)).folders).toEqual([]);
		// Not logged in / locked: refused.
		expect(await client.request({ type: "vault_folders" })).toMatchObject({ ok: false, error: expect.stringMatching(/unlock the vault/) });
		expect(await client.request({ type: "vault_login", clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })).toMatchObject({ ok: true });
		expect(await client.request({ type: "vault_folders" })).toMatchObject({ ok: false, error: expect.stringMatching(/unlock the vault/) });
		expect(await client.request({ type: "vault_unlock", password: MASTER })).toMatchObject({ ok: true });
		await vaultFrame(client, (v) => v.state === "unlocked");
		const names = await client.request({ type: "vault_folders" });
		expect(names).toMatchObject({ ok: true, data: { folders: ["jeffi", "personal"] } });
		// Names only: no item name, id or secret.
		expect(JSON.stringify(names)).not.toMatch(/api-token|bank|db|item-|tok_LIVE/);
		// A configured folder that does not exist: vault_list says how many folders the vault really has.
		expect(await saveVault(client, { folders: ["jeffi-typo"] })).toMatchObject({ ok: true });
		await expect(app!.runtime.vaultRuntime.service.list()).rejects.toThrow(/none of the configured vault folders \(jeffi-typo\) exist in Bitwarden \(the vault has 2 folders\)/);
		await expect(app!.runtime.vaultRuntime.service.list()).rejects.not.toThrow(/api-token|bank/);
		// Locked again: the list is refused again.
		expect(await client.request({ type: "vault_lock" })).toMatchObject({ ok: true });
		await vaultFrame(client, (v) => v.state === "locked");
		expect(await client.request({ type: "vault_folders" })).toMatchObject({ ok: false });
	});

	it("keeps saved folders untouched (migration-safe) and the default of a fresh install is empty", async () => {
		const dataDir = await tempDir("jeffi-vset-fresh-");
		dirs.push(dataDir);
		const fresh = SettingsStore.open(dataDir);
		expect(fresh.value(VAULT_SECTION).folders).toEqual([]);
		fresh.save(VAULT_SECTION, { ...fresh.value(VAULT_SECTION), enabled: true, folders: ["jeffi"] });
		fresh.close();
		const again = SettingsStore.open(dataDir);
		expect(again.value(VAULT_SECTION).folders).toEqual(["jeffi"]);
		again.close();
	});
});

describe("Settings → Vault", () => {
	it("is off by default: no vault tools, the prompt says how to set it up, unlock is refused with the same text", async () => {
		const { client, root, hello, seen } = await start();
		expect(hello.agent.vault).toBe("absent");
		const view = await settings(client, (v) => v.bw.installed);
		expect(view).toMatchObject({ enabled: false, folders: [], bw: { installed: true, version: "2026.11.1" }, account: { status: "unauthenticated" } });
		const unlock = await client.request({ type: "vault_unlock", password: MASTER });
		expect(unlock).toMatchObject({ ok: false, error: "the vault is not set up — the owner can enable it in Settings → Vault" });
		await client.request({ type: "submit", conversationId: root, text: "investigate web-1", requestId: "a" });
		await waitFor(() => seen.length >= 1, 15_000, "model request");
		expect(seen[0]!.tools.filter((t) => t.startsWith("vault_"))).toEqual([]);
		expect(seen[0]!.prompt).toContain(NO_VAULT_RULES);
	});

	it("enable → server → API-key login → unlock → vault_list in the next turn → lock → disable, all live", async () => {
		const { client, root, dataDir, appDir, seen, logs } = await start({
			// The vault tools start deferred: the model loads vault_list via tool_search, then calls it (one queue entry per
			// model request, so the load-or-list step appears once per request of the turn).
			steps: [
				() => answer("first"),
				(s) => (s.tools.includes("tool_search") && !s.tools.includes("vault_list") ? toolCall("tool_search", { query: "vault_list" }, "ts1") : s.tools.includes("vault_list") ? toolCall("vault_list", {}, "l1") : answer("no vault tools")),
				(s) => (s.tools.includes("tool_search") && !s.tools.includes("vault_list") ? toolCall("tool_search", { query: "vault_list" }, "ts1") : s.tools.includes("vault_list") ? toolCall("vault_list", {}, "l1") : answer("no vault tools")),
				() => answer("listed"),
				() => answer("after disable"),
			],
		});
		await client.request({ type: "submit", conversationId: root, text: "hello", requestId: "r1" });
		await waitFor(() => seen.length >= 1, 15_000, "first turn");

		// Turn it on with a self-hosted server: applies at once, no restart.
		expect(await saveVault(client, { enabled: true, folders: ["jeffi", " ", "jeffi"], idleMinutes: 30, sshTtlMinutes: 10, server: { kind: "custom", url: "https://vw.example.test/" } })).toMatchObject({ ok: true });
		const on = await settings(client, (v) => v.enabled);
		expect(on).toMatchObject({ folders: ["jeffi"], idleMinutes: 30, sshTtlMinutes: 10, server: { kind: "custom", url: "https://vw.example.test" } });
		await vaultFrame(client, (v) => v.state === "locked");
		// Stored in the settings database (0600), as the `vault` section.
		expect(statSync(join(dataDir, "jeffi.sqlite")).mode & 0o777).toBe(0o600);
		const stored = SettingsStore.open(dataDir);
		expect(stored.value(VAULT_SECTION)).toMatchObject({ enabled: true, folders: ["jeffi"] });
		stored.close();
		// Logged out, so the server choice went to `bw config server` right away.
		expect(readFakeVault(appDir)).toMatchObject({ serverUrl: "https://vw.example.test" });
		await settings(client, (v) => v.account.serverUrl === "https://vw.example.test");

		// Unlock before login: fixed text pointing at the API-key login.
		expect(await client.request({ type: "vault_unlock", password: MASTER })).toMatchObject({ ok: false, error: expect.stringMatching(/not logged in: log in to Bitwarden in Settings → Vault/) });

		// A wrong key: a fixed error that never echoes what bw printed.
		const bad = await client.request({ type: "vault_login", clientId: CLIENT_ID, clientSecret: "wrong-secret-value-123456" });
		expect(bad).toMatchObject({ ok: false, error: expect.stringMatching(/did not accept the API key/) });
		expect(JSON.stringify(bad)).not.toContain("wrong-secret-value-123456");

		expect(await client.request({ type: "vault_login", clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })).toMatchObject({ ok: true });
		const loggedIn = await settings(client, (v) => v.account.status === "locked");
		expect(loggedIn.account).toMatchObject({ email: EMAIL, serverUrl: "https://vw.example.test" });
		// Changing the server while logged in is refused by bw, so the server only saves the choice.
		expect(await client.request({ type: "vault_login", clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })).toMatchObject({ ok: false, error: expect.stringMatching(/already logged in/) });

		expect(await client.request({ type: "vault_unlock", password: MASTER })).toMatchObject({ ok: true });
		const unlocked = await vaultFrame(client, (v) => v.state === "unlocked");
		expect(unlocked.lockAt! - Date.now()).toBeLessThanOrEqual(30 * 60_000);
		await settings(client, (v) => v.account.status === "unlocked");

		// The next turn of the same conversation gets vault_list and the vault prompt rules (the model loads the
		// deferred vault tool via tool_search first, so the turn is three model requests).
		await client.request({ type: "submit", conversationId: root, text: "what secrets do you have", requestId: "r2" });
		const listed = await waitFor(() => results(client, root).find((r) => r.callId === "l1"), 15_000, "vault_list result");
		expect(listed.isError).toBeFalsy();
		expect(JSON.stringify(listed)).toContain("api-token");
		expect(JSON.stringify(listed)).not.toContain("bank");
		expect(seen[1]!.prompt).toContain(SUDO_RULES);
		expect(seen[1]!.prompt).not.toContain(NO_VAULT_RULES);
		// Same slot as at boot: the vault tools come before nothing the gate needs to see after them.
		const names = app!.runtime.registry.snapshot().installed().map((e) => e.name);
		expect(names.indexOf("jeffi-vault-tools")).toBeLessThan(names.length - 1);
		await waitFor(() => seen.length >= 4, 15_000, "answer after vault_list");

		expect(await client.request({ type: "vault_lock" })).toMatchObject({ ok: true });
		await vaultFrame(client, (v) => v.state === "locked");

		// Off again: tools and rules leave with it, the next turn does not see them.
		expect(await saveVault(client, { enabled: false })).toMatchObject({ ok: true });
		await vaultFrame(client, (v) => v.state === "absent");
		await client.request({ type: "submit", conversationId: root, text: "and now", requestId: "r3" });
		await waitFor(() => seen.length >= 5, 15_000, "turn after disable");
		expect(seen[4]!.tools.filter((t) => t.startsWith("vault_"))).toEqual([]);
		expect(seen[4]!.prompt).toContain(NO_VAULT_RULES);

		// Log out works; the account view follows.
		expect(await client.request({ type: "vault_logout" })).toMatchObject({ ok: true });
		await settings(client, (v) => v.account.status === "unauthenticated");

		// The API key and the master password went nowhere they should not.
		const all = runs(appDir);
		for (const run of all) {
			expect(run.argv.join(" ")).not.toContain(CLIENT_SECRET);
			expect(run.argv.join(" ")).not.toContain(CLIENT_ID);
			expect(run.argv.join(" ")).not.toContain(MASTER);
			expect(JSON.stringify(run.env)).not.toContain(MASTER);
		}
		const withKey = all.filter((r) => r.BW_CLIENTSECRET_SET === true || r.env.BW_CLIENTID !== undefined);
		expect(withKey.map((r) => r.argv.filter((a) => a !== "--nointeraction").join(" "))).toEqual(["login --apikey", "login --apikey"]);
		expect(withKey.map((r) => r.BW_CLIENTSECRET_MATCHES)).toEqual([false, true]);
		const frames = client.frames.map((f) => JSON.stringify(f)).join("\n");
		for (const secret of [CLIENT_SECRET, CLIENT_ID, MASTER, "wrong-secret-value-123456"]) {
			expect(frames).not.toContain(secret);
			expect(logs.join("\n")).not.toContain(secret);
			expect(allFilesText(dataDir)).not.toContain(secret);
		}
		expect(existsSync(join(dataDir, "audit"))).toBe(true);
	}, 60_000);

	it("an empty folder list means the agent sees nothing, and says so", async () => {
		const { client, root, appDir } = await start({
			steps: [
				// The vault tools start deferred: load vault_list via tool_search, then call it (one queue entry per request).
				(s) => (s.tools.includes("tool_search") && !s.tools.includes("vault_list") ? toolCall("tool_search", { query: "vault_list" }, "ts1") : toolCall("vault_list", {}, "l1")),
				(s) => (s.tools.includes("tool_search") && !s.tools.includes("vault_list") ? toolCall("tool_search", { query: "vault_list" }, "ts1") : toolCall("vault_list", {}, "l1")),
				() => answer("done"),
			],
		});
		writeFakeVault(appDir, { ...seedState(), email: EMAIL } as never);
		expect(await saveVault(client, { enabled: true, folders: [] })).toMatchObject({ ok: true });
		expect(await settings(client, (v) => v.enabled)).toMatchObject({ folders: [] });
		expect(await client.request({ type: "vault_unlock", password: MASTER })).toMatchObject({ ok: true });
		await client.request({ type: "submit", conversationId: root, text: "list", requestId: "a" });
		const r = await waitFor(() => results(client, root).find((x) => x.callId === "l1"), 15_000, "vault_list");
		expect(r.isError).toBe(true);
		expect(JSON.stringify(r)).toContain("shared no Bitwarden folders with the agent; they can add folders in Settings → Vault");
		expect(JSON.stringify(r)).not.toContain(API_TOKEN);
	});

	it("a server set by hand and never picked here is kept: the API key goes only where bw already points", async () => {
		const { client, appDir } = await start();
		writeFakeVault(appDir, { ...readFakeVault(appDir), serverUrl: "https://hand.set.example" } as never);
		expect(await client.request({ type: "settings_get", section: "vault" })).toMatchObject({ ok: true });
		expect(await settings(client, (v) => v.account.serverUrl === "https://hand.set.example")).toMatchObject({ server: { kind: "custom", url: "https://hand.set.example" } });
		expect(await client.request({ type: "vault_login", clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })).toMatchObject({ ok: true });
		expect(readFakeVault(appDir)).toMatchObject({ loggedIn: true, serverUrl: "https://hand.set.example" });
		expect(runs(appDir).some((r) => r.argv.includes("config"))).toBe(false);
	});

	it("turning the vault off fails a call parked on the unlock with the not-set-up text, and the run ends", async () => {
		const { client, root, appDir } = await start({
			steps: [
				// The vault tools start deferred: load vault_list via tool_search, then call it (one queue entry per request).
				(s) => (s.tools.includes("tool_search") && !s.tools.includes("vault_list") ? toolCall("tool_search", { query: "vault_list" }, "ts1") : toolCall("vault_list", {}, "p1")),
				(s) => (s.tools.includes("tool_search") && !s.tools.includes("vault_list") ? toolCall("tool_search", { query: "vault_list" }, "ts1") : toolCall("vault_list", {}, "p1")),
				() => answer("after"),
			],
		});
		writeFakeVault(appDir, { ...seedState(), email: EMAIL } as never);
		expect(await saveVault(client, { enabled: true })).toMatchObject({ ok: true });
		await vaultFrame(client, (v) => v.state === "locked");
		await client.request({ type: "submit", conversationId: root, text: "list", requestId: "a" });
		await vaultFrame(client, (v) => v.waiting.length === 1);
		expect(await saveVault(client, { enabled: false })).toMatchObject({ ok: true });
		const r = await waitFor(() => results(client, root).find((x) => x.callId === "p1"), 15_000, "parked call result");
		expect(r.isError).toBe(true);
		expect(JSON.stringify(r)).toContain("not set up");
		await vaultFrame(client, (v) => v.state === "absent" && v.waiting.length === 0);
		await waitFor(
			() => client.frames.some((f) => f.type === "live" && f.conversationId === root && f.live.status === "idle" && results(client, root).length > 0),
			15_000,
			"run back to idle",
		);
		expect(JSON.stringify(results(client, root))).not.toContain(API_TOKEN);
	});

	it("rejects bad settings with fixed messages", async () => {
		const { client } = await start();
		for (const patch of [{ idleMinutes: 0 }, { sshTtlMinutes: 1.5 }, { server: { kind: "custom", url: "http://evil.example" } }, { server: { kind: "custom", url: "https://u:p@x.example" } }, { server: { kind: "mars" } }, { folders: "jeffi" }]) {
			expect(await saveVault(client, patch as never), JSON.stringify(patch)).toMatchObject({ ok: false });
		}
		// The owner is told why (the parse error is a SettingsError, which the generic save turns into the ack's text).
		expect(await saveVault(client, { idleMinutes: 0 })).toMatchObject({ ok: false, error: expect.stringMatching(/idleMinutes must be a whole number of minutes/) });
		expect(await client.request({ type: "vault_login", clientId: "", clientSecret: "x" })).toMatchObject({ ok: false });
	});

	it("the agent's own tools cannot read or write jeffi.sqlite or bw's data", async () => {
		const { dataDir, guard } = await start();
		const paths = secretPaths({ dataDir, hosts: [] });
		expect(paths.find((p) => p.path === join(dataDir, "jeffi.sqlite"))).toMatchObject({ readForbidden: true });
		expect(paths.find((p) => p.path === join(dataDir, "bw"))).toMatchObject({ readForbidden: true });
		const file = join(dataDir, "jeffi.sqlite");
		const verdicts = [
			guard.evaluate({ tool: "write", arguments: { path: file, content: "x" }, origin: "interactive", conversationId: "1", callId: "w" }),
			guard.evaluate({ tool: "bash", arguments: { command: `echo '{}' > ${file}` }, origin: "interactive", conversationId: "1", callId: "b" }),
			guard.evaluate({ tool: "read", arguments: { path: file }, origin: "interactive", conversationId: "1", callId: "r" }),
			guard.evaluate({ tool: "bash", arguments: { command: `cat ${join(dataDir, "bw", "data.json")}` }, origin: "interactive", conversationId: "1", callId: "c" }),
		];
		for (const v of verdicts) expect(v).toMatchObject({ action: "deny" });
	});
});
