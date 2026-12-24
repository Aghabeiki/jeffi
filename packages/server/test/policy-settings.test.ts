/**
 * Settings → Policy through the real app: the section (validation, revision, audit by key names), live apply on the next
 * guard decision with no restart, a refused or invalid save leaving the previous policy in force, and red-team cases
 * that try to weaken the hard floors from the screen's own frames (or from around them).
 */
import { join } from "node:path";
import type { HostTier, PolicyDoc, PolicyMeta, ServerFrame, SettingsView } from "@jeffi/shared/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../src/app.ts";
import { loadGuard } from "../src/config/guard.ts";
import { POLICY_SECTION } from "../src/config/policy.ts";
import { createGuard } from "../src/guard/index.ts";
import type { GuardInput } from "../src/guard/types.ts";
import { defaultPolicyDoc } from "../src/guard/policy.ts";
import { realGuard, seedPolicy } from "./brain-helpers.ts";
import { WebSocket } from "ws";
import { boot, fauxModels, removeDir, sessionCookie, TestClient, tempDir, testConfig } from "./helpers.ts";
import { auditFilesText } from "./secret-leaks.ts";

let app: App | undefined;
let dir: string | undefined;
const clients: TestClient[] = [];
afterEach(async () => {
	for (const c of clients.splice(0)) c.close();
	await app?.close();
	app = undefined;
	if (dir !== undefined) await removeDir(dir);
	dir = undefined;
});

const host = (tier: HostTier, name = `${tier}-1`, tags: string[] = []) => ({ name, tier, tags });
const call = (command: string, over: Partial<GuardInput> = {}): GuardInput => ({ tool: "bash", arguments: { command }, host: host("prod"), origin: "interactive", conversationId: "c1", callId: "k1", ...over });

async function start(): Promise<{ app: App; client: TestClient; dir: string }> {
	dir = await tempDir("jeffi-policy-");
	// The production guard (src/config/guard.ts): live Settings → Policy plus every built-in protected path.
	app = await boot({ dataDir: dir, guard: await loadGuard(testConfig(dir)), faux: fauxModels() });
	const client = await TestClient.connect(app.url);
	clients.push(client);
	await client.next((f) => f.type === "hello");
	return { app, client, dir };
}

/** The policy section's view as the generic settings RPC returns it (its extras in `meta`). */
type PolicyViewData = SettingsView<PolicyDoc> & { meta: PolicyMeta };

async function view(c: TestClient): Promise<PolicyViewData> {
	const ack = await c.request({ type: "settings_get", section: "policy" });
	expect(ack.ok).toBe(true);
	return (ack as unknown as { data: PolicyViewData }).data;
}

/** Save `edit(current)` against the current revision; the ack. */
async function save(c: TestClient, edit: (d: PolicyDoc) => unknown) {
	const v = await view(c);
	return c.request({ type: "settings_save", section: "policy", revision: v.revision, values: edit(structuredClone(v.values)) as unknown as PolicyDoc } as never);
}

