/** Installing MCP servers from a package source: source parsing, the env scan, the installer (stubbed commands, no network) and the child environment. */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allowlistedEnv, MCP_CACHE_ROOT, mcpCacheDir, mcpChildEnv, mcpConfigDir, NPM_CACHE_DIR, removeMcpConfigDir, renameMcpConfigDir, UV_CACHE_DIR } from "../src/mcp/child-env.ts";
import { MAX_SCAN_BYTES, MAX_SCAN_ENTRIES, scanSuggestedEnvVars } from "../src/mcp/env-scan.ts";
import { type CommandRunner, InstallError } from "../src/mcp/fetch.ts";
import { McpInstaller } from "../src/mcp/installer.ts";
import { McpSourceError, parseMcpSource } from "../src/mcp/source.ts";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "jeffi-mcp-src-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const write = (path: string, text: string) => {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, text);
};

describe("parseMcpSource", () => {
	it("reads npm, pypi and git sources", () => {
		expect(parseMcpSource("npm:@scope/server@1.2.3")).toMatchObject({ kind: "npm", spec: "@scope/server@1.2.3", pkgName: "@scope/server", source: "npm:@scope/server@1.2.3" });
		expect(parseMcpSource(" npm:left-pad ")).toMatchObject({ kind: "npm", pkgName: "left-pad" });
		expect(parseMcpSource("pypi:mcp-server-time")).toEqual({ kind: "pypi", source: "pypi:mcp-server-time", name: "mcp-server-time", spec: "mcp-server-time" });
		expect(parseMcpSource("pypi:Foo.Bar==1.0.0rc1")).toMatchObject({ kind: "pypi", name: "Foo.Bar", spec: "Foo.Bar==1.0.0rc1", version: "1.0.0rc1" });
		expect(parseMcpSource("git:github.com/owner/repo@v1")).toMatchObject({ kind: "git", url: "https://github.com/owner/repo", ref: "v1" });
		expect(parseMcpSource("https://github.com/owner/repo.git#main")).toMatchObject({ kind: "git", ref: "main" });
	});

	it("refuses what could reach a shell or an internal host", () => {
		for (const bad of ["", "npm:", "npm:-x", "npm:a b", "pypi:", "pypi:-x", "pypi:a==", "pypi:a b", "pypi:a==-1", "pypi:" + "a".repeat(101), "http://github.com/o/r", "https://127.0.0.1/o/r", "file:///tmp/x", "git:github.com/o", "ssh://github.com/o/r", "pypi:a;b"]) {
			expect(() => parseMcpSource(bad), bad).toThrow(McpSourceError);
		}
	});
});

describe("scanSuggestedEnvVars", () => {
	it("reads only the package's own files and ranks secrets first", async () => {
		const pkg = join(root, "pkg");
		write(join(pkg, "index.js"), `const a = process.env.ACME_API_KEY; const b = process.env["PLAIN_URL"]; process.env.PATH; process.env.DEBUG; process.env.ACME_API_KEY;`);
		write(join(pkg, "lib", "x.py"), `import os\nos.environ.get("ZED_TOKEN")\nos.getenv('MID_HOST')\nos.environ["OTHER_SECRET"]`);
		write(join(pkg, "node_modules", "dep", "index.js"), `process.env.NESTED_SECRET`);
		write(join(pkg, "lib", "site-packages", "dep.py"), `os.environ["NESTED_PY_KEY"]`);
		write(join(pkg, "big.js"), `process.env.TOO_BIG_KEY;${"x".repeat(2 * 1024 * 1024 + 1)}`);
		write(join(pkg, "README.md"), `process.env.IN_DOCS_KEY`);
		const found = await scanSuggestedEnvVars([pkg]);
		expect(found.slice(0, 3)).toEqual(["ACME_API_KEY", "OTHER_SECRET", "ZED_TOKEN"]);
		expect(found).toEqual(["ACME_API_KEY", "OTHER_SECRET", "ZED_TOKEN", "MID_HOST", "PLAIN_URL"]);
	});

	it("returns at most 25 and tolerates missing directories", async () => {
		const pkg = join(root, "many");
		write(join(pkg, "a.js"), Array.from({ length: 40 }, (_, i) => `process.env.VAR_${String(i).padStart(2, "0")}_KEY;`).join("\n"));
		expect(await scanSuggestedEnvVars([pkg, join(root, "missing")])).toHaveLength(25);
	});

	it("enforces total-byte and directory-entry budgets during scans", async () => {
		expect(MAX_SCAN_BYTES).toBe(16 * 1024 * 1024);
		expect(MAX_SCAN_ENTRIES).toBe(10_000);
		const byteCapped = join(root, "byte-cap");
		write(join(byteCapped, "01.js"), `process.env.FIRST_KEY;\n${"x".repeat(2000)}`);
		write(join(byteCapped, "02.js"), `process.env.SECOND_KEY;\n${"x".repeat(2000)}`);
		expect(await scanSuggestedEnvVars([byteCapped], { maxBytes: 2500 })).toEqual(["FIRST_KEY"]);

		const entryCapped = join(root, "entry-cap");
		for (let i = 0; i < 10; i++) write(join(entryCapped, `pad-${String(i).padStart(2, "0")}.txt`), "ignored");
		write(join(entryCapped, "zz.js"), "process.env.NEVER_REACHED_KEY;");
		expect(await scanSuggestedEnvVars([entryCapped], { maxEntries: 5 })).toEqual([]);
	});
});

