import type { InstalledPackageInfo } from "@jeffi/shared/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockServer } from "../../mock/server.ts";
import { Controller } from "../../state/controller.ts";
import { mcpServerFromPackage, packageContributions, packageOffersMcp, type PackagesSettings, packageStatus, packagesSummary, togglePackageValues, validatePackageSource } from "./packages-lib.ts";

const pkg = (p: Partial<InstalledPackageInfo> = {}): InstalledPackageInfo => ({ id: "p1", name: "x", source: "npm:x", kind: "npm", enabled: true, installedAt: 1, skills: [], providers: [], tools: [], commands: [], ...p });
const view = (packages: InstalledPackageInfo[]): PackagesSettings => ({ section: "packages", revision: 1, values: { packages: [] }, meta: { packages, claudeConfigDir: "/data/claude" } });

describe("Packages screen helpers", () => {
	it("accepts npm:, git: and https:// sources and refuses the rest", () => {
		for (const ok of ["npm:pi-skills", "npm:@scope/pkg@1.2.3", "  npm:foo@^2  ", "git:github.com/earendil-works/pi-claude-code@v1", "https://github.com/earendil-works/pi-claude-code", "https://github.com/a/b#main"]) expect(validatePackageSource(ok), ok).toBeUndefined();
		expect(validatePackageSource("  ")).toBe("enter an npm: package or an https:// git repository");
		for (const bad of ["npm:Bad Name", "-rf", "npm:UPPER", "http://github.com/a/b", "https://user:pw@github.com/a/b", "https://github.com/a/b?x=1", "https://github.com", "git:nohost", "file:/etc", "pi-skills"]) expect(validatePackageSource(bad), bad).toBeTypeOf("string");
	});
	it("says off, error, login needed or active", () => {
		expect(packageStatus(pkg({ enabled: false, error: "boom" }))).toEqual({ dot: "off", label: "off" });
		expect(packageStatus(pkg({ error: "boom" }))).toEqual({ dot: "warn", label: "error" });
		expect(packageStatus(pkg({ providers: [{ id: "claude-code", name: "Claude Code", ready: false }] }))).toEqual({ dot: "warn", label: "login needed" });
		expect(packageStatus(pkg())).toEqual({ dot: "ok", label: "active" });
	});
	it("sums up what a package brings", () => {
		expect(packageContributions(pkg())).toBe("no skills or extensions found");
		expect(packageContributions(pkg({ providers: [{ id: "claude-code", name: "Claude Code", ready: true }], skills: ["a", "b"], tools: ["t"] }))).toBe("provider: claude-code (ready), 2 skills, 1 tool");
	});
	it("summarises the menu entry and flips one package's switch", () => {
		expect(packagesSummary(undefined)).toEqual({ text: "…" });
		expect(packagesSummary(view([]))).toEqual({ text: "none" });
		expect(packagesSummary(view([pkg(), pkg({ id: "p2", enabled: false })]))).toEqual({ text: "1" });
		expect(packagesSummary(view([pkg({ enabled: false })]))).toEqual({ text: "1" });
		expect(packagesSummary(view([pkg({ error: "x" })]))).toEqual({ text: "1", tone: "amber" });
		const values = { packages: [{ id: "a", source: "npm:a", enabled: true, installedAt: 1 }, { id: "b", source: "npm:b", enabled: true, installedAt: 2 }] };
		expect(togglePackageValues(values, "b", false).packages.map((p) => p.enabled)).toEqual([true, false]);
		expect(values.packages[1]!.enabled).toBe(true);
	});
});

/** Run the mock's timers (connect, frame latency) at once instead of waiting for them. */
async function settle<T>(p: Promise<T>): Promise<T> {
	await vi.advanceTimersByTimeAsync(200);
	return p;
}

