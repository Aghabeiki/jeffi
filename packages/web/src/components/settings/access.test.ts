import { describe, expect, it } from "vitest";
import { checkOrigin } from "@jeffi/shared/protocol";
import { addProblem, canAddThisPage } from "./access-lib.ts";

describe("Settings → Account → addresses (browser side)", () => {
	it("normalizes good addresses", () => {
		expect(checkOrigin(" https://Jeffi.Example.com/ ")).toEqual({ ok: true, origin: "https://jeffi.example.com" });
		expect(checkOrigin("https://a.example:8443")).toEqual({ ok: true, origin: "https://a.example:8443" });
		for (const local of ["http://127.0.0.1:7420", "http://192.168.1.5", "http://box.local", "http://nas", "http://[::1]:7420"]) expect(checkOrigin(local).ok, local).toBe(true);
	});
	it("refuses wildcards, paths, queries, userinfo, public http and junk", () => {
		for (const bad of ["", "https://*.example.com", "https://a.example/x", "https://a.example?x=1", "https://a.example#x", "https://u:p@a.example", "http://example.com", "http://8.8.8.8", "ftp://a.example", "jeffi.example.com", "https://a b.example"]) {
			expect(checkOrigin(bad).ok, bad).toBe(false);
		}
	});
	it("says why an address cannot be added", () => {
		expect(addProblem("https://a.example", ["https://a.example"])).toMatch(/Already/);
		expect(addProblem("https://a.example", [], ["https://a.example"])).toMatch(/Already/);
		expect(addProblem("https://b.example", Array.from({ length: 10 }, (_, i) => `https://h${i}.example`))).toMatch(/At most 10/);
		expect(addProblem("https://b.example", ["https://a.example"])).toBeUndefined();
	});
	it("offers 'Add this address' only for an unlisted, valid page origin", () => {
		const view = { origins: ["https://a.example"], env: ["https://b.example"], own: "http://127.0.0.1:7420" };
		expect(canAddThisPage("https://c.example", view)).toBe(true);
		expect(canAddThisPage("https://a.example", view)).toBe(false);
		expect(canAddThisPage("https://b.example", view)).toBe(false);
		expect(canAddThisPage("http://127.0.0.1:7420", view)).toBe(false);
		expect(canAddThisPage("http://public.example.com", view)).toBe(false);
	});
});
