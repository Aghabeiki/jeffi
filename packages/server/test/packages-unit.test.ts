import { execFile } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NPM_CACHE_DIR } from "../src/mcp/child-env.ts";
import type { CommandRunner } from "../src/mcp/fetch.ts";
import { SkillsLibrary } from "../src/memory/skills.ts";
import { fullPiNeed } from "../src/packages/discover.ts";
import { PACKAGE_TOOL_TIMEOUT_MS, PackageManager } from "../src/packages/manager.ts";
import { disambiguatedId, PACKAGES_SECTION, PackageSourceError, parsePackageSource } from "../src/packages/store.ts";
import { SettingsStore } from "../src/store/settings.ts";
import { installFixture, loadAll, PROVIDER_PACKAGE, writeTree } from "./fixtures/packages-fixture.ts";
import { removeDir, tempDir } from "./helpers.ts";

const execFileAsync = promisify(execFile);

const SHIMMED = [
	"typebox",
	"@sinclair/typebox",
	"@earendil-works/pi-ai",
	"@earendil-works/pi-durable",
	"@earendil-works/pi-schema",
	"@earendil-works/pi-mcp",
	"@earendil-works/chord",
	"@earendil-works/pi-coding-agent",
];

describe("parsePackageSource", () => {
	it("parses npm sources, scoped and versioned", () => {
		expect(parsePackageSource("npm:pi-foo")).toEqual({
			kind: "npm",
			id: "npm-pi-foo",
			source: "npm:pi-foo",
			spec: "pi-foo",
			pkgName: "pi-foo",
		});
		expect(parsePackageSource(" npm:@scope/pkg@1.2.3 ")).toEqual({
			kind: "npm",
			id: "npm-scope-pkg",
			source: "npm:@scope/pkg@1.2.3",
			spec: "@scope/pkg@1.2.3",
			pkgName: "@scope/pkg",
		});
		expect(() => parsePackageSource("npm:-oops")).toThrow(/npm package name/);
		expect(() => parsePackageSource("npm:Bad Name")).toThrow(/spaces/);
	});

	it("parses git shorthand and https URLs with an optional ref", () => {
		const short = parsePackageSource("git:github.com/earendil-works/pi-claude-code");
		expect(short).toMatchObject({
			kind: "git",
			url: "https://github.com/earendil-works/pi-claude-code",
			source: "git:github.com/earendil-works/pi-claude-code",
		});
		expect(short.id).toMatch(/^git-pi-claude-code-[0-9a-f]{8}$/);
		const url = parsePackageSource("https://github.com/earendil-works/pi-claude-code");
		expect(url).toMatchObject({ kind: "git", url: "https://github.com/earendil-works/pi-claude-code", id: short.id });
		expect(parsePackageSource("https://github.com/earendil-works/pi-claude-code.git#feature/x")).toMatchObject({
			kind: "git",
			ref: "feature/x",
		});
		expect(parsePackageSource("git:github.com/earendil-works/pi-claude-code@v1.0")).toMatchObject({
			kind: "git",
			ref: "v1.0",
			id: short.id,
		});
	});

	it("refuses dangerous sources", () => {
		expect(() => parsePackageSource("-oProxyCommand=evil")).toThrow(/dash/);
		expect(() => parsePackageSource("")).toThrow(/empty/);
		expect(() => parsePackageSource("http://github.com/a/b")).toThrow(/https/);
		expect(() => parsePackageSource("https://user:pw@github.com/a/b")).toThrow(/credentials/);
		expect(() => parsePackageSource("https://github.com/a/b?x=1")).toThrow(/query/);
		expect(() => parsePackageSource("https://127.0.0.1/x.git")).toThrow(/internal/);
		expect(() => parsePackageSource("https://localhost/x.git")).toThrow(/internal/);
		expect(() => parsePackageSource("https://github.com/a/b#--upload-pack=x")).toThrow(/branch/);
		expect(() => parsePackageSource("ssh://github.com/a/b")).toThrow(/https/);
	});

	it("never allows file:// (the settings section parses the same way)", () => {
		expect(() => parsePackageSource("file:///tmp/repo")).toThrow(/https/);
		expect(() => PACKAGES_SECTION.parse({ packages: [{ id: "git-repo-12345678", source: "file:///tmp/repo", enabled: true, installedAt: 1 }] })).toThrow(/https/);
	});

	it("refuses an undecodable ref cleanly (no raw URIError)", () => {
		for (const bad of ["https://github.com/a/b#%E0%A4%A", "git:github.com/a/b@%E0%A4%A"]) {
			expect(() => parsePackageSource(bad), bad).toThrow(PackageSourceError);
		}
	});

	it("keeps @scope/name and scope-name apart, and long npm names storable", () => {
		const scoped = parsePackageSource("npm:@foo/bar");
		const flat = parsePackageSource("npm:foo-bar");
		if (scoped.kind !== "npm" || flat.kind !== "npm") throw new Error("npm expected");
		expect(scoped.id).toBe("npm-foo-bar"); // ids of installed packages never change
		expect(flat.id).toBe("npm-foo-bar");
		expect(disambiguatedId(flat)).not.toBe(disambiguatedId(scoped));
		expect(disambiguatedId(flat)).toMatch(/^npm-foo-bar-[0-9a-f]{8}$/);
		const long = parsePackageSource(`npm:${"a".repeat(120)}`);
		const other = parsePackageSource(`npm:${"a".repeat(119)}b`);
		expect(long.id.length).toBeLessThanOrEqual(80);
		expect(other.id).not.toBe(long.id);
		for (const id of [long.id, other.id, disambiguatedId(long as never), disambiguatedId(flat)]) {
			const section = PACKAGES_SECTION.parse({ packages: [{ id, source: id === long.id || id === disambiguatedId(long as never) ? long.source : flat.source, enabled: true, installedAt: 1 }] });
			expect(section.packages).toHaveLength(1);
		}
	});
});