describe("the environment of a local server", () => {
	const daemonEnv = { PATH: "/usr/bin", LANG: "C", http_proxy: "http://proxy:3128", SUPERVISOR_TOKEN: "supervisor-secret", JEFFI_SECRET: "x", AGENT_DATA: "/data", HOME: "/root", EXA_API_KEY: "leak" };

	it("passes the allowlist only, never the daemon's credentials", () => {
		expect(allowlistedEnv(daemonEnv)).toEqual({ PATH: "/usr/bin", LANG: "C", http_proxy: "http://proxy:3128" });
	});

	it("gives each server its own config and UID-suffixed cache directories (0700), and its own values win", async () => {
		const uid = typeof process.getuid === "function" ? process.getuid() : 0;
		expect(MCP_CACHE_ROOT).toBe(`/tmp/jeffi-mcp-cache-${uid}`);
		expect(NPM_CACHE_DIR).toBe(`/tmp/jeffi-npm-cache-${uid}`);
		expect(UV_CACHE_DIR).toBe(`/tmp/jeffi-uv-cache-${uid}`);
		const name = `unit-${process.pid}-${Date.now()}`;
		const env = await mcpChildEnv(name, { dataDir: root, env: daemonEnv, own: { API_TOKEN: "t", LANG: "de" } });
		const config = join(root, "mcp", "config", name);
		expect(mcpConfigDir(root, name)).toBe(config);
		expect(env).toMatchObject({ PATH: "/usr/bin", LANG: "de", API_TOKEN: "t", HOME: config, PI_CODING_AGENT_DIR: config, XDG_CONFIG_HOME: config, XDG_CACHE_HOME: mcpCacheDir(name) });
		expect(Object.keys(env).filter((k) => /SUPERVISOR|JEFFI|AGENT_DATA|EXA/.test(k))).toEqual([]);
		expect(statSync(config).mode & 0o777).toBe(0o700);
		expect(statSync(env.XDG_CACHE_HOME!).mode & 0o777).toBe(0o700);
		rmSync(env.XDG_CACHE_HOME!, { recursive: true, force: true });
	});

	it("never lets `.`, `..`, or empty names escape `<data>/mcp/config`", async () => {
		write(join(root, "mcp", "keep.txt"), "safe");
		write(join(root, "mcp", "config", "keep.txt"), "safe");
		for (const bad of ["", ".", "..", "../..", "a/b", "a..b"]) {
			const cfg = mcpConfigDir(root, bad);
			expect(cfg.startsWith(join(root, "mcp", "config") + "/"), bad).toBe(true);
			expect(basename(cfg), bad).not.toBe(".");
			expect(basename(cfg), bad).not.toBe("..");
			await removeMcpConfigDir(root, bad);
		}
		expect(existsSync(join(root, "mcp", "keep.txt"))).toBe(true);
		expect(existsSync(join(root, "mcp", "config", "keep.txt"))).toBe(true);
	});

	it("removes and renames config directories without blocking (promises, and a missing source leaves the target alone)", async () => {
		write(join(root, "mcp", "config", "old", "login.json"), "a");
		write(join(root, "mcp", "config", "taken", "stale.json"), "b");
		const renaming = renameMcpConfigDir(root, "old", "taken");
		expect(renaming).toBeInstanceOf(Promise);
		await renaming;
		expect(existsSync(join(mcpConfigDir(root, "taken"), "login.json"))).toBe(true);
		expect(existsSync(join(mcpConfigDir(root, "taken"), "stale.json"))).toBe(false);
		await renameMcpConfigDir(root, "never-ran", "taken");
		expect(existsSync(join(mcpConfigDir(root, "taken"), "login.json"))).toBe(true);
		const removing = removeMcpConfigDir(root, "taken");
		expect(removing).toBeInstanceOf(Promise);
		await removing;
		expect(existsSync(mcpConfigDir(root, "taken"))).toBe(false);
	});
});

