/**
 * Settings → Export / Import (src/api/export-api.ts, src/store/export.ts): the file never holds a secret, a round trip
 * restores the settings, an import applies every section or none, and it cannot do what the screens refuse (the policy
 * floors, unknown sections).
 */
import { defaultPolicyDoc } from "../src/guard/policy.ts";
import { HA_SECTION, VOICE_SECTION } from "../src/ha/settings.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PolicyDoc } from "@jeffi/shared/protocol";
import type { App } from "../src/app.ts";
import { GENERAL_SECTION } from "../src/config/general.ts";
import { POLICY_SECTION } from "../src/config/policy.ts";
import { loadGuard } from "../src/config/guard.ts";
import { MCP_SECTION } from "../src/mcp/ui-store.ts";
import { NOTIFY_SECTION } from "../src/notify/settings.ts";
import { SEARCH_SECTION } from "../src/mcp/web-access.ts";
import { VAULT_SECTION } from "../src/vault/settings.ts";
import type { SettingsExport } from "../src/store/export.ts";
import { boot, fauxModels, removeDir, sessionCookie, TEST_ADMIN, tempDir, testConfig } from "./helpers.ts";
import { auditFilesText } from "./secret-leaks.ts";

const apps: App[] = [];
const dirs: string[] = [];
afterEach(async () => {
	for (const a of apps.splice(0)) await a.close();
	for (const d of dirs.splice(0)) await removeDir(d);
});

async function start(): Promise<{ app: App; dir: string; cookie: string }> {
	const dir = await tempDir("jeffi-export-");
	dirs.push(dir);
	const app = await boot({ dataDir: dir, guard: await loadGuard(testConfig(dir)), faux: fauxModels() });
	apps.push(app);
	return { app, dir, cookie: await sessionCookie(app.url) };
}

async function exportFile(app: App, cookie: string): Promise<{ text: string; file: SettingsExport; res: Response }> {
	const res = await fetch(`${app.url}/api/settings/export`, { headers: { cookie } });
	const text = await res.text();
	return { text, file: JSON.parse(text) as SettingsExport, res };
}

async function importFile(app: App, cookie: string, document: unknown, dryRun: boolean, extra: Record<string, string> = {}) {
	const res = await fetch(`${app.url}/api/settings/import`, { method: "POST", headers: { "Content-Type": "application/json", cookie, ...extra }, body: JSON.stringify({ document, dryRun }) });
	return { status: res.status, body: (await res.json()) as Record<string, any> };
}

const SECRETS = {
	"models/provider/anthropic": "sk-ant-SECRETMODELKEY-0001",
	"models/endpoint/lab": "sk-endpoint-SECRETENDPOINTKEY-0002",
	"search/brave": "BSA-SECRETBRAVEKEY-0003",
	"notify/token": "SECRETNOTIFYTOKEN-0004",
	"mcp/cmdb/header/Authorization": "Bearer SECRETMCPBEARER-0006",
	"mcp/cmdb/env/API_TOKEN": "SECRETMCPENVVALUE-0007",
};
const URL_SECRETS = ["SECRETURLQUERY-0008", "SECRETNTFYTOPIC-0009", "SECRETHEARTBEATSLUG-0010", "SECRETUSERINFO-0011"];

function seed(app: App): void {
	const s = app.runtime.settings;
	for (const [name, value] of Object.entries(SECRETS)) s.secrets.set(name, value);
	s.save(MCP_SECTION, { servers: [{ name: "cmdb", transport: "http", url: `https://mcp.example/mcp?token=${URL_SECRETS[0]}`, headerNames: ["Authorization"], envNames: [], enabled: false }] });
	s.save(NOTIFY_SECTION, { outboundUrl: `https://ntfy.example/${URL_SECRETS[1]}`, outboundFormat: "ntfy", heartbeatUrl: `https://hc.example/ping/${URL_SECRETS[2]}`, heartbeatIntervalSeconds: 120 });
	s.save(GENERAL_SECTION, { ...s.value(GENERAL_SECTION), name: "lab agent", maxTurns: 25 });
}