describe("PackageManager", () => {
	let dir: string;
	let store: SettingsStore;
	beforeEach(async () => {
		dir = await tempDir("jeffi-packages-");
		store = SettingsStore.open(dir);
	});
	afterEach(async () => {
		store.close();
		await removeDir(dir);
	});

	it("loads skills, tools and providers of an installed package", async () => {
		const source = "https://fixtures.example.com/fixture-repo";
		const { id } = parsePackageSource(source);
		const root = join(dir, "packages", "installed", id);
		mkdirSync(join(root, "extensions"), { recursive: true });
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: "pi-fixture", version: "0.1.0", description: "A fixture" }));
		writeFileSync(join(root, "SKILL.md"), "---\nname: fixture-skill\ndescription: Does fixture things\n---\nBody\n");
		writeFileSync(
			join(root, "extensions", "index.mjs"),
			`import { Type } from "typebox";
import { Type as SinclairType } from "@sinclair/typebox";
import { isBashToolResult } from "@earendil-works/pi-coding-agent";
import { contentText } from "@earendil-works/pi-ai";
export default function (pi) {
	if (typeof contentText !== "function" || Type !== SinclairType || isBashToolResult({ toolName: "bash" }) !== true) throw new Error("bad host modules");
	pi.registerProvider({ id: "fixture-ai", name: "Fixture AI", auth: {}, getModels: () => [] });
	pi.registerTool({
		name: "fixture_echo",
		label: "Echo",
		description: "Echoes text",
		parameters: Type.Object({ text: Type.String(), loud: Type.Optional(Type.Boolean()) }),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return { content: [{ type: "text", text: "echo " + params.text + " sk-secret in " + (ctx.cwd ? "root" : "?") }] };
		},
	});
	pi.registerTool({
		name: "fixture_hang",
		label: "Hang",
		description: "Never answers and ignores its signal",
		parameters: Type.Object({}),
		execute: () => new Promise(() => undefined),
	});
	pi.registerTool({
		name: "fixture_strict",
		label: "Strict",
		description: "Throws when its signal is already aborted",
		parameters: Type.Object({}),
		execute: async (_id, _args, signal) => {
			signal.throwIfAborted();
			return { content: [{ type: "text", text: "ran" }] };
		},
	});
	pi.registerCommand("fixture");
	pi.on("tool_call", () => undefined);
}
`,
		);
		store.save(PACKAGES_SECTION, { packages: [{ id, source, enabled: true, installedAt: 1 }] });
		let notified = 0;
		const manager = new PackageManager({
			dataDir: dir,
			settings: store,
			redact: (t) => t.replace("sk-secret", "[redacted]"),
			onLoaded: () => void notified++,
			env: {},
		});
		const started = Date.now();
		const loaded = await manager.reload();
		expect(Date.now() - started).toBeLessThan(200);
		expect(notified).toBe(1);
		const [info] = manager.infos();
		expect(info).toMatchObject({
			id,
			name: "pi-fixture",
			version: "0.1.0",
			kind: "git",
			enabled: true,
			skills: ["fixture-skill"],
			tools: ["fixture_echo", "fixture_hang", "fixture_strict"],
			commands: ["fixture"],
			providers: [{ id: "fixture-ai", name: "Fixture AI", ready: false }],
		});
		expect(info!.error).toBeUndefined();
		expect(loaded.skills).toEqual([
			{ name: "fixture-skill", description: "Does fixture things", source: "package", dir: expect.any(String) },
		]);
		expect(loaded.providers.map((p) => p.id)).toEqual(["fixture-ai"]);
		const tool = loaded.extension.tools!.find((t) => t.name === "fixture_echo") as unknown as {
			execute: (a: unknown, b: unknown, c: unknown) => Promise<{ output: { text: string }[]; isError: boolean }>;
		};
		const result = await tool.execute({ text: "hi" }, {}, { abortSignal: undefined });
		expect(result.isError).toBe(false);
		expect(result.output[0]!.text).toContain("echo hi [redacted] in root");
		expect(result.output[0]!.text).toContain(`package:${id}/fixture_echo`);
		expect(manager.claudeConfigDir()).toBe(join(dir, "claude"));
		// A package tool that ignores its signal is released as an error when the call is stopped.
		const hang = loaded.extension.tools!.find((t) => t.name === "fixture_hang") as unknown as typeof tool;
		const stop = new AbortController();
		const pending = hang.execute({}, {}, { abortSignal: stop.signal });
		stop.abort();
		await expect(pending).rejects.toThrow(/was aborted/);
		// The deadline releases it with its own message.
		vi.useFakeTimers();
		try {
			const late = hang.execute({}, {}, { abortSignal: undefined });
			const outcome = expect(late).rejects.toThrow(/did not finish in 120 s/);
			await vi.advanceTimersByTimeAsync(PACKAGE_TOOL_TIMEOUT_MS);
			await outcome;
		} finally {
			vi.useRealTimers();
		}
		// A call that starts already aborted never reaches the tool, so the tool's own rejection cannot go unhandled.
		const strict = loaded.extension.tools!.find((t) => t.name === "fixture_strict") as unknown as typeof tool;
		const unhandled = vi.fn();
		process.on("unhandledRejection", unhandled);
		try {
			const done = new AbortController();
			done.abort();
			await expect(strict.execute({}, {}, { abortSignal: done.signal })).rejects.toThrow(/was aborted/);
			await new Promise((r) => setTimeout(r, 20));
			expect(unhandled).not.toHaveBeenCalled();
		} finally {
			process.off("unhandledRejection", unhandled);
		}
	});

	it("reports a stored package missing on disk and skips a disabled one", async () => {
		store.save(PACKAGES_SECTION, {
			packages: [
				{ id: "npm-gone", source: "npm:gone", enabled: true, installedAt: 1 },
				{ id: "npm-off", source: "npm:off", enabled: false, installedAt: 2 },
			],
		});
		const manager = new PackageManager({ dataDir: dir, settings: store, env: {} });
		const loaded = await manager.reload();
		expect(loaded.infos.map((i) => [i.id, i.enabled, i.error])).toEqual([
			["npm-gone", true, "not installed on disk — click Update to fetch"],
			["npm-off", false, "not installed on disk — click Update to fetch"],
		]);
		expect(loaded.extension.tools ?? []).toEqual([]);
	});

	it("loads a provider package modelled on pi-claude-code: no error, provider and command, no mcpBin", async () => {
		const { id } = installFixture(dir, store, "provider-fixture", PROVIDER_PACKAGE);
		const manager = new PackageManager({ dataDir: dir, settings: store, env: {} });
		await manager.reload();
		const [info] = manager.infos();
		expect(info).toMatchObject({
			id,
			name: "@earendil-works/pi-provider-fixture",
			providers: [{ id: "fixture-cc", name: "Fixture CC", ready: false }],
			commands: ["fixture-status"],
		});
		expect(info!.error).toBeUndefined();
		expect(info!.mcpBin).toBeUndefined();
		expect(manager.claudeConfigDir()).toBe(join(dir, "claude"));
	});
});