describe("against the in-browser mock", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());
	it("installs, disables, updates and removes a package", async () => {
		const ctl = new Controller({ createSocket: () => new MockServer({}).connect() });
		ctl.start();
		ctl.settingsOpen("packages"); // loaded once connected
		const current = () => ctl.state.settingsViews.packages as PackagesSettings | undefined;
		await settle(Promise.resolve());
		expect(packagesSummary(current())).toEqual({ text: "none" });
		expect(await settle(ctl.packageInstall("not a source"))).toMatchObject({ ok: false });
		expect(await settle(ctl.packageInstall("https://github.com/earendil-works/pi-claude-code"))).toMatchObject({ ok: true });
		const [installed] = current()!.meta!.packages;
		expect(installed).toMatchObject({ name: "pi-claude-code", enabled: true, providers: [{ id: "claude-code", ready: false }] });
		expect(packagesSummary(current())).toEqual({ text: "1", tone: "amber" });
		const v = current()!;
		expect(await settle(ctl.saveSettings("packages", v.revision, { values: togglePackageValues(v.values, installed!.id, false) }))).toMatchObject({ ok: true });
		expect(packageStatus(current()!.meta!.packages[0]!).label).toBe("off");
		expect(await settle(ctl.packageUpdate(installed!.id))).toMatchObject({ ok: true });
		expect(current()!.meta!.packages[0]!.enabled).toBe(false);
		expect(await settle(ctl.packageRemove(installed!.id))).toMatchObject({ ok: true });
		expect(current()!.meta!.packages).toEqual([]);
		expect(await settle(ctl.packageRemove(installed!.id))).toMatchObject({ ok: false });
		ctl.stop();
	});
});

describe("Install as MCP server", () => {
	const mcp = (patch: Partial<InstalledPackageInfo> = {}): InstalledPackageInfo => pkg({ source: "npm:pi-web-access@0.48.0", name: "pi-web-access", mcpBin: "pi-web-access-mcp", error: "extension dist is not a .ts, .js or .mjs file", ...patch });

	it("builds the save from npm:, git:, and https:// sources and the bin; the owner then decides the trust", () => {
		expect(mcpServerFromPackage(mcp())).toEqual({ name: "pi-web-access", transport: "stdio", command: "pi-web-access-mcp", source: { source: "npm:pi-web-access@0.48.0", bin: "pi-web-access-mcp" }, enabled: true, trust: "ask" });
		expect(mcpServerFromPackage(mcp({ name: "@acme/Weather Tool", source: "npm:@acme/weather-tool" }))?.name).toBe("Weather-Tool");
		expect(mcpServerFromPackage(mcp({ id: "git-github-com-acme-tool", name: "git-github-com-acme-tool", source: "git:github.com/acme/tool@main", kind: "git" }))).toEqual({
			name: "tool",
			transport: "stdio",
			command: "pi-web-access-mcp",
			source: { source: "git:github.com/acme/tool@main", bin: "pi-web-access-mcp" },
			enabled: true,
			trust: "ask",
		});
		expect(mcpServerFromPackage(mcp({ id: "git-1", name: "", source: "https://github.com/acme/my-mcp.git#v1", kind: "git" }))?.name).toBe("my-mcp");
	});

	it("offers nothing for a working package with contributions, a provider package, no bin, or an invalid MCP source", () => {
		expect(packageOffersMcp(mcp({ error: undefined, skills: ["web-skill"] }))).toBe(false);
		expect(mcpServerFromPackage(mcp({ error: undefined, skills: ["web-skill"] }))).toBeUndefined();
		expect(packageOffersMcp(mcp({ error: undefined, skills: [], tools: [], commands: [] }))).toBe(true);
		expect(mcpServerFromPackage(mcp({ mcpBin: undefined, providers: [{ id: "claude-code", name: "Claude Code", ready: true }] }))).toBeUndefined();
		expect(mcpServerFromPackage(mcp({ source: "file:///tmp/local-pkg", kind: "git" }))).toBeUndefined();
	});

	it("keeps packageInstall and packageUpdate client timeouts above the server's 300s fetch timeout", () => {
		const ctl = new Controller({ createSocket: () => new MockServer({}).connect() });
		const spy = vi.spyOn(ctl.client, "request").mockResolvedValue({ ok: true });
		void ctl.packageInstall("npm:foo");
		void ctl.packageUpdate("npm-foo");
		expect(spy).toHaveBeenNthCalledWith(1, { type: "package_install", source: "npm:foo" }, 310_000);
		expect(spy).toHaveBeenNthCalledWith(2, { type: "package_update", id: "npm-foo" }, 310_000);
	});
});