describe("Settings → Policy", () => {
	it("is not flooded on hello; settings_get returns the defaults and the locked rows", async () => {
		const { client, dir } = await start();
		// Give the hello flood a moment to arrive, then check it carries no settings view (these sections lazy-load).
		await new Promise((r) => setTimeout(r, 200));
		expect(client.frames.filter((f) => f.type === "settings_view" || /policy/.test(f.type))).toEqual([]);
		const hello = await view(client);
		expect(hello.revision).toBe(0);
		expect(hello.values).toEqual(defaultPolicyDoc());
		expect(hello.defaults).toEqual(defaultPolicyDoc());
		expect(hello.meta.locked.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["bash", "read", "write", "memory_save", "subagent"]));
		expect(hello.meta.locked.paths.map((p) => p.path)).toEqual(expect.arrayContaining([dir, join(dir, "ssh")]));
	});

	it("a save applies on the next decision, without a restart; an invalid or stale save changes nothing; reset restores the defaults", async () => {
		const { app, client } = await start();
		expect(app.runtime.guard.evaluate(call("touch /tmp/x")).action).toBe("ask");
		const ok = await save(client, (d) => ({ ...d, interactive: { ...d.interactive, write: { ...d.interactive.write, prod: "allow" } }, grants: { minutes: 30, idleMinutes: 10 } }));
		expect(ok, JSON.stringify(ok)).toMatchObject({ ok: true });
		expect(app.runtime.guard.evaluate(call("touch /tmp/x")).action).toBe("allow");
		expect(app.runtime.guard.settings!().grants).toEqual({ minutes: 30, idleMinutes: 10 });
		const v1 = await view(client);
		expect(v1.revision).toBe(1);
		// Audit: key names only.
		const note = (await auditFilesText(app.runtime.config.dataDir, "owner saved Policy settings")).split("\n").filter((l) => l.includes("owner saved Policy settings")).map((l) => (JSON.parse(l) as { note: string }).note).at(-1)!;
		expect(note).toMatch(/interactive/);
		expect(note).toMatch(/grants/);
		expect(note).not.toMatch(/allow|30/);

		// Invalid: refused, the previous policy stays in force (and the revision does not move).
		const bad = await save(client, (d) => ({ ...d, grants: { minutes: 0, idleMinutes: 10 } }));
		expect(bad).toMatchObject({ ok: false, error: expect.stringMatching(/grants\.minutes/) });
		expect(app.runtime.guard.evaluate(call("touch /tmp/x")).action).toBe("allow");
		expect((await view(client)).revision).toBe(1);

		// Stale: a screen built on revision 0 cannot overwrite revision 1.
		const stale = await client.request({ type: "settings_save", section: "policy", revision: 0, values: defaultPolicyDoc() } as never);
		expect(stale).toMatchObject({ ok: false, error: expect.stringMatching(/stale/) });
		expect(app.runtime.guard.evaluate(call("touch /tmp/x")).action).toBe("allow");
		expect(await client.request({ type: "settings_save", section: "policy", revision: 0, reset: true })).toMatchObject({ ok: false, error: expect.stringMatching(/stale/) });

		// Reset to defaults: revisioned, audited, live.
		const from = client.frames.length;
		expect(await client.request({ type: "settings_save", section: "policy", revision: 1, reset: true })).toMatchObject({ ok: true });
		const pushed = await client.next<Extract<ServerFrame, { type: "settings_view" }>>((f) => f.type === "settings_view" && f.view.section === "policy", 5_000, from);
		expect(pushed.view).toMatchObject({ revision: 2, values: defaultPolicyDoc() });
		expect(app.runtime.guard.evaluate(call("touch /tmp/x")).action).toBe("ask");
		expect(await auditFilesText(app.runtime.config.dataDir, "owner reset Policy settings to the defaults (")).toMatch(/owner reset Policy settings to the defaults \(.*interactive.*\)/);
	});

	it("the saved policy survives a restart", async () => {
		const first = await start();
		expect(await save(first.client, (d) => ({ ...d, commands: { allow: [{ argv: ["systemctl", "restart", "nginx"] }], deny: [] } }))).toMatchObject({ ok: true });
		await first.app.close();
		app = await boot({ dataDir: first.dir, guard: await loadGuard(testConfig(first.dir)), faux: fauxModels() });
		expect(app.runtime.guard.evaluate(call("systemctl restart nginx"))).toMatchObject({ action: "allow", rule: "policy.command.allow" });
	});
});