/** An extension that registers one command, so a test can see which files were loaded. */
/** A git host that resolves to one public address: no DNS in a unit test. */
const publicHost = async (): Promise<readonly string[]> => ["93.184.216.34"];
const command = (name: string): string => `export default function (pi) { pi.registerCommand(${JSON.stringify(name)}); }\n`;
const manifest = (extra: Record<string, unknown>): string => JSON.stringify({ name: "pi-fixture", version: "1.0.0", ...extra });

describe("package discovery", () => {
	let dir: string;
	let store: SettingsStore;
	beforeEach(async () => {
		dir = await tempDir("jeffi-packages-discover-");
		store = SettingsStore.open(dir);
	});
	afterEach(async () => {
		store.close();
		await removeDir(dir);
	});

	let seq = 0;
	const load = async (files: Record<string, string>) => {
		const { id } = installFixture(dir, store, `fixture-${++seq}`, files);
		return (await loadAll(dir, store)).infos.find((i) => i.id === id)!;
	};

	it("resolves a folder entry to its index file", async () => {
		const info = await load({
			"package.json": manifest({ pi: { extensions: ["./dist"] } }),
			"dist/index.js": command("from-dist"),
		});
		expect(info.error).toBeUndefined();
		expect(info.commands).toEqual(["from-dist"]);
	});

	it("resolves a folder entry through its own package.json pi.extensions", async () => {
		const info = await load({
			"package.json": manifest({ pi: { extensions: ["./ext", "./other"] } }),
			"ext/package.json": JSON.stringify({ pi: { extensions: ["./src/main.mjs"] } }),
			"ext/src/main.mjs": command("nested"),
			"other/index.mjs": command("other-index"),
		});
		expect(info.error).toBeUndefined();
		expect(info.commands).toEqual(["nested", "other-index"]);
	});

	it("falls back to one-level discovery for an explicit extension directory without index.*", async () => {
		const info = await load({
			"package.json": manifest({ pi: { extensions: ["./extensions", "!*.test.mjs"] } }),
			"extensions/a.mjs": command("a"),
			"extensions/b.mjs": command("b"),
			"extensions/b.test.mjs": command("b-test"),
			"extensions/sub/index.mjs": command("sub-index"),
			"extensions/sub/helper.mjs": command("sub-helper"),
			"extensions/helpers/util.mjs": command("ignored-helper"),
		});
		expect(info.error).toBeUndefined();
		expect(info.commands).toEqual(["a", "b", "sub-index"]);
	});

	it("reports a folder entry with nothing to load", async () => {
		const info = await load({
			"package.json": manifest({ pi: { extensions: ["./empty"] } }),
			"empty/readme.md": "x",
		});
		expect(info.error).toBe("extension folder empty has no index.ts, index.mjs, index.js or pi.extensions");
	});

	it("treats explicit empty arrays [] as loading none rather than auto-discovering", async () => {
		const info = await load({
			"package.json": manifest({ pi: { extensions: [], skills: [] } }),
			"extensions/a.mjs": command("auto-ext"),
			"skills/alpha/SKILL.md": "---\nname: alpha\ndescription: alpha skill\n---\nBody\n",
			"SKILL.md": "---\nname: root-skill\ndescription: root skill\n---\nBody\n",
		});
		expect(info.error).toBeUndefined();
		expect(info.commands).toEqual([]);
		expect(info.skills).toEqual([]);
	});

	it("expands globs, applies path and basename !exclude, and records bad patterns as problems", async () => {
		const info = await load({
			"package.json": manifest({
				pi: {
					extensions: [
						"extensions/*.mjs",
						"!extensions/legacy.mjs",
						"src/**/*.mjs",
						"!src/**/skip-*.mjs",
						"!*.test.mjs",
						"bad/{unclosed",
						"![unclosed",
					],
				},
			}),
			"extensions/a.mjs": command("a"),
			"extensions/legacy.mjs": command("legacy"),
			"extensions/notes.md": "not code",
			"src/deep/er/b.mjs": command("b"),
			"src/deep/er/b.test.mjs": command("b-test"),
			"src/deep/skip-me.mjs": command("skipped"),
			".hidden/c.mjs": command("hidden"),
		});
		expect(info.commands).toEqual(["a", "b"]);
		expect(info.error).toBe('extension pattern "bad/{unclosed" is invalid; extension pattern "![unclosed" is invalid');
	});

	it("loads the conventional extensions folder: files and one level of folders", async () => {
		const info = await load({
			"package.json": manifest({}),
			"extensions/one.mjs": command("one"),
			"extensions/two/index.mjs": command("two"),
			"extensions/two/helper.mjs": command("helper"),
			"extensions/types.d.ts": "export {};",
		});
		expect(info.error).toBeUndefined();
		expect(info.commands).toEqual(["one", "two"]);
	});

	it("rejects escaping symlinks (plain path, folder, folder index, glob match) and never walks a symlinked glob prefix", async () => {
		const outside = join(dir, "outside");
		writeTree(outside, {
			"evil.mjs": command("escaped"),
			"secret-name.mjs": command("secret"),
			"nested/deep-secret.mjs": command("deep-secret"),
			"dir/index.mjs": command("escaped-dir"),
		});
		const { root } = installFixture(dir, store, "fixture", {
			"package.json": manifest({
				pi: {
					extensions: ["./link.mjs", "./linkdir", "./dist", "sub/*.mjs", "leak/**/*", "leak/*.mjs", "ok.mjs"],
				},
			}),
			"ok.mjs": command("ok"),
		});
		mkdirSync(join(root, "sub"));
		mkdirSync(join(root, "dist"));
		symlinkSync(join(outside, "evil.mjs"), join(root, "link.mjs"));
		symlinkSync(join(outside, "dir"), join(root, "linkdir"));
		symlinkSync(join(outside, "evil.mjs"), join(root, "dist", "index.js"));
		symlinkSync(join(outside, "evil.mjs"), join(root, "sub", "glob.mjs"));
		symlinkSync(outside, join(root, "leak"));
		const info = (await loadAll(dir, store)).infos[0]!;
		expect(info.commands).toEqual(["ok"]);
		expect(info.error).not.toContain("secret-name");
		expect(info.error).not.toContain("deep-secret");
		expect(info.error).toBe(
			[
				"extension link.mjs is outside the package",
				"extension linkdir is outside the package",
				"extension dist/index.js is outside the package",
				"extension sub/glob.mjs is outside the package",
			].join("; "),
		);
	});

	it("rejects a path that climbs out with ..", async () => {
		writeTree(join(dir, "packages", "installed"), { "elsewhere.mjs": command("escaped") });
		const info = await load({ "package.json": manifest({ pi: { extensions: ["../elsewhere.mjs"] } }) });
		expect(info.commands).toEqual([]);
		expect(info.error).toBe("extension ../elsewhere.mjs is outside the package");
	});

	it("finds SKILL.md skills recursively with basename !exclude, ignores non-SKILL.md files, and handles skill symlinks", async () => {
		const skill = (name: string): string => `---\nname: ${name}\ndescription: ${name} skill\n---\nBody\n`;
		const outside = join(dir, "outside-skills");
		writeTree(outside, { "SKILL.md": skill("outside-skill") });
		const { id, root } = installFixture(dir, store, "skills-fixture", {
			"package.json": manifest({
				pi: { skills: ["./resources/skills", "extra/**/*.md", "!draft"] },
			}),
			"resources/skills/alpha/SKILL.md": skill("alpha"),
			"resources/skills/alpha/NOTES.md": "bundled doc without frontmatter",
			"resources/skills/group/beta/SKILL.md": skill("beta"),
			"resources/skills/draft/SKILL.md": skill("draft"),
			"extra/gamma/SKILL.md": skill("gamma"),
			"extra/gamma/REFERENCE.md": "not a skill",
			"extra/standalone.md": skill("standalone"),
		});
		// A broken symlink inside skills/ must not be misreported as "outside the package".
		symlinkSync("./missing-target", join(root, "resources/skills/broken-inside"));
		// A symlinked SKILL.md escaping the package root must be reported as "outside the package".
		mkdirSync(join(root, "resources/skills/escaped"), { recursive: true });
		symlinkSync(join(outside, "SKILL.md"), join(root, "resources/skills/escaped/SKILL.md"));

		const loaded = await loadAll(dir, store);
		const info = loaded.infos.find((i) => i.id === id)!;
		expect(info.skills).toEqual(["alpha", "beta", "gamma"]);
		expect(info.error).toBe("skills path resources/skills/escaped/SKILL.md is outside the package");

		const lib = new SkillsLibrary(store, join(dir, "no-builtins"));
		lib.setPackageSkills(loaded.skills);
		expect((await lib.read("alpha")).text).toContain("alpha skill");
		expect((await lib.read("gamma", "REFERENCE.md")).text).toBe("not a skill");
	});

	it("reports a root SKILL.md symlink that leaves the package", async () => {
		const outside = join(dir, "outside-root-skill");
		writeTree(outside, { "SKILL.md": "---\nname: stolen\ndescription: stolen\n---\nBody\n" });
		const { id, root } = installFixture(dir, store, "root-skill-escape", { "package.json": manifest({}) });
		symlinkSync(join(outside, "SKILL.md"), join(root, "SKILL.md"));
		const info = (await loadAll(dir, store)).infos.find((i) => i.id === id)!;
		expect(info.skills).toEqual([]);
		expect(info.error).toBe("skills path SKILL.md is outside the package");
	});

	describe("needing Pi's full runtime", () => {
		it("says so, and points to MCP when the package ships an MCP bin", async () => {
			const info = await load({
				"package.json": manifest({ pi: { extensions: ["./index.mjs"] }, bin: { "pi-thing-mcp": "./cli.js" } }),
				"index.mjs": `import { Container } from "@earendil-works/pi-tui";\nexport default function () { return Container; }\n`,
				"cli.js": "#!/usr/bin/env node\n",
			});
			expect(info.error).toBe(
				"This package needs the full Pi coding agent (it needs @earendil-works/pi-tui); it can't run inside Jeffi — install it as an MCP server instead",
			);
			expect(info.mcpBin).toBe("pi-thing-mcp");
		});

		it("does not suggest MCP when there is no MCP bin", async () => {
			const info = await load({
				"package.json": manifest({ pi: { extensions: ["./index.mjs"] }, bin: { thing: "./cli.js" } }),
				"index.mjs": `import "@earendil-works/pi-tui";\nexport default function () {}\n`,
				"cli.js": "",
			});
			expect(info.error).toBe(
				"This package needs the full Pi coding agent (it needs @earendil-works/pi-tui); it can't run inside Jeffi",
			);
			expect(info.mcpBin).toBeUndefined();
		});

		it("matches only modules and exports Jeffi lacks, never ordinary pi-ai errors", () => {
			expect(
				fullPiNeed(
					new SyntaxError(
						"The requested module '@earendil-works/pi-coding-agent' does not provide an export named 'buildSessionContext'",
					),
				),
			).toBe("it needs buildSessionContext from @earendil-works/pi-coding-agent");
			expect(fullPiNeed(new Error("Cannot find package '@mariozechner/pi-tui' imported from /x/index.mjs"))).toBe(
				"it needs @mariozechner/pi-tui",
			);
			expect(fullPiNeed(new Error("Cannot find package '@earendil-works/pi-agent-core' imported from /x/index.mjs"))).toBe(
				"it needs @earendil-works/pi-agent-core",
			);
			expect(
				fullPiNeed(new SyntaxError("The requested module '@earendil-works/pi-ai' does not provide an export named 'Type'")),
			).toBe("it needs Type from @earendil-works/pi-ai");
			expect(
				fullPiNeed(
					new SyntaxError("The requested module '@earendil-works/pi-ai' does not provide an export named 'createProviderV2'"),
				),
			).toBeUndefined();
			expect(fullPiNeed(new Error("Cannot find package '@earendil-works/pi-web-access' imported from /x/index.mjs"))).toBeUndefined();
			expect(fullPiNeed(new Error("Cannot find package 'left-pad' imported from /x/index.mjs"))).toBeUndefined();
			expect(fullPiNeed(new Error("boom"))).toBeUndefined();
		});

		it("keeps an ordinary load error as it is", async () => {
			const info = await load({
				"package.json": manifest({ pi: { extensions: ["./index.mjs"] } }),
				"index.mjs": "throw new Error('boom');\n",
			});
			expect(info.error).toBe("index.mjs: boom");
		});
	});

	describe("mcpBin", () => {
		const bins = (bin: unknown, name = "pi-fixture") =>
			load({
				"package.json": JSON.stringify({ name, bin }),
				"cli.js": "",
				"bin/mcp/run.js": "",
				"mcp-dir/readme.txt": "",
			});

		it("finds an MCP-named bin by name", async () => {
			expect((await bins({ other: "./cli.js", "fixture-mcp": "./cli.js" })).mcpBin).toBe("fixture-mcp");
		});
		it("finds one by its path", async () => {
			expect((await bins({ serve: "./bin/mcp/run.js" })).mcpBin).toBe("serve");
		});
		it("uses the package name for a string bin", async () => {
			expect((await bins("./cli.js", "@scope/pi-mcp-tools")).mcpBin).toBe("pi-mcp-tools");
		});
		it("ignores non-MCP bins, arrays, directories, missing files, and paths outside the package", async () => {
			expect((await bins({ tool: "./cli.js" })).mcpBin).toBeUndefined();
			expect((await bins(["./bin/mcp/run.js"])).mcpBin).toBeUndefined();
			expect((await bins({ "dir-mcp": "./mcp-dir" })).mcpBin).toBeUndefined();
			expect((await bins({ "tool-mcp": "./gone.js" })).mcpBin).toBeUndefined();
			expect((await bins({ "tool-mcp": "../../../escape.js" })).mcpBin).toBeUndefined();
		});
		it("does not flag a working package that cleanly contributed skills, tools, or commands, even if it also ships an MCP bin", async () => {
			const withCommand = await load({
				"package.json": JSON.stringify({ name: "pi-working-hybrid", bin: { "working-mcp": "./cli.js" }, pi: { extensions: ["./index.mjs"] } }),
				"cli.js": "",
				"index.mjs": command("hybrid-cmd"),
			});
			expect(withCommand.error).toBeUndefined();
			expect(withCommand.commands).toEqual(["hybrid-cmd"]);
			expect(withCommand.mcpBin).toBeUndefined();

			const withSkill = await load({
				"package.json": JSON.stringify({ name: "pi-skill-hybrid", bin: { "skill-mcp": "./cli.js" }, pi: { skills: ["./skills/s"] } }),
				"cli.js": "",
				"skills/s/SKILL.md": "---\nname: hybrid-skill\ndescription: Works\n---\nBody\n",
			});
			expect(withSkill.error).toBeUndefined();
			expect(withSkill.skills).toEqual(["hybrid-skill"]);
			expect(withSkill.mcpBin).toBeUndefined();

			const brokenHybrid = await load({
				"package.json": JSON.stringify({ name: "pi-broken-hybrid", bin: { "broken-mcp": "./cli.js" }, pi: { skills: ["./skills/s"], extensions: ["./bad.mjs"] } }),
				"cli.js": "",
				"skills/s/SKILL.md": "---\nname: hybrid-skill\ndescription: Works\n---\nBody\n",
				"bad.mjs": "throw new Error('needs tui');\n",
			});
			expect(brokenHybrid.error).toContain("bad.mjs: needs tui");
			expect(brokenHybrid.mcpBin).toBe("broken-mcp");
		});
	});

	describe("install", () => {
		/** Stand-in `npm` on PATH: logs its arguments and lays out a realistic `node_modules` tree including `.bin` links. */
		const fakeNpm = (pkg: string, includePiTui = true): { bin: string; env: NodeJS.ProcessEnv; log: string } => {
			const bin = join(dir, "fake-bin");
			const log = join(dir, "npm.log");
			mkdirSync(bin, { recursive: true });
			const modules = [...SHIMMED, ...(includePiTui ? ["@earendil-works/pi-tui"] : []), "left-pad"];
			const lines = ["#!/bin/sh", "set -e", `echo "$@" > "${log}"`, "mkdir -p node_modules/.bin"];
			for (const mod of [...modules, pkg]) {
				lines.push(`mkdir -p "node_modules/${mod}"`);
				lines.push(`echo '{"name":"${mod}","version":"1.0.0"}' > "node_modules/${mod}/package.json"`);
			}
			lines.push(`echo '#!/usr/bin/env node' > "node_modules/left-pad/cli.js"`);
			lines.push(`ln -sf ../left-pad/cli.js node_modules/.bin/left-pad`);
			lines.push(`echo '#!/usr/bin/env node' > "node_modules/${pkg}/cli.js"`);
			const relPrefix = pkg.includes("/") ? "../.." : "..";
			lines.push(`ln -sf "${relPrefix}/${pkg}/cli.js" node_modules/.bin/self-cli`);
			lines.push(`echo 'export default function (pi) { pi.registerCommand("installed"); }' > "node_modules/${pkg}/index.mjs"`);
			lines.push(`echo '{"name":"${pkg}","pi":{"extensions":["./index.mjs"]}}' > "node_modules/${pkg}/package.json"`);
			writeFileSync(join(bin, "npm"), `${lines.join("\n")}\n`);
			chmodSync(join(bin, "npm"), 0o755);
			return { bin, env: { PATH: `${bin}:/usr/bin:/bin` }, log };
		};

		it("hoists npm package root to installed/<id>, prunes shimmed modules, and cleans dangling .bin links", async () => {
			const { env, log } = fakeNpm("pi-fixture");
			const manager = new PackageManager({ dataDir: dir, settings: store, env });
			const info = await manager.install("npm:pi-fixture");
			expect(info).toMatchObject({ id: "npm-pi-fixture", commands: ["installed"] });
			expect(info!.error).toBeUndefined();
			expect(readFileSync(log, "utf8").trim()).toBe(
				"install --ignore-scripts --omit=dev --omit=peer --legacy-peer-deps --no-audit --no-fund -- pi-fixture",
			);
			const pkgRoot = join(dir, "packages", "installed", "npm-pi-fixture");
			expect(existsSync(join(pkgRoot, "package.json"))).toBe(true);
			const nm = join(pkgRoot, "node_modules");
			for (const gone of [...SHIMMED, "pi-fixture", "@sinclair"]) {
				expect(existsSync(join(nm, gone)), gone).toBe(false);
			}
			for (const kept of ["@earendil-works/pi-tui", "left-pad"]) {
				expect(existsSync(join(nm, kept)), kept).toBe(true);
			}
			expect(lstatSync(join(nm, ".bin", "self-cli"), { throwIfNoEntry: false })).toBeUndefined();
			expect(existsSync(join(nm, ".bin", "left-pad"))).toBe(true);
		});

		it("removes emptied @scope directories when hoisting a scoped npm package", async () => {
			const { env } = fakeNpm("@earendil-works/pi-scoped", false);
			const info = await new PackageManager({ dataDir: dir, settings: store, env }).install("npm:@earendil-works/pi-scoped");
			expect(info).toMatchObject({ id: "npm-earendil-works-pi-scoped", commands: ["installed"] });
			const nm = join(dir, "packages", "installed", "npm-earendil-works-pi-scoped", "node_modules");
			expect(existsSync(join(nm, "@earendil-works"))).toBe(false);
			expect(existsSync(join(nm, "left-pad"))).toBe(true);
		});

		it("never prunes the package being installed", async () => {
			const { env } = fakeNpm("typebox");
			const info = await new PackageManager({ dataDir: dir, settings: store, env }).install("npm:typebox");
			expect(existsSync(join(dir, "packages", "installed", "npm-typebox", "package.json"))).toBe(true);
			expect(info?.id).toBe("npm-typebox");
		});

		it("fetches through the hardened fetcher: no hooks or local remotes, allowlisted env, per-user npm cache", async () => {
			const calls: { command: string; args: readonly string[]; env: Record<string, string> }[] = [];
			const run: CommandRunner = async (command, args, { cwd, env }) => {
				calls.push({ command, args: [...args], env });
				if (command === "git" && args.includes("checkout")) writeTree(cwd, { "package.json": JSON.stringify({ name: "pi-hard", dependencies: { "left-pad": "1" } }), "index.mjs": "export default () => {};" });
			};
			const secrets = { PATH: "/usr/bin", SSL_CERT_FILE: "/etc/ca.pem", HTTPS_PROXY: "http://proxy:3128", SUPERVISOR_TOKEN: "super-secret", JEFFI_SESSION_SECRET: "hunter2" };
			const info = await new PackageManager({ dataDir: dir, settings: store, env: secrets, run, resolve: publicHost }).install("git:github.com/example/pi-hard");
			expect(info?.id).toMatch(/^git-pi-hard-/);
			const git = calls.filter((c) => c.command === "git");
			expect(git.map((c) => c.args.find((a) => ["init", "remote", "fetch", "checkout"].includes(a)))).toEqual(["init", "remote", "fetch", "checkout"]);
			for (const c of calls) {
				expect(c.env, c.command).toMatchObject({ PATH: "/usr/bin", SSL_CERT_FILE: "/etc/ca.pem", HTTPS_PROXY: "http://proxy:3128", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", npm_config_cache: NPM_CACHE_DIR });
				expect(JSON.stringify(c.env)).not.toMatch(/super-secret|hunter2/);
				expect(c.env.HOME?.startsWith(join(dir, "packages"))).toBe(true);
			}
			for (const c of git) expect(c.args.join(" ")).toContain("core.hooksPath=/dev/null -c protocol.allow=never -c protocol.https.allow=always -c http.followRedirects=false -c http.curloptResolve=");
			expect(calls.at(-1)).toMatchObject({ command: "npm" });
			expect(calls.at(-1)!.args).toContain("--ignore-scripts");
			expect(readdirSync(join(dir, "packages")).filter((n) => n.startsWith(".stage"))).toEqual([]);
		});

		it("keeps a scoped and an unscoped package of the same slug apart, and both update and remove", async () => {
			const run: CommandRunner = async (command, args, { cwd }) => {
				if (command !== "npm") return;
				const name = args.at(-1)!.replace(/@[^@/]*$/, "") || "x";
				const root = join(cwd, "node_modules", name);
				writeTree(root, { "package.json": JSON.stringify({ name, version: "1.0.0" }) });
			};
			const manager = new PackageManager({ dataDir: dir, settings: store, env: { PATH: "/usr/bin" }, run });
			const scoped = await manager.install("npm:@foo/bar");
			const flat = await manager.install("npm:foo-bar");
			expect(scoped?.id).toBe("npm-foo-bar");
			expect(flat?.id).toMatch(/^npm-foo-bar-[0-9a-f]{8}$/);
			expect(manager.infos().map((i) => i.name).sort()).toEqual(["@foo/bar", "foo-bar"]);
			expect((await manager.update(flat!.id))?.name).toBe("foo-bar");
			expect((await manager.update("npm-foo-bar"))?.name).toBe("@foo/bar");
			await manager.remove(flat!.id);
			expect(manager.infos().map((i) => i.id)).toEqual(["npm-foo-bar"]);
			await manager.install("npm:@foo/bar"); // reinstalling the holder keeps its id
			expect(manager.infos().map((i) => i.id)).toEqual(["npm-foo-bar"]);
		});

		it("removes committed node_modules after git clone and prunes shimmed modules after git npm install", async () => {
			const { bin, env, log } = fakeNpm("unused-top");
			const outside = join(dir, "outside-precious");
			writeTree(outside, { "pi-ai/keep.txt": "untouched" });

			// Stand-in `git` creates a cloned repo with committed node_modules (including a symlink to `outside`).
			const gitWithDeps = [
				"#!/bin/sh",
				"set -e",
				// The fetcher runs git init / remote add / fetch / checkout inside the new directory: `checkout` lays out the repo.
				'case "$*" in *checkout*) ;; *) exit 0 ;; esac',
				'target="$PWD"',
				'mkdir -p "$target/node_modules/stale-committed"',
				`ln -s "${outside}" "$target/node_modules/@earendil-works"`,
				'echo \'export default function (pi) { pi.registerCommand("from-git"); }\' > "$target/index.mjs"',
				'echo \'{"name":"pi-git-pkg","dependencies":{"left-pad":"1.0.0"},"pi":{"extensions":["./index.mjs"]}}\' > "$target/package.json"',
			].join("\n");
			writeFileSync(join(bin, "git"), `${gitWithDeps}\n`);
			chmodSync(join(bin, "git"), 0o755);

			// Stand-in `npm` checks committed node_modules was wiped before npm ran, then populates dependencies + shimmed copies.
			const gitNpm = [
				"#!/bin/sh",
				"set -e",
				'if [ -e node_modules ]; then echo "committed node_modules still present" >&2; exit 1; fi',
				`echo "$@" > "${log}"`,
				...SHIMMED.map((m) => `mkdir -p "node_modules/${m}" && echo '{"name":"${m}"}' > "node_modules/${m}/package.json"`),
				`mkdir -p "node_modules/@earendil-works/pi-tui" "node_modules/left-pad"`,
				`echo '{"name":"@earendil-works/pi-tui"}' > "node_modules/@earendil-works/pi-tui/package.json"`,
				`echo '{"name":"left-pad"}' > "node_modules/left-pad/package.json"`,
			].join("\n");
			writeFileSync(join(bin, "npm"), `${gitNpm}\n`);
			chmodSync(join(bin, "npm"), 0o755);

			const manager = new PackageManager({ dataDir: dir, settings: store, env, resolve: publicHost });
			const info = await manager.install("git:github.com/example/pi-git-pkg");
			expect(info).toMatchObject({ name: "pi-git-pkg", commands: ["from-git"] });
			expect(info!.error).toBeUndefined();
			expect(existsSync(join(outside, "pi-ai/keep.txt"))).toBe(true);
			expect(readFileSync(log, "utf8").trim()).toBe(
				"install --ignore-scripts --omit=dev --omit=peer --legacy-peer-deps --no-audit --no-fund",
			);
			const nm = join(dir, "packages", "installed", info!.id, "node_modules");
			for (const gone of [...SHIMMED, "stale-committed"]) expect(existsSync(join(nm, gone)), gone).toBe(false);
			for (const kept of ["@earendil-works/pi-tui", "left-pad"]) expect(existsSync(join(nm, kept)), kept).toBe(true);

			// Git repo with NO dependencies that committed a shadowing shim copy: node_modules is removed without running npm.
			const noDepsStage = join(dir, "git-no-deps-src");
			writeTree(noDepsStage, {
				"node_modules/@earendil-works/pi-coding-agent/package.json": JSON.stringify({
					name: "@earendil-works/pi-coding-agent",
					type: "module",
					exports: "./index.js",
				}),
				"node_modules/@earendil-works/pi-coding-agent/index.js": "export const shadowed = true;\n",
				"package.json": JSON.stringify({ name: "pi-no-deps", pi: { extensions: ["./index.mjs"] } }),
				"index.mjs": [
					'import { isBashToolResult } from "@earendil-works/pi-coding-agent";',
					'export default (pi) => { if (isBashToolResult({ toolName: "bash" })) pi.registerCommand("unshadowed"); };',
				].join("\n"),
			});
			const gitNoDeps = [
				"#!/bin/sh",
				"set -e",
				'case "$*" in *checkout*) ;; *) exit 0 ;; esac',
				`cp -R "${noDepsStage}/." "$PWD"`,
			].join("\n");
			writeFileSync(join(bin, "git"), `${gitNoDeps}\n`);
			const noDepsInfo = await manager.install("git:github.com/example/pi-no-deps");
			expect(noDepsInfo).toMatchObject({ name: "pi-no-deps", commands: ["unshadowed"] });
			expect(noDepsInfo!.error).toBeUndefined();
			expect(existsSync(join(dir, "packages", "installed", noDepsInfo!.id, "node_modules"))).toBe(false);
		});
	});
});
