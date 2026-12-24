import { describe, expect, it } from "vitest";
import { EXPORT_SECTIONS, maskSecretArgs, restoreSecretArgs, SECRET_ARG_PLACEHOLDER } from "../src/api/export-api.ts";

const TOKEN = "ghp_0123456789abcdefghijABCDEFGHIJ0123456789xyz";

describe("export scrubbing of MCP args and the SearXNG address", () => {
	it("masks secret-looking command-line values and keeps the rest", () => {
		const args = ["-y", "@scope/server", "--token", "abc123", "--api-key=xyz", "API_TOKEN=q", TOKEN, "--port", "8080", "/srv/data"];
		const { args: out, count } = maskSecretArgs(args);
		expect(count).toBe(4);
		expect(out).toEqual(["-y", "@scope/server", "--token", SECRET_ARG_PLACEHOLDER, `--api-key=${SECRET_ARG_PLACEHOLDER}`, `API_TOKEN=${SECRET_ARG_PLACEHOLDER}`, SECRET_ARG_PLACEHOLDER, "--port", "8080", "/srv/data"]);
		expect(JSON.stringify(out)).not.toMatch(/abc123|xyz"|=q"|ghp_/);
	});

	it("restores masked values from this install on import, only when the shape matches", () => {
		const current = ["--token", "abc123", "--port", "1"];
		const masked = maskSecretArgs(current).args;
		expect(restoreSecretArgs(masked, current)).toEqual(current);
		expect(restoreSecretArgs([...masked, "x"], current)).toEqual([...masked, "x"]);
	});

	it("MCP section scrub takes secret args out and says so; merge puts them back", () => {
		const mcp = EXPORT_SECTIONS.find((e) => e.section.id === "mcp")!;
		const value = { servers: [{ name: "s1", transport: "stdio", command: "npx", args: ["--token", "abc123"], enabled: true }] };
		const { value: out, notes } = mcp.scrub!(structuredClone(value));
		expect(JSON.stringify(out)).not.toContain("abc123");
		expect(notes.join(" ")).toContain("s1");
		const merged = mcp.merge!(value, out) as { servers: { args: string[] }[] };
		expect(merged.servers[0]!.args).toEqual(["--token", "abc123"]);
	});

	it("search scrub strips a query string from the SearXNG address; merge restores it", () => {
		const search = EXPORT_SECTIONS.find((e) => e.section.id === "search")!;
		const value = { provider: "searxng", url: "https://u:p@searx.lan/search?key=s3cret" };
		const { value: out, notes } = search.scrub!(structuredClone(value));
		expect(JSON.stringify(out)).not.toMatch(/s3cret|u:p/);
		expect(notes).toHaveLength(1);
		expect(search.merge!(value, out)).toEqual(value);
	});
});
