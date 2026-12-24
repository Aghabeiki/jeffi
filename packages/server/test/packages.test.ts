/**
 * Installed Pi packages end to end (src/packages/manager.ts wired through src/harness/runtime.ts and
 * src/api/packages-api.ts): a real local git repository is installed over the WebSocket; its skill joins the runbooks,
 * its provider Settings → Models, its tool the registry; turning it off in Settings → Packages and removing it take
 * all three away live.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { PackagesMeta, PackagesValues, SettingsView } from "@jeffi/shared/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type App, startApp } from "../src/app.ts";
import { loadGuard } from "../src/config/guard.ts";
import { PACKAGES_SECTION } from "../src/packages/store.ts";
import { fauxModels, localHosts, removeDir, tempDir, TestClient, testConfig } from "./helpers.ts";

const EXTENSION = `import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi) {
	if (typeof isToolCallEventType !== "function") throw new Error("no pi-coding-agent shim");
	pi.registerProvider(createProvider({
		id: "demo-cli",
		name: "Demo CLI Provider",
		baseUrl: "process://demo",
		auth: { apiKey: { name: "Demo", check: async () => ({ type: "oauth", source: "Demo CLI" }), resolve: async () => ({ auth: { apiKey: "ext" }, source: "Demo CLI" }) } },
		models: [{ id: "demo-1", name: "Demo 1", api: "openai-completions", provider: "demo-cli", baseUrl: "process://demo", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 4096 }],
		api: openAICompletionsApi(),
	}));
	pi.registerTool({
		name: "demo_ping",
		description: "Ping demo",
		parameters: Type.Object({ target: Type.String() }),
		async execute(_id, params) {
			return { content: [{ type: "text", text: "pong:" + params.target }] };
		},
	});
	pi.registerCommand("demo-status", { description: "status", handler: async () => {} });
}
`;

function makeRepo(repoDir: string): void {
	mkdirSync(join(repoDir, "skills", "demo-triage"), { recursive: true });
	mkdirSync(join(repoDir, "src"), { recursive: true });
	writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "demo-pi-pkg", version: "0.2.0", type: "module", pi: { skills: ["./skills"], extensions: ["./src/index.ts"] } }));
	writeFileSync(join(repoDir, "skills", "demo-triage", "SKILL.md"), "---\nname: demo-triage\ndescription: Demo triage skill\n---\nTriage the demo.\n");
	writeFileSync(join(repoDir, "skills", "demo-triage", "check.txt"), "check me\n");
	writeFileSync(join(repoDir, "src", "index.ts"), EXTENSION);
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repoDir, stdio: "ignore" });
	git("init", "-q", "-b", "main");
	git("add", ".");
	git("commit", "-q", "-m", "demo");
}

describe("installed Pi packages", () => {
	let dir: string;
	let app: App;
	let client: TestClient;
	const source = () => "https://fixtures.example.com/demo-repo";
	const gitMirror = (url: string) => (url.startsWith("https://fixtures.example.com/") ? pathToFileURL(join(dir, url.slice("https://fixtures.example.com/".length))).href : url);
	const toolNames = () => app.runtime.registry.snapshot().tools().map((t) => t.tool.name);
	const catalogHas = async () => (await app.runtime.modelSetup.view()).catalog.some((m) => m.provider === "demo-cli" && m.id === "demo-1");

	beforeAll(async () => {
		dir = await tempDir("jeffi-packages-");
		makeRepo(join(dir, "demo-repo"));
		const data = join(dir, "data");
		app = await startApp({
			config: testConfig(data),
			guard: await loadGuard({ dataDir: data, hosts: [] }),
			port: 0,
			bind: "127.0.0.1",
			modelSetup: fauxModels().setup,
			envFactory: localHosts(data),
			webDist: join(data, "no-web"),
			packages: { gitMirror },
			onReport: () => undefined,
		});
		client = await TestClient.connect(app.url);
	}, 30_000);

	afterAll(async () => {
		client?.close();
		await app?.close();
		await removeDir(dir);
	});

	it("installs a git package: skills, provider and tool go live; disabling and removing take them away", async () => {
		const installed = await client.request({ type: "package_install", source: source() });
		expect(installed.ok, JSON.stringify(installed)).toBe(true);
		const view = (installed as { data: unknown }).data as SettingsView;
		const meta = view.meta as unknown as PackagesMeta;
		expect(meta.packages).toHaveLength(1);
		const [pkg] = meta.packages;
		expect(pkg!.error, pkg!.error).toBeUndefined();
		expect(pkg).toMatchObject({ name: "demo-pi-pkg", version: "0.2.0", kind: "git", enabled: true, skills: ["demo-triage"], providers: [{ id: "demo-cli", name: "Demo CLI Provider", ready: true }], tools: ["demo_ping"], commands: ["demo-status"] });
		expect(meta.claudeConfigDir).toBe(join(dir, "data", "claude"));

		const skills = app.runtime.brain.skills;
		expect(skills.skills.get("demo-triage")).toMatchObject({ source: "package" });
		expect(await skills.read("demo-triage")).toMatchObject({ source: "package", text: expect.stringContaining("Triage the demo.") });
		expect((await skills.read("demo-triage", "check.txt")).text).toBe("check me\n");
		await expect(skills.read("demo-triage", "../../package.json")).rejects.toThrow(/outside/);
		expect(skills.index()).toContain("demo-triage: Demo triage skill");
		expect(await catalogHas()).toBe(true);
		expect((await app.runtime.modelSetup.view()).providers.some((p) => p.id === "demo-cli")).toBe(true);
		expect(toolNames()).toContain("demo_ping");
		expect(toolNames()).toContain("tool_search");

		// Settings → Packages: turning it off is a plain section save.
		const values = view.values as unknown as PackagesValues;
		const saved = await client.request({ type: "settings_save", section: "packages", revision: view.revision, values: { packages: values.packages.map((p) => ({ ...p, enabled: false })) } as never });
		expect(saved.ok, JSON.stringify(saved)).toBe(true);
		expect(skills.skills.has("demo-triage")).toBe(false);
		expect(await catalogHas()).toBe(false);
		expect(toolNames()).not.toContain("demo_ping");

		const removed = await client.request({ type: "package_remove", id: pkg!.id });
		expect(removed.ok, JSON.stringify(removed)).toBe(true);
		expect(((removed as { data: unknown }).data as { meta: PackagesMeta }).meta.packages).toEqual([]);
		expect(existsSync(join(dir, "data", "packages", "installed", pkg!.id))).toBe(false);
		expect(app.runtime.settings.value(PACKAGES_SECTION).packages).toEqual([]);
	}, 60_000);

	it("refuses a bad source with the owner-facing reason", async () => {
		const ack = await client.request({ type: "package_install", source: "--upload-pack=evil" });
		expect(ack.ok).toBe(false);
		expect((ack as { error: string }).error).toMatch(/dash/);
	});
});
