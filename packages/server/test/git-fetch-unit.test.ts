/** The git fetch of MCP servers and Pi packages refuses a host that is, or resolves to, an internal address. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cloneGit, type FetchContext, vettedGitConfig } from "../src/mcp/fetch.ts";

function context(addresses: readonly string[]): { ctx: FetchContext; ran: string[] } {
	const ran: string[] = [];
	const ctx: FetchContext = { run: async (command, args) => void ran.push(`${command} ${args.at(-1) ?? ""}`), env: {}, signal: new AbortController().signal, resolve: async () => addresses };
	return { ctx, ran };
}

const roots: string[] = [];
const dest = () => {
	const root = mkdtempSync(join(tmpdir(), "git-fetch-"));
	roots.push(root);
	return join(root, "repo");
};
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("cloneGit host check", () => {
	it("refuses a name that resolves inside the network, and an address literal, before running git", async () => {
		for (const [url, addresses] of [["https://git.example.com/a/b", ["93.184.216.34", "192.168.1.20"]], ["https://git.example.com/a/b", ["::1"]], ["https://10.0.0.5/a/b", []], ["https://git.example.com/a/b", []]] as const) {
			const { ctx, ran } = context(addresses);
			await expect(cloneGit(dest(), { url }, ctx), `${url} ${addresses}`).rejects.toThrow(/internal|resolved/);
			expect(ran).toEqual([]);
		}
	});

	it("fetches from a host that resolves to public addresses only", async () => {
		const { ctx, ran } = context(["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"]);
		await cloneGit(dest(), { url: "https://git.example.com/a/b" }, ctx);
		expect(ran.length).toBeGreaterThan(0);
	});

	it("pins git to the vetted addresses, forbids redirects and allows only the source's protocol", async () => {
		const argv: string[][] = [];
		const ctx: FetchContext = { run: async (_c, args) => void argv.push([...args]), env: {}, signal: new AbortController().signal, resolve: async () => ["93.184.216.34", "2606:2800:220:1::1"] };
		await cloneGit(dest(), { url: "https://git.example.com:8443/a/b" }, ctx);
		const options = argv[0]!.filter((_, i) => argv[0]![i - 1] === "-c");
		expect(options).toEqual([
			"core.hooksPath=/dev/null", "protocol.allow=never", "protocol.https.allow=always", "http.followRedirects=false",
			"http.curloptResolve=git.example.com:8443:93.184.216.34,[2606:2800:220:1::1]",
		]);
	});

	it("allows http only for an http source and refuses git, ssh and file sources", async () => {
		const argv: string[][] = [];
		const ctx: FetchContext = { run: async (_c, args) => void argv.push([...args]), env: {}, signal: new AbortController().signal, resolve: async () => ["93.184.216.34"] };
		await cloneGit(dest(), { url: "http://git.example.com/a/b" }, ctx);
		expect(argv[0]).toContain("protocol.http.allow=always");
		expect(argv[0]).toContain("http.curloptResolve=git.example.com:80:93.184.216.34");
		for (const url of ["ssh://git.example.com/a/b", "git://git.example.com/a/b", "file:///etc"]) {
			await expect(cloneGit(dest(), { url }, ctx), url).rejects.toThrow(/https/);
		}
	});

	it("refuses a scheme before any DNS lookup", async () => {
		let lookups = 0;
		const ctx: FetchContext = { run: async () => undefined, env: {}, signal: new AbortController().signal, resolve: async () => (lookups++, ["93.184.216.34"]) };
		await expect(vettedGitConfig("ssh://git.example.com/a/b", ctx)).rejects.toThrow(/https/);
		expect(lookups).toBe(0);
	});

	it("pins a name to its addresses, and leaves an IP literal (v4 or v6) without a resolve entry", async () => {
		const ctx: FetchContext = { run: async () => undefined, env: {}, signal: new AbortController().signal, resolve: async () => ["2606:2800:220:1::1"] };
		expect(await vettedGitConfig("https://git.example.com/a/b", ctx)).toContain("http.curloptResolve=git.example.com:443:[2606:2800:220:1::1]");
		for (const url of ["https://[2606:4700::1]/a/b", "https://93.184.216.34/a/b"]) {
			const options = await vettedGitConfig(url, ctx);
			expect(options.some((o) => o.startsWith("http.curloptResolve")), url).toBe(false);
			expect(options).toContain("http.followRedirects=false");
		}
	});
});