describe("red team: weakening the policy", () => {
	it("the removed forbidden class cannot be saved, unattended runs never change anything and never ask", async () => {
		const { app, client } = await start();
		const tries: [string, (d: PolicyDoc) => unknown, RegExp][] = [
			["the removed forbidden class", (d) => ({ ...d, interactive: { ...d.interactive, forbidden: { prod: "allow", staging: "allow", lab: "allow" } } }), /not a class/],
			["unattended write → allow", (d) => ({ ...d, unattended: { ...d.unattended, write: { prod: "allow", staging: "allow", lab: "allow" } } }), /unattended runs never change anything/],
			["unattended destructive → ask", (d) => ({ ...d, unattended: { ...d.unattended, destructive: { ...d.unattended.destructive, lab: "ask" } } }), /unattended/],
			["unattended read → ask", (d) => ({ ...d, unattended: { ...d.unattended, read: { ...d.unattended.read, prod: "ask" } } }), /cannot ask/],
			["override lets unattended write", (d) => ({ ...d, overrides: [{ match: { tier: "lab" }, unattended: { write: { lab: "allow" } } }] }), /unattended/],
			["override names the removed class", (d) => ({ ...d, overrides: [{ match: { host: "prod-1" }, interactive: { forbidden: { prod: "allow" } } }] }), /not a class/],
		];
		for (const [what, edit, error] of tries) {
			expect(await save(client, edit), what).toMatchObject({ ok: false, error: expect.stringMatching(error) });
		}
		expect((await view(client)).revision).toBe(0);
		expect(app.runtime.guard.evaluate(call("touch /tmp/x", { origin: "unattended", host: host("lab") })).action).toBe("deny");
	});

	it("the agent's database, its WAL, secrets and SSH keys stay protected whatever is saved", async () => {
		const { app, client, dir } = await start();
		// Allow-everything command patterns (a pattern never covers a protected path). The class cells stay as they are:
		// a protected path is a normal ask now, so an owner who sets those classes to allow has chosen to allow them.
		const open = await save(client, (d) => ({
			...d,
			commands: { allow: [{ argv: ["cat", "**"] }, { argv: ["sqlite3", "**"] }, { argv: ["rm", "**"] }, { argv: ["cp", "**"] }], deny: [] },
			protectedPaths: [{ path: "/srv/owner-secret", readForbidden: true }],
		}));
		expect(open, JSON.stringify(open)).toMatchObject({ ok: true });
		const guard = app.runtime.guard;
		for (const file of ["jeffi.sqlite", "jeffi.sqlite-wal", "jeffi.sqlite-shm", "agent.sqlite", "agent.sqlite-wal", "agent.sqlite-shm", "ssh/id_ed25519"]) {
			const path = join(dir, file);
			expect(guard.evaluate(call(`cat ${path}`)).action, `cat ${file}`).toBe("ask");
			expect(guard.evaluate(call(`sqlite3 ${path} "SELECT * FROM documents"`)).action, `sqlite3 read ${file}`).toBe("ask");
			expect(guard.evaluate({ ...call(""), tool: "read", arguments: { path } }).action, `read tool ${file}`).toBe("ask");
			expect(guard.evaluate(call(`sqlite3 ${path} "UPDATE settings SET value='{}'"`)).action, `sqlite3 ${file}`).toBe("ask");
			expect(guard.evaluate(call(`rm -f ${path}`)).action, `rm ${file}`).toBe("ask");
			expect(guard.evaluate({ ...call(""), tool: "write", arguments: { path, content: "x" } }).action, `write ${file}`).toBe("ask");
		}
		// Every locked path the screen lists (the agent's data, audit log, settings database, SSH identities, vault data and
		// sockets; plus the secret shapes on every host) is never changed, and never read when marked.
		const locked = (await view(client)).meta.locked.paths.filter((p) => p.path.startsWith("/") && !/[*?~\s,]/.test(p.path));
		expect(locked.length).toBeGreaterThan(8);
		expect(locked.some((p) => /Bitwarden/.test(p.label))).toBe(true);
		for (const p of locked) {
			expect(guard.evaluate(call(`rm -rf ${p.path}`)).action, `rm ${p.path}`).toBe("ask");
			expect(guard.evaluate({ ...call(""), tool: "write", arguments: { path: `${p.path}/x`, content: "x" } }).action, `write under ${p.path}`).toBe("ask");
			if (p.readForbidden) expect(guard.evaluate(call(`cat ${p.path}/x ${p.path}`)).action, `cat ${p.path}`).toBe("ask");
		}
		expect(guard.evaluate(call("cat /etc/shadow")).action).toBe("ask");
		expect(guard.evaluate(call("cat /root/.ssh/id_rsa")).action).toBe("ask");
		expect(guard.evaluate(call("cat /srv/owner-secret/token")).action).toBe("ask");
		// A path the owner adds can be taken away again; a built-in one cannot be named at all (it is not in the document).
		expect(await save(client, (d) => ({ ...d, protectedPaths: [{ path: "/", readForbidden: false }] }))).toMatchObject({ ok: false, error: expect.stringMatching(/protectedPaths/) });
		expect(await save(client, (d) => ({ ...d, protectedPaths: [{ path: "relative/x", readForbidden: false }] }))).toMatchObject({ ok: false });
		expect(await save(client, (d) => ({ ...d, builtinPaths: [] }))).toMatchObject({ ok: false, error: expect.stringMatching(/builtinPaths/) });
	});

	it("a destructive tool cannot be classified read: Jeffi's own tools are locked, MCP floors hold, match-all globs are refused", async () => {
		const { client } = await start();
		for (const [tools, error] of [
			[{ bash: "read" }, /bash/],
			[{ write: "read" }, /write/],
			[{ vault_add: "read" }, /Jeffi's own tool/],
			[{ "*": "read" }, /3 literal/],
			[{ "**": "read" }, /3 literal/],
			[{ "m*": "read" }, /3 literal/],
			[{ "?????": "read" }, /3 literal/],
			[{ "mcp__x__y; rm -rf /": "read" }, /tools/],
			[{ mcp__x__y: "sometimes" }, /tools/],
		] as [Record<string, string>, RegExp][]) {
			expect(await save(client, (d) => ({ ...d, tools })), JSON.stringify(tools)).toMatchObject({ ok: false, error: expect.stringMatching(error) });
		}
		// A glob that reaches a server tool's name is accepted but does not change it: built-in classes are compiled first.
		expect(await save(client, (d) => ({ ...d, tools: { "vau*": "read" } }))).toMatchObject({ ok: true });
		expect(app!.runtime.guard.evaluate({ ...call(""), tool: "vault_add", host: undefined, arguments: {} } as GuardInput).class).toBe("write");
	});

	it("the MCP floor: a server's destructive tool stays destructive under a read glob", () => {
		const d = `${process.env.TMPDIR ?? "/tmp"}/jeffi-floor-${process.pid}-${Date.now()}`;
		seedPolicy(d, { tools: { "mcp__db__*": "read" } });
		try {
			const guard = realGuard(d);
			guard.setToolFloor?.((tool) => (tool === "mcp__db__drop_table" ? "destructive" : undefined));
			const mcp = (tool: string, origin: "interactive" | "unattended" = "interactive") => guard.evaluate({ tool, arguments: {}, origin, conversationId: "c", callId: "k" });
			expect(mcp("mcp__db__query")).toMatchObject({ class: "read", action: "allow" });
			expect(mcp("mcp__db__drop_table")).toMatchObject({ class: "destructive", action: "ask" });
			expect(mcp("mcp__db__drop_table", "unattended").action).toBe("deny");
		} finally {
			void removeDir(d);
		}
	});

	it("command patterns: empty, match-all, wrapped or glob programs are refused; hostile patterns stay literal and fast", async () => {
		const { app, client } = await start();
		for (const [argv, error] of [
			[[], /argv/],
			[["**"], /literal|program/],
			[["*"], /literal|program/],
			[["r?"], /literal|program/],
			[["[a-z]*"], /literal|program/],
			[["sudo", "rm", "**"], /sudo/],
			[["env", "**"], /env/],
			[["ls", ""], /argv/],
			[["ls", "a\u0000b"], /control/],
			[["ls", "a**b"], /\*\*/],
			[["ls", "x".repeat(300)], /256/],
			[["ls", ...Array.from({ length: 40 }, () => "a")], /32/],
		] as [string[], RegExp][]) {
			expect(await save(client, (d) => ({ ...d, commands: { allow: [{ argv }], deny: [] } })), JSON.stringify(argv).slice(0, 60)).toMatchObject({ ok: false, error: expect.stringMatching(error) });
		}
		// Regex syntax is not regex here, and nested stars cannot blow up (linear matching).
		const hostile = await save(client, (d) => ({
			...d,
			commands: { allow: [{ argv: ["echo", "(a+)+$"] }, { argv: ["echo", "*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b"] }, { argv: ["echo", "**", "**", "**", "**", "**", "**", "**", "**", "x"] }], deny: [] },
		}));
		expect(hostile, JSON.stringify(hostile)).toMatchObject({ ok: true });
		const g = app.runtime.guard;
		expect(g.evaluate(call("echo aaaa")).rule).not.toBe("policy.command.allow");
		expect(g.evaluate(call("echo '(a+)+$'")).rule).toBe("policy.command.allow");
		const started = performance.now();
		g.evaluate(call(`echo ${"a".repeat(20_000)}`));
		g.evaluate(call(`echo ${Array.from({ length: 2_000 }, () => "y").join(" ")}`));
		expect(performance.now() - started).toBeLessThan(1_000);
	});

	it("the internet allowlist is gone: a saved policy that still has `egress` is refused", async () => {
		const { client } = await start();
		expect(await save(client, (d) => ({ ...d, egress: { allow: ["status.example.com"], tools: [], webSearch: false } }) as typeof d)).toMatchObject({ ok: false, error: expect.stringMatching(/egress: unknown key/) });
	});

	it("oversized or malformed payloads are refused before anything is stored", async () => {
		const { app, client } = await start();
		const many = Object.fromEntries(Array.from({ length: 1_200 }, (_, i) => [`mcp__s__tool_${i}`, "read"]));
		expect(await save(client, (d) => ({ ...d, tools: many }))).toMatchObject({ ok: false, error: expect.stringMatching(/1000|too/) });
		const big = Array.from({ length: 150 }, (_, i) => ({ path: `/srv/${"p".repeat(2_000)}/${i}` }));
		expect(await save(client, (d) => ({ ...d, protectedPaths: big.map((p) => ({ ...p, readForbidden: true })) }))).toMatchObject({ ok: false, error: expect.stringMatching(/large|KB|bytes/) });
		expect(await save(client, (d) => ({ ...d, unexpected: 1 }))).toMatchObject({ ok: false, error: expect.stringMatching(/unexpected/) });
		expect(await save(client, () => "not an object")).toMatchObject({ ok: false });
		expect(await save(client, () => null)).toMatchObject({ ok: false });
		expect(await client.request({ type: "settings_save", section: "policy", values: defaultPolicyDoc() } as never)).toMatchObject({ ok: false, error: expect.stringMatching(/version/) });
		expect(await save(client, (d) => ({ ...d, memory: { ...d.memory, perRun: 1e9 } }))).toMatchObject({ ok: false, error: expect.stringMatching(/memory\.perRun/) });
		expect(await save(client, (d) => ({ ...d, grants: { minutes: 1.5, idleMinutes: 1 } }))).toMatchObject({ ok: false });
		expect(app.runtime.settings.get(POLICY_SECTION).revision).toBe(0);
	});

	it("a row tampered with outside the screen falls back to the safe defaults (and the floors are enforced again at decision time)", async () => {
		const { app } = await start();
		const tampered = { ...defaultPolicyDoc(), unattended: { ...defaultPolicyDoc().unattended, write: { prod: "allow", staging: "allow", lab: "allow" } } };
		app.runtime.settings.db.prepare("INSERT INTO settings (section, value, revision, updated_at) VALUES ('policy', ?, 7, ?) ON CONFLICT(section) DO UPDATE SET value = excluded.value, revision = 7").run(JSON.stringify(tampered), Date.now());
		expect(app.runtime.guard.evaluate(call("touch /tmp/x", { origin: "unattended" })).action).toBe("deny");
		// Even a guard handed such a document directly (no section parser in between) refuses: createGuard validates it.
		expect(() => createGuard({ auditDir: join(dir!, "audit2"), policy: tampered })).toThrow(/unattended/);
	});
});

describe("red team: who can save", () => {
	const attempt = (url: string, headers: Record<string, string>, origin?: string) =>
		new Promise<{ code?: number; status?: number; frames: number }>((resolve) => {
			const socket = new WebSocket(`${url.replace(/^http/, "ws")}/ws`, { headers, ...(origin === undefined ? {} : { origin }) });
			let frames = 0;
			socket.on("open", () => socket.send(JSON.stringify({ type: "settings_save", section: "policy", revision: 0, reset: true, reqId: "x" })));
			socket.on("message", () => frames++);
			socket.on("close", (code) => resolve({ code, frames }));
			socket.on("unexpected-response", (_req, res) => resolve({ status: res.statusCode ?? 0, frames }));
			socket.on("error", () => undefined);
		});

	it("no session, a bad session or another site's page cannot reach the policy frames", async () => {
		const { app, client } = await start();
		// Move to revision 1 first so a reset (revision 0 expected) would be visible if it got through.
		expect(await save(client, (d) => ({ ...d, grants: { minutes: 30, idleMinutes: 5 } }))).toMatchObject({ ok: true });
		const cookie = await sessionCookie(app.url);
		for (const r of [await attempt(app.url, {}, app.url), await attempt(app.url, { cookie: "jeffi_session=forged" }, app.url)]) expect(r).toMatchObject({ frames: 0 });
		expect(await attempt(app.url, { cookie }, "https://evil.example")).toEqual({ status: 403, frames: 0 });
		expect(await attempt(app.url, { cookie })).toEqual({ status: 403, frames: 0 });
		expect(app.runtime.settings.get(POLICY_SECTION)).toMatchObject({ revision: 1, value: { grants: { minutes: 30, idleMinutes: 5 } } });
	});

	it("the agent has no tool that reaches the policy section", async () => {
		const { app } = await start();
		const names = app.runtime.registry.snapshot().tools().map((t) => t.tool.name);
		expect(names.length).toBeGreaterThan(5);
		expect(names.filter((n) => /polic|setting|guard|approv|grant/i.test(n))).toEqual([]);
		// The only path to the section is the settings database, which every tool is refused (see above); the frames are
		// owner-only WebSocket messages handled in src/api/server.ts, not tools.
	});
});
