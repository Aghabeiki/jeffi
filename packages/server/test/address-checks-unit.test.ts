import { addressPatternProblem, canonicalAddress, checkOrigin, isLocalHost, MAX_ORIGINS, MIN_PREFIX } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";

describe("shared address checks (server and Settings form use one copy)", () => {
	it("checkOrigin: one table of accepted and refused origins", () => {
		const accepted: [string, string][] = [
			["https://Jeffi.Example.com/", "https://jeffi.example.com"],
			["https://a.example:8443", "https://a.example:8443"],
			["http://192.168.1.5:7420", "http://192.168.1.5:7420"],
			["http://172.31.0.9", "http://172.31.0.9"],
			["http://127.0.0.1:7420", "http://127.0.0.1:7420"],
			["http://[::1]:7420", "http://[::1]:7420"],
			["http://[fd12:3456::1]", "http://[fd12:3456::1]"],
			["http://[::ffff:192.168.1.5]", "http://[::ffff:c0a8:105]"],
			["http://nas", "http://nas"],
			["http://box.local", "http://box.local"],
		];
		for (const [raw, origin] of accepted) expect(checkOrigin(raw), raw).toEqual({ ok: true, origin });
		const refused = ["https://*.example.com", "https://a.example/path", "https://a.example?x=1", "https://a.example#f", "https://u:p@a.example", "http://public.example.com", "http://8.8.8.8", "http://172.32.0.1", "http://[::ffff:8.8.8.8]", "http://[2001:db8::1]", "ftp://a.example", "a.example", "", " ", "https://", "https://a b.example", 5];
		for (const raw of refused) expect(checkOrigin(raw).ok, String(raw)).toBe(false);
		expect(checkOrigin("https://*.example.com")).toMatchObject({ ok: false, error: expect.stringContaining("No wildcards") });
	});

	it("checkOrigin caps an address at 255 characters", () => {
		const long = (n: number) => `https://${"a".repeat(n - "https://.example".length)}.example`;
		expect(long(255)).toHaveLength(255);
		expect(checkOrigin(long(255)).ok).toBe(true);
		expect(checkOrigin(long(256))).toMatchObject({ ok: false, error: expect.stringContaining("too long") });
		expect(MAX_ORIGINS).toBe(10);
	});

	it("isLocalHost: loopback, private ranges, mapped IPv4, .local and single-label names only", () => {
		for (const h of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.1", "[::1]", "::1", "fc00::1", "fdff::1", "::ffff:10.0.0.1", "localhost", "nas", "a.local"]) expect(isLocalHost(h), h).toBe(true);
		for (const h of ["8.8.8.8", "172.15.0.1", "172.32.0.1", "169.254.1.1", "fe80::1", "2001:db8::1", "::ffff:8.8.8.8", "example.com"]) expect(isLocalHost(h), h).toBe(false);
	});

	it("addressPatternProblem refuses invalid IPs the form used to let through", () => {
		for (const bad of ["999.999.999.999/24", "::::/64", "foo.-bar.com", "1.2.3/24", "1:2:3:4:5:6:7:8:9/64", "1::2::3/64", "0.0.0.0/0", "::/0", "*", "*.com", "10.0.0.256/24", "10.0.0.0/33", "2001:db8::/129", "-oProxyCommand=x", "host name"]) {
			expect(addressPatternProblem(bad), bad).toBeDefined();
		}
		for (const good of ["10.0.20.0/24", "10.0.0.0/8", "2001:db8::/32", "2001:db8::1/128", "::ffff:1.2.3.4/96", "*.lab.example.com", "web-1.example.com", "localhost", "10.0.0.5"]) {
			expect(addressPatternProblem(good), good).toBeUndefined();
		}
		expect(MIN_PREFIX).toEqual({ v4: 8, v6: 32 });
	});

	it("canonicalAddress: canonical forms, IPv6 by hand and via URL", () => {
		expect(canonicalAddress("EXAMPLE.com")).toEqual({ ok: true, address: "example.com" });
		expect(canonicalAddress("2001:0db8:0000::0001")).toEqual({ ok: true, address: "2001:db8::1" });
		expect(canonicalAddress("::ffff:192.168.1.10")).toEqual({ ok: true, address: "192.168.1.10" });
		for (const bad of ["1:2:3:4:5:6:7", "1:2:3:4:5:6:7:8:9", "12345::1", "::g", "1:::2", "010.0.0.1", "127.1", "fe80::1%eth0"]) expect(canonicalAddress(bad).ok, bad).toBe(false);
	});
});
