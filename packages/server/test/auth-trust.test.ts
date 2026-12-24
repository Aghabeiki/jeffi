import { describe, expect, it } from "vitest";
import { isTrustedProxy, normalizeAddress } from "../src/auth/trust.ts";

describe("trusted proxy addresses", () => {
	it("unwraps IPv4-mapped IPv6 in dotted and hex spelling", () => {
		expect(normalizeAddress("::ffff:10.0.0.1")).toBe("10.0.0.1");
		expect(normalizeAddress("::ffff:a00:1")).toBe("10.0.0.1");
		expect(normalizeAddress("::1")).toBe("::1");
		expect(normalizeAddress(undefined)).toBe("");
		expect(normalizeAddress("not-an-ip")).toBe("not-an-ip");
	});

	it("trusts loopback and private peers, however the socket spells them", () => {
		for (const a of ["127.0.0.1", "::1", "fd12::1", "::ffff:192.168.1.5", "::ffff:7f00:1", "::ffff:c0a8:105"]) expect(isTrustedProxy(a), a).toBe(true);
		for (const a of ["8.8.8.8", "::ffff:808:808", "2001:4860::1", undefined]) expect(isTrustedProxy(a), String(a)).toBe(false);
	});

	it("reads every spelling of the IPv6 loopback and of mapped private addresses as the same address", () => {
		for (const a of ["0:0:0:0:0:0:0:1", "0000:0000:0000:0000:0000:0000:0000:0001", "[::1]", "::ffff:127.0.0.1", "0:0:0:0:0:ffff:a00:1", "FD12:0:0:0:0:0:0:1"]) expect(isTrustedProxy(a), a).toBe(true);
	});

	it("does not widen the proxy trust to link-local or CGNAT peers (only a model endpoint may be there)", () => {
		for (const a of ["169.254.1.1", "100.64.0.1", "fe80::1", "::ffff:100.64.0.1"]) expect(isTrustedProxy(a), a).toBe(false);
	});
});