describe("export", () => {
	it("needs a session, and holds no secret value, no password hash and no session", async () => {
		const { app, dir, cookie } = await start();
		seed(app);
		expect((await fetch(`${app.url}/api/settings/export`)).status).toBe(401);
		const { text, file, res } = await exportFile(app, cookie);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-disposition")).toMatch(/attachment; filename="jeffi-settings-\d{4}-\d{2}-\d{2}\.json"/);

		// Every secret string, the admin's password, its stored hash, the session cookie and the push private key.
		const hashes = (app.runtime.settings.db.prepare("SELECT * FROM users").all() as Record<string, unknown>[]).flatMap((row) => Object.values(row).filter((v): v is string => typeof v === "string" && v.length > 20));
		expect(hashes.length).toBeGreaterThan(0);
		const vapid = app.runtime.settings.secrets.get("push/vapid")!;
		const forbidden = [...Object.values(SECRETS), ...URL_SECRETS, TEST_ADMIN.password, cookie.split("=")[1]!, ...hashes, vapid];
		for (const value of forbidden) expect(text.includes(value), `the export holds ${value.slice(0, 12)}…`).toBe(false);
		// Not even in pieces that matter: the bearer token inside "Bearer <token>".
		expect(text).not.toContain("SECRETMCPBEARER");

		expect(file).toMatchObject({ format: "jeffi-settings", version: 1 });
		expect(Object.keys(file.sections)).toEqual(expect.arrayContaining(["general", "search", "browser", "notify", "instructions", "vault", "models", "roles", "runbooks", "mcp", "policy"]));
		expect(file.sections.general).toMatchObject({ name: "lab agent", maxTurns: 25 });
		// What must be entered again is listed by name; push keys are not (they are made per install).
		const names = file.reenter.map((r) => r.name);
		expect(names).toEqual(expect.arrayContaining(Object.keys(SECRETS)));
		expect(names).not.toContain("push/vapid");
		for (const note of file.reenter) expect(typeof note.what).toBe("string");
		// Addresses that carry a token are cut down or left out.
		expect((file.sections.mcp as { servers: { url: string }[] }).servers[0]!.url).toBe("https://mcp.example/mcp");
		expect(file.sections.notify).toEqual({ outboundFormat: "ntfy", heartbeatIntervalSeconds: 120 });
		expect(file.reenter.some((r) => /heartbeat URL/.test(r.what))).toBe(true);
		expect(file.notIncluded).toContainEqual(expect.stringContaining("Applets with their code, stored data and runs"));
		expect(file.notIncluded).toContainEqual(expect.stringMatching(/^Secret values:.*applet secrets/));
		expect(file.notIncluded).toContain("Voice and applets in Home Assistant (MQTT): turn them on again");
		void dir;
	});
});