/** A stub of npm / uv / git that leaves what the real ones would, and records the calls. */
function stub(onCall: (command: string, args: readonly string[], cwd: string, env: Record<string, string>) => void | Promise<void>) {
	const calls: { command: string; args: string[]; cwd: string; env: Record<string, string> }[] = [];
	const run: CommandRunner = async (command, args, { cwd, env }) => {
		calls.push({ command, args: [...args], cwd, env });
		await onCall(command, args, cwd, env);
	};
	return { run, calls };
}

const npmPackage = (cwd: string, pkg: string, manifest: Record<string, unknown>, files: Record<string, string>) => {
	for (const [file, text] of Object.entries(files)) write(join(cwd, "node_modules", pkg, file), text);
	write(join(cwd, "node_modules", pkg, "package.json"), JSON.stringify(manifest));
};

const python = (venv: string, dist: string, version: string, scripts: string[], code = "") => {
	const site = join(venv, "lib", "python3.12", "site-packages");
	write(join(venv, "bin", "python"), "");
	for (const s of scripts) write(join(venv, "bin", s), "#!/stage/venv/bin/python\n");
	write(join(site, `${dist}-${version}.dist-info`, "entry_points.txt"), `[console_scripts]\n${scripts.map((s) => `${s} = ${dist}:main`).join("\n")}\n\n[other]\nx = y:z\n`);
	write(join(site, `${dist}-${version}.dist-info`, "top_level.txt"), `${dist}\n`);
	write(join(site, dist, "__init__.py"), code);
};

describe("McpInstaller", () => {
	it("installs an npm package: flags, staging, the command, the env scan", async () => {
		const phases: (string | undefined)[] = [];
		const { run, calls } = stub((_c, _a, cwd) => npmPackage(cwd, "@acme/mcp", { name: "@acme/mcp", version: "2.0.1", bin: { "acme-mcp": "dist/cli.js" } }, { "dist/cli.js": "const k = process.env.ACME_TOKEN;" }));
		const installer: McpInstaller = new McpInstaller({ dataDir: root, run, env: { PATH: "/bin", SUPERVISOR_TOKEN: "secret", LANG: "C" }, now: () => 1234, onChange: () => phases.push(installer.phase("acme")) });
		const outcome = await installer.install("acme", { source: "npm:@acme/mcp@2.0.1" });
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ command: "npm", args: ["install", "--ignore-scripts", "--omit=dev", "--omit=peer", "--legacy-peer-deps", "--no-audit", "--no-fund", "--", "@acme/mcp@2.0.1"] });
		expect(calls[0]!.env).toMatchObject({ PATH: "/bin", LANG: "C" });
		expect(Object.keys(calls[0]!.env)).not.toContain("SUPERVISOR_TOKEN");
		const dir = join(root, "mcp", "installed", "acme");
		expect(outcome).toEqual({ installed: { source: "npm:@acme/mcp@2.0.1", version: "2.0.1", bin: "acme-mcp", installedAt: 1234 }, command: "node", args: [join(dir, "node_modules", "@acme", "mcp", "dist", "cli.js")], suggestedEnv: ["ACME_TOKEN"] });
		expect(existsSync(outcome.args[0]!)).toBe(true);
		expect(phases).toEqual(["queued", "installing", "verifying", undefined]);
		expect(readdirSync(join(root, "mcp", "staging"))).toEqual([]);
		expect(await installer.installed("acme")).toEqual(outcome);
		expect(await installer.matches("acme", { source: "npm:@acme/mcp@2.0.1" })).toBe(true);
		expect(await installer.matches("acme", { source: "npm:@acme/mcp@2.0.2" })).toBe(false);
		expect(await installer.matches("acme", { source: "npm:@acme/mcp@2.0.1", bin: "other" })).toBe(false);
	});

	it("picks the executable: the named one, the only one, the one named like the package; otherwise it says what there is", async () => {
		const make = (bin: unknown) => stub((_c, _a, cwd) => npmPackage(cwd, "tool", { name: "tool", version: "1.0.0", bin }, { "a.js": "", "b.js": "", "tool.js": "" }));
		const only = make("a.js");
		expect((await new McpInstaller({ dataDir: root, run: only.run }).install("s1", { source: "npm:tool" })).installed.bin).toBe("tool");
		const same = make({ x: "a.js", tool: "tool.js" });
		expect((await new McpInstaller({ dataDir: root, run: same.run }).install("s2", { source: "npm:tool" })).args[0]).toMatch(/tool\.js$/);
		const many = make({ x: "a.js", y: "b.js" });
		const installer = new McpInstaller({ dataDir: root, run: many.run });
		await expect(installer.install("s3", { source: "npm:tool" })).rejects.toThrow(/several executables \(x, y\)/);
		expect((await installer.install("s3", { source: "npm:tool", bin: "y" })).args[0]).toMatch(/b\.js$/);
		await expect(installer.install("s4", { source: "npm:tool", bin: "z" })).rejects.toThrow(/no executable "z"/);
		const none = make(undefined);
		await expect(new McpInstaller({ dataDir: root, run: none.run }).install("s5", { source: "npm:tool" })).rejects.toThrow(/no executable/);
		const escape = make({ tool: "../../../evil.js" });
		await expect(new McpInstaller({ dataDir: root, run: escape.run }).install("s6", { source: "npm:tool" })).rejects.toThrow(/outside the package/);
		const unbuilt = make({ tool: "dist/missing.js" });
		await expect(new McpInstaller({ dataDir: root, run: unbuilt.run }).install("s7", { source: "npm:tool" })).rejects.toThrow(/may need a build step/);
	});

	it("validates installer slots and enforces realpath containment + regular-file checks on bins and console scripts", async () => {
		const installer = new McpInstaller({ dataDir: root });
		for (const badSlot of ["", ".", "..", "../escape", "a/b", "a b", "x".repeat(41)]) {
			expect(() => installer.dir(badSlot), badSlot).toThrow(InstallError);
			expect(() => installer.discard(badSlot), badSlot).toThrow(InstallError);
			expect(() => installer.install(badSlot, { source: "npm:tool" }), badSlot).toThrow(InstallError);
		}

		// Symlink inside npm package pointing outside pkgDir (to an existing outside file).
		const outsideFile = join(root, "outside-secret.js");
		write(outsideFile, "// outside");
		const symOutside = stub((_c, _a, cwd) => {
			npmPackage(cwd, "tool", { name: "tool", version: "1.0.0", bin: { tool: "link.js" } }, {});
			symlinkSync(outsideFile, join(cwd, "node_modules", "tool", "link.js"));
		});
		await expect(new McpInstaller({ dataDir: root, run: symOutside.run }).install("sym1", { source: "npm:tool" })).rejects.toThrow(/outside the package/);

		// Directory bin ("." and "dist") rejected.
		const dirBin = stub((_c, _a, cwd) => {
			npmPackage(cwd, "tool", { name: "tool", version: "1.0.0", bin: { tool: "dist" } }, { "dist/index.js": "" });
		});
		await expect(new McpInstaller({ dataDir: root, run: dirBin.run }).install("dir1", { source: "npm:tool" })).rejects.toThrow(/not a regular file/);
		const dotBin = stub((_c, _a, cwd) => {
			npmPackage(cwd, "tool", { name: "tool", version: "1.0.0", bin: { tool: "." } }, { "index.js": "" });
		});
		await expect(new McpInstaller({ dataDir: root, run: dotBin.run }).install("dir2", { source: "npm:tool" })).rejects.toThrow(/not a regular file/);

		// Valid intra-package symlink resolves cleanly.
		const symInside = stub((_c, _a, cwd) => {
			npmPackage(cwd, "tool", { name: "tool", version: "1.0.0", bin: { tool: "bin/cli.js" } }, { "dist/real.js": "// ok" });
			mkdirSync(join(cwd, "node_modules", "tool", "bin"), { recursive: true });
			symlinkSync("../dist/real.js", join(cwd, "node_modules", "tool", "bin", "cli.js"));
		});
		const inside = await new McpInstaller({ dataDir: root, run: symInside.run }).install("symok", { source: "npm:tool" });
		expect(inside.args[0]).toBe(join(root, "mcp", "installed", "symok", "node_modules", "tool", "dist", "real.js"));

		// Python console_scripts ignores "." / ".." and rejects a symlinked console script escaping venv.
		const dotScripts = stub((_c, args, cwd) => {
			if (args[0] !== "venv") {
				const venv = join(cwd, "venv");
				const site = join(venv, "lib", "python3.12", "site-packages");
				write(join(venv, "bin", "python"), "");
				write(join(site, "bad_pkg-1.0.dist-info", "entry_points.txt"), "[console_scripts]\n. = bad_pkg:main\n.. = bad_pkg:main\n");
			}
		});
		await expect(new McpInstaller({ dataDir: root, run: dotScripts.run }).install("pydot", { source: "pypi:bad-pkg" })).rejects.toThrow(/no executable/);

		const pyEscape = stub((_c, args, cwd) => {
			if (args[0] !== "venv") {
				const venv = join(cwd, "venv");
				const site = join(venv, "lib", "python3.12", "site-packages");
				write(join(venv, "bin", "python"), "");
				symlinkSync(outsideFile, join(venv, "bin", "esc-mcp"));
				write(join(site, "esc_pkg-1.0.dist-info", "entry_points.txt"), "[console_scripts]\nesc-mcp = esc_pkg:main\n");
			}
		});
		await expect(new McpInstaller({ dataDir: root, run: pyEscape.run }).install("pyesc", { source: "pypi:esc-pkg" })).rejects.toThrow(/outside the package/);
	});

	it("runs installs one at a time, in order, and reports the rest as queued", async () => {
		const order: string[] = [];
		let release!: () => void;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const { run } = stub(async (_c, args, cwd) => {
			const spec = String(args.at(-1));
			order.push(`start ${spec}`);
			if (spec === "one") await gate;
			npmPackage(cwd, spec, { name: spec, version: "1.0.0", bin: "cli.js" }, { "cli.js": "" });
			order.push(`end ${spec}`);
		});
		const installer = new McpInstaller({ dataDir: root, run });
		const first = installer.install("one", { source: "npm:one" });
		const second = installer.install("two", { source: "npm:two" });
		await vi.waitFor(() => expect(installer.phase("one")).toBe("installing")); // the first install is at its command: no fixed sleep
		expect(installer.phase("one")).toBe("installing");
		expect(installer.phase("two")).toBe("queued");
		expect(installer.running().sort()).toEqual(["one", "two"]);
		release();
		await Promise.all([first, second]);
		expect(order).toEqual(["start one", "end one", "start two", "end two"]);
		expect(installer.running()).toEqual([]);
	});

	it("cleans up after a failure and keeps the working install when an update fails", async () => {
		let fail = false;
		const { run } = stub((_c, _a, cwd) => {
			if (fail) throw new InstallError("npm install failed: 404");
			npmPackage(cwd, "tool", { name: "tool", version: "1.0.0", bin: "cli.js" }, { "cli.js": "// v1" });
		});
		const installer = new McpInstaller({ dataDir: root, run });
		await installer.install("never", { source: "npm:tool" });
		fail = true;
		await expect(installer.install("fresh", { source: "npm:tool" })).rejects.toThrow(/404/);
		expect(existsSync(installer.dir("fresh"))).toBe(false);
		await expect(installer.install("never", { source: "npm:tool" })).rejects.toThrow(/404/);
		expect(await installer.installed("never")).toBeDefined(); // the earlier install is untouched
		expect(readFileSync(join(installer.dir("never"), "node_modules", "tool", "cli.js"), "utf8")).toBe("// v1");
		expect(readdirSync(join(root, "mcp", "staging"))).toEqual([]);
		expect(installer.running()).toEqual([]);
	});

	it("gives every command the 10-minute timeout as an abort signal", async () => {
		let signal: AbortSignal | undefined;
		const run: CommandRunner = async (_c, _a, options) => {
			signal = options.signal;
			await new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(new InstallError("npm did not finish in time"))));
		};
		const installer = new McpInstaller({ dataDir: root, run, timeoutMs: 30 });
		await expect(installer.install("slow", { source: "npm:slow" })).rejects.toThrow(/did not finish/);
		expect(signal?.aborted).toBe(true);
		expect(existsSync(installer.dir("slow"))).toBe(false);
	});

	it("installs a PyPI package into a venv: wheels only by default, launched through the venv's python", async () => {
		const { run, calls } = stub((command, args, cwd) => {
			if (args[0] === "venv") return;
			python(join(cwd, "venv"), "mcp_server_time", "0.6.0", ["mcp-server-time"], `import os\nos.environ.get("TIME_ZONE_NAME")`);
		});
		const installer = new McpInstaller({ dataDir: root, run, env: { PATH: "/bin" } });
		const outcome = await installer.install("time", { source: "pypi:mcp-server-time" });
		expect(calls.map((c) => [c.command, ...c.args.slice(0, 3)])).toEqual([["uv", "venv", "--no-config", expect.stringMatching(/\/venv$/)], ["uv", "pip", "install", "--no-config"]]);
		expect(calls[1]!.args).toContain("--no-build");
		expect(calls[1]!.args.slice(-2)).toEqual(["--", "mcp-server-time"]);
		expect(calls[0]!.env).toMatchObject({ UV_PYTHON_INSTALL_DIR: join(root, "mcp", "python"), UV_CACHE_DIR, npm_config_cache: NPM_CACHE_DIR, PATH: "/bin" });
		const venv = join(root, "mcp", "installed", "time", "venv");
		expect(outcome.command).toBe(join(venv, "bin", "python"));
		expect(outcome.args).toEqual([join(venv, "bin", "mcp-server-time")]);
		expect(outcome.installed).toMatchObject({ source: "pypi:mcp-server-time", version: "0.6.0", bin: "mcp-server-time" });
		expect(outcome.suggestedEnv).toEqual(["TIME_ZONE_NAME"]);
		expect(existsSync(outcome.args[0]!)).toBe(true);

		const build = stub((_c, args, cwd) => {
			if (args[0] !== "venv") python(join(cwd, "venv"), "mcp_server_time", "0.6.0", ["mcp-server-time"]);
		});
		await new McpInstaller({ dataDir: root, run: build.run }).install("time2", { source: "pypi:mcp-server-time==0.6.0", allowBuild: true });
		expect(build.calls[1]!.args).not.toContain("--no-build");
		expect(build.calls[1]!.args.slice(-2)).toEqual(["--", "mcp-server-time==0.6.0"]);
	});

	it("says what is wrong when a Python package has no console script", async () => {
		const { run } = stub((_c, args, cwd) => {
			if (args[0] !== "venv") python(join(cwd, "venv"), "lib_only", "1.0", []);
		});
		await expect(new McpInstaller({ dataDir: root, run }).install("lib", { source: "pypi:lib-only" })).rejects.toThrow(/no executable/);
	});

	it("installs a git source by its manifest: strips committed node_modules, npm, and Python only when build scripts are allowed", async () => {
		const outsideTarget = join(root, "outside-data");
		write(join(outsideTarget, "sentinel.txt"), "do-not-touch");
		let sawCommittedNmAtNpmInstall = true;
		const git = (cwd: string, args: readonly string[]) => {
			if (args.includes("checkout")) {
				write(join(cwd, ".git", "HEAD"), "");
				write(join(cwd, "package.json"), JSON.stringify({ name: "gitmcp", version: "0.3.0", bin: { gitmcp: "bin.js" } }));
				write(join(cwd, "bin.js"), "process.env.GIT_MCP_KEY");
				symlinkSync(outsideTarget, join(cwd, "node_modules"));
			}
		};
		const npm = stub((command, args, cwd) => {
			if (command === "git") git(cwd, args);
			if (command === "npm") sawCommittedNmAtNpmInstall = existsSync(join(cwd, "node_modules"));
		});
		const outcome = await new McpInstaller({ dataDir: root, run: npm.run }).install("g", { source: "git:github.com/owner/repo@v1" });
		expect(sawCommittedNmAtNpmInstall).toBe(false);
		expect(readFileSync(join(outsideTarget, "sentinel.txt"), "utf8")).toBe("do-not-touch");
		expect(npm.calls.filter((c) => c.command === "git").map((c) => c.args.filter((a) => !a.startsWith("-c") && !a.includes("=")).slice(0, 3))).toEqual([["init", "-q"], ["remote", "add", "origin"], ["fetch", "-q", "--depth"], ["checkout", "-q", "FETCH_HEAD"]]);
		expect(npm.calls[2]!.args).toEqual(expect.arrayContaining(["fetch", "origin", "v1"]));
		expect(npm.calls[1]!.args).toContain("https://github.com/owner/repo");
		expect(npm.calls.at(-1)).toMatchObject({ command: "npm", args: expect.arrayContaining(["--ignore-scripts", "--omit=peer"]) });
		expect(outcome).toMatchObject({ command: "node", args: [join(root, "mcp", "installed", "g", "src", "bin.js")], suggestedEnv: ["GIT_MCP_KEY"], installed: { version: "0.3.0", bin: "gitmcp" } });
		expect(existsSync(join(root, "mcp", "installed", "g", "src", ".git"))).toBe(false);

		const py = stub((command, args, cwd) => {
			if (command === "git" && args.includes("checkout")) write(join(cwd, "pyproject.toml"), `[build-system]\nrequires = ["hatchling"]\n[project]\nname = "py-git-mcp"\n`);
			if (command === "uv" && args[0] === "pip") python(join(cwd, "venv"), "py_git_mcp", "0.1.0", ["py-git-mcp"]);
		});
		const installer = new McpInstaller({ dataDir: root, run: py.run });
		await expect(installer.install("p", { source: "git:github.com/owner/pyrepo" })).rejects.toThrow(/has to be built: allow build scripts/);
		const built = await installer.install("p", { source: "git:github.com/owner/pyrepo", allowBuild: true });
		expect(built.command).toBe(join(root, "mcp", "installed", "p", "venv", "bin", "python"));
		expect(py.calls.at(-1)!.args).not.toContain("--no-build");
		expect(existsSync(join(root, "mcp", "installed", "p", "src"))).toBe(false);

		const bare = stub((command, args, cwd) => {
			if (command === "git" && args.includes("checkout")) write(join(cwd, "README.md"), "");
		});
		await expect(new McpInstaller({ dataDir: root, run: bare.run }).install("b", { source: "git:github.com/owner/bare" })).rejects.toThrow(/neither a package.json nor a pyproject.toml/);
	});

	it("prunes leftovers and installs nobody owns, and discards one install", async () => {
		const { run } = stub((_c, _a, cwd) => npmPackage(cwd, "tool", { name: "tool", version: "1.0.0", bin: "cli.js" }, { "cli.js": "" }));
		const installer = new McpInstaller({ dataDir: root, run });
		await installer.install("keep", { source: "npm:tool" });
		await installer.install("orphan", { source: "npm:tool" });
		write(join(root, "mcp", "installed", "foreign", "file"), "not ours: no marker");
		mkdirSync(join(root, "mcp", "staging", "half-done"), { recursive: true });
		await installer.prune(["keep"]);
		expect(readdirSync(join(root, "mcp", "installed")).sort()).toEqual(["foreign", "keep"]);
		expect(existsSync(join(root, "mcp", "staging"))).toBe(false);
		await installer.discard("keep");
		expect(await installer.installed("keep")).toBeUndefined();
	});
});