describe("import", () => {
	it("restores a file on a fresh install (round trip), applies live, audits, and leaves stored secrets alone", async () => {
		const a = await start();
		seed(a.app);
		a.app.runtime.settings.save(SEARCH_SECTION, { provider: "searxng", url: "https://searx.example" });
		a.app.runtime.settings.save(POLICY_SECTION, { ...defaultPolicyDoc(), grants: { minutes: 30, idleMinutes: 10 } });
		a.app.runtime.settings.save(VAULT_SECTION, { ...VAULT_SECTION.defaults(), enabled: true, folders: ["jeffi"] });
		const { file } = await exportFile(a.app, a.cookie);

		const b = await start();
		b.app.runtime.settings.secrets.set("models/provider/anthropic", "sk-ant-ALREADY-STORED-IN-B");
		b.app.runtime.settings.save(NOTIFY_SECTION, { outboundUrl: "https://own.example/topic-of-b", outboundFormat: "json", heartbeatIntervalSeconds: 60 });
		const before = JSON.stringify(b.app.runtime.settings.value(GENERAL_SECTION));

		// A check changes nothing.
		const check = await importFile(b.app, b.cookie, file, true);
		expect(check.status).toBe(200);
		expect(check.body).toMatchObject({ dryRun: true });
		expect(check.body.sections.map((s: { id: string }) => s.id)).toEqual(expect.arrayContaining(["general", "policy", "mcp", "search"]));
		expect(JSON.stringify(b.app.runtime.settings.value(GENERAL_SECTION))).toBe(before);
		expect(b.app.runtime.settings.revision(GENERAL_SECTION)).toBe(0);

		// The imported vault section goes live like a save does: the Bitwarden server choice reaches `bw config server` too.
		const applySaved = vi.spyOn(b.app.runtime.vaultRuntime, "applySavedSettings");
		const done = await importFile(b.app, b.cookie, file, false);
		expect(done.status, JSON.stringify(done.body)).toBe(200);
		expect(done.body.dryRun).toBe(false);
		expect(applySaved).toHaveBeenCalledOnce();
		const sa = a.app.runtime.settings;
		const sb = b.app.runtime.settings;
		expect(sb.value(GENERAL_SECTION)).toEqual(sa.value(GENERAL_SECTION));
		expect(sb.value(POLICY_SECTION)).toEqual(sa.value(POLICY_SECTION));
		expect(sb.value(SEARCH_SECTION)).toEqual(sa.value(SEARCH_SECTION));
		expect(sb.value(MCP_SECTION).servers[0]).toMatchObject({ name: "cmdb", url: "https://mcp.example/mcp", headerNames: ["Authorization"] });
		// Live: the guard follows the new policy now, the manager has the server (disabled), no restart.
		expect(b.app.runtime.guard.settings!().grants).toEqual({ minutes: 30, idleMinutes: 10 });
		expect(b.app.runtime.brain.mcp.list().map((s) => s.name)).toEqual(["cmdb"]);
		// The vault turns on without a restart.
		expect(b.app.runtime.vaultRuntime.enabled).toBe(true);
		expect(b.app.runtime.vaultRuntime.service.config.folders).toEqual(["jeffi"]);
		// Secrets: the stored one stays, the missing ones are listed by name, and nothing secret was written.
		expect(sb.secrets.get("models/provider/anthropic")).toBe("sk-ant-ALREADY-STORED-IN-B");
		expect(sb.secrets.has("mcp/cmdb/header/Authorization")).toBe(false);
		const missing = (done.body.missingSecrets as { name: string }[]).map((s) => s.name);
		expect(missing).toEqual(expect.arrayContaining(["mcp/cmdb/header/Authorization", "search/brave", "notify/token"]));
		expect(missing).not.toContain("models/provider/anthropic");
		// The addresses the file could not carry stay as B had them.
		expect(sb.value(NOTIFY_SECTION)).toMatchObject({ outboundUrl: "https://own.example/topic-of-b", outboundFormat: "ntfy", heartbeatIntervalSeconds: 120 });
		// Audited in the guard's log by section and key names, never values.
		const trail = await auditFilesText(b.app.runtime.config.dataDir, "owner imported settings (");
		expect(trail).toContain("owner imported settings (");
		expect(trail).not.toContain("lab agent");
	});

	it("takes a 1.x file: what it saved about voice is dropped, and only secrets this version knows are asked for", async () => {
		const a = await start();
		const { file } = await exportFile(a.app, a.cookie);
		const b = await start();
		const known = ["applets/weather_key", "mcp/cmdb/header/Authorization"];
		const reenter = [...known, "gone/token"].map((name) => ({ name, what: "enter it again" }));
		const old = { ...file, reenter, sections: { ha: { mode: "auto", url: "", assistEnabled: false, satelliteMode: "room" } } };
		const done = await importFile(b.app, b.cookie, old, false);
		expect((done.body.missingSecrets as { name: string }[]).map((s) => s.name)).toEqual(known);
		expect(b.app.runtime.settings.value(HA_SECTION)).toEqual({ mode: "auto", url: "" });
		expect(b.app.runtime.settings.value(VOICE_SECTION)).toEqual({ enabled: false });
	});

	it("applies all sections or none: one bad section leaves every other one, and every revision, untouched", async () => {
		const a = await start();
		const { file } = await exportFile(a.app, a.cookie);
		const b = await start();
		const s = b.app.runtime.settings;
		const goodGeneral = { ...(file.sections.general as object), name: "from file", maxTurns: 33 };
		const weaker: PolicyDoc = { ...defaultPolicyDoc(), overrides: [{ match: { host: "prod-1" }, interactive: { forbidden: { prod: "allow" } } as never }] } as PolicyDoc;
		const bad = await importFile(b.app, b.cookie, { ...file, sections: { general: goodGeneral, search: { provider: "searxng", url: "https://searx.example" }, policy: weaker } }, false);
		expect(bad.status).toBe(400);
		expect(bad.body.error).toMatch(/Policy.*forbidden/s);
		expect(bad.body.error).toMatch(/Nothing was imported/);
		for (const section of [GENERAL_SECTION, SEARCH_SECTION, POLICY_SECTION]) expect(s.revision(section), section.id).toBe(0);
		expect(s.value(GENERAL_SECTION).name).not.toBe("from file");
		expect(await auditFilesText(b.app.runtime.config.dataDir)).not.toContain("owner imported settings");

		// The same file without the bad section goes in.
		const good = await importFile(b.app, b.cookie, { ...file, sections: { general: goodGeneral, search: { provider: "searxng", url: "https://searx.example" } } }, false);
		expect(good.status, JSON.stringify(good.body)).toBe(200);
		expect(s.value(GENERAL_SECTION)).toMatchObject({ name: "from file", maxTurns: 33 });
		expect(s.value(SEARCH_SECTION)).toEqual({ provider: "searxng", url: "https://searx.example" });
	});

	it("goes through the same validators as a save: floors, hosts, unknown sections, wrong files", async () => {
		const a = await start();
		const { file } = await exportFile(a.app, a.cookie);
		const b = await start();
		const withSections = (sections: Record<string, unknown>) => ({ ...file, sections });
		const refused: [string, unknown, RegExp][] = [
			["policy: the removed forbidden class named in an override", withSections({ policy: { ...defaultPolicyDoc(), overrides: [{ match: { host: "prod-1" }, interactive: { forbidden: { prod: "allow" } } }] } }), /forbidden/],
			["mcp server with a bad address", withSections({ mcp: { servers: [{ name: "x", transport: "http", url: "ftp://x", headerNames: [], envNames: [], enabled: true }] } }), /http:\/\//],
			["mcp server with bad header names", withSections({ mcp: { servers: [{ name: "x", transport: "http", url: "https://x.example", headerNames: ["bad name"], envNames: [], enabled: true }] } }), /header name/],
			["unknown section", withSections({ hosts: [] }), /does not know/],
			["no sections", withSections({}), /no sections/],
			["another format", { ...file, format: "something-else" }, /not a Jeffi settings file/],
			["another version", { ...file, version: 99 }, /version/],
			["not an object", ["x"], /not a Jeffi settings file/],
			["bad general value", withSections({ general: { ...(file.sections.general as object), maxTurns: 0 } }), /General/],
		];
		for (const [what, doc, error] of refused) {
			const r = await importFile(b.app, b.cookie, doc, false);
			expect(r.status, what).toBe(400);
			expect(r.body.error, what).toMatch(error);
		}
		expect(b.app.runtime.settings.revision(POLICY_SECTION)).toBe(0);
		expect(await auditFilesText(b.app.runtime.config.dataDir)).not.toContain("owner imported settings");
	});

	it("round-trips memory, including incidents with their meta and inc- ids", async () => {
		const a = await start();
		const mem = a.app.runtime.brain.memory;
		mem.create({ kind: "incident", title: "disk full on nas", body: "the backup disk filled up", subjects: ["nas"], meta: { incidentStatus: "resolved", what: "the backup disk filled up", cause: "retention too long", fix: "shortened retention", related: ["inc-20260101-aaa111"] } }, { source: "agent", status: "active", id: "inc-20260210-bbb222", now: 1000, createdAt: 500 });
		mem.upsertNote("lab", "- nginx lives in /etc/nginx", { source: "agent" });
		const { file } = await exportFile(a.app, a.cookie);
		const exported = (file.memory as { entries: { id: string }[] } | undefined)?.entries ?? [];
		expect(exported.map((e) => e.id)).toEqual(expect.arrayContaining(["inc-20260210-bbb222"]));

		const b = await start();
		const done = await importFile(b.app, b.cookie, file, false);
		expect(done.status, JSON.stringify(done.body)).toBe(200);
		const inc = b.app.runtime.brain.memory.get("inc-20260210-bbb222");
		expect(inc).toMatchObject({ kind: "incident", title: "disk full on nas", subjects: ["nas"], status: "active" });
		expect(inc!.meta).toMatchObject({ incidentStatus: "resolved", cause: "retention too long", fix: "shortened retention" });
		expect(b.app.runtime.brain.memory.readNote("lab")?.body).toContain("nginx lives in /etc/nginx");
	});

	it("needs a session, refuses cross-site requests, and defaults to a check when dryRun is not given false", async () => {
		const a = await start();
		const { file } = await exportFile(a.app, a.cookie);
		const b = await start();
		const post = (headers: Record<string, string>, body: unknown) => fetch(`${b.app.url}/api/settings/import`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
		expect((await post({}, { document: file, dryRun: false })).status).toBe(401);
		expect((await post({ cookie: b.cookie, Origin: "https://evil.example" }, { document: file, dryRun: false })).status).toBe(403);
		const r = await post({ cookie: b.cookie }, { document: { ...file, sections: { general: { ...(file.sections.general as object), name: "x" } } } });
		expect(((await r.json()) as { dryRun: boolean }).dryRun).toBe(true);
		expect(b.app.runtime.settings.revision(GENERAL_SECTION)).toBe(0);
		expect((await post({ cookie: b.cookie }, { nothing: 1 })).status).toBe(400);
	});

	it("persists normalized MCP servers, rejects mcpNamespace collisions, and marks mismatched sourced servers notInstalled across dataDirs or version upgrades", async () => {
		const { mcpView } = await import("../src/mcp/api.ts");
		const a = await start();
		const { file } = await exportFile(a.app, a.cookie);
		const b = await start();

		// 1) Namespace collision (`my-srv` vs `my_srv`) is rejected.
		const collision = await importFile(
			b.app,
			b.cookie,
			{
				...file,
				sections: {
					mcp: {
						servers: [
							{ name: "my-srv", transport: "http", url: "https://one.example/mcp", headerNames: [], envNames: [], enabled: false },
							{ name: "my_srv", transport: "http", url: "https://two.example/mcp", headerNames: [], envNames: [], enabled: false },
						],
					},
				},
			},
			false,
		);
		expect(collision.status).toBe(400);
		expect(collision.body.error).toMatch(/shares its tool names/);

		// 2) Pre-install `npm:acme-mcp@1.0.0` in B's dataDir, then import:
		//    - `acme` upgraded to `npm:acme-mcp@2.0.0` with A's absolute paths + uncleaned `suggestedEnv` + missing `command`
		//    - `fresh` (`npm:fresh-mcp@1.0.0`) never installed on B, carrying A's `"node"` command and `/machine-a/...` args
		//    - `oauthsrv` with stale `headerNames` under `auth: "oauth"`
		// Seed a valid local 1.0.0 install via a stubbed McpInstaller on B's dataDir.
		const { McpInstaller } = await import("../src/mcp/installer.ts");
		const { mkdirSync, writeFileSync } = await import("node:fs");
		const { join } = await import("node:path");
		const seeded = new McpInstaller({
			dataDir: b.dir,
			run: async (_cmd, _args, { cwd }) => {
				const pkg = join(cwd, "node_modules", "acme-mcp");
				mkdirSync(pkg, { recursive: true });
				writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "acme-mcp", version: "1.0.0", bin: { "acme-mcp": "cli.mjs" } }));
				writeFileSync(join(pkg, "cli.mjs"), "process.exit(0);");
			},
		});
		await seeded.install("acme", { source: "npm:acme-mcp@1.0.0" });
		await expect(b.app.runtime.brain.mcp.installer!.matches("acme", { source: "npm:acme-mcp@1.0.0" })).resolves.toBe(true);

		const imported = await importFile(
			b.app,
			b.cookie,
			{
				...file,
				sections: {
					mcp: {
						servers: [
							{
								name: "acme",
								transport: "stdio",
								args: ["/machine-a/mcp/installed/acme/node_modules/acme-mcp/cli.mjs"],
								headerNames: ["X-Ignored"],
								envNames: [],
								enabled: true,
								source: { source: " npm:acme-mcp@2.0.0 " },
								suggestedEnv: ["VALID_KEY", "bad lower", "123_BAD"],
							},
							{
								name: "fresh",
								transport: "stdio",
								command: "node",
								args: ["/machine-a/mcp/installed/fresh/node_modules/fresh-mcp/cli.mjs"],
								headerNames: [],
								envNames: [],
								enabled: true,
								source: { source: "npm:fresh-mcp@1.0.0" },
							},
							{
								name: "oauthsrv",
								transport: "http",
								url: "https://oauth.example/mcp",
								auth: "oauth",
								headerNames: ["Authorization"],
								envNames: [],
								enabled: false,
							},
						],
					},
				},
			},
			false,
		);
		expect(imported.status, JSON.stringify(imported.body)).toBe(200);

		const saved = b.app.runtime.settings.value(MCP_SECTION).servers;
		const savedAcme = saved.find((s) => s.name === "acme")!;
		const savedOauth = saved.find((s) => s.name === "oauthsrv")!;
		expect(savedAcme.command).toBe("node");
		expect(savedAcme.headerNames).toEqual([]);
		expect(savedAcme.source).toEqual({ source: "npm:acme-mcp@2.0.0" });
		expect(savedAcme.suggestedEnv).toEqual(["VALID_KEY"]);
		expect(savedOauth.headerNames).toEqual([]);

		await b.app.runtime.brain.mcp.ready();
		const views = (await mcpView(b.app.runtime)).servers;
		expect(views.find((s) => s.name === "acme")).toMatchObject({ status: "failed", notInstalled: true, lastError: "not installed on disk — Update to install" });
		expect(views.find((s) => s.name === "fresh")).toMatchObject({ status: "failed", notInstalled: true, lastError: "not installed on disk — Update to install" });
	});
});
