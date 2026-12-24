/** Bitwarden URI rules for saved logins (vault/logins.ts). Pure functions. */
import { describe, expect, it } from "vitest";
import { loginCandidatesIn, matchesLoginUri, registrableDomain } from "../src/vault/logins.ts";

const m = (uri: string, match: number | null, origin: string) => matchesLoginUri({ uri, match }, origin);

describe("matchesLoginUri", () => {
	it("starts-with (2) stops at the authority boundary", () => {
		expect(m("https://example.com", 2, "https://example.com.evil.net")).toBe(false);
		expect(m("https://example.com", 2, "https://example.com")).toBe(true);
		expect(m("https://example.com/login", 2, "https://example.com")).toBe(false);
		expect(m("https://example.com/login", 2, "https://example.com/login/sso")).toBe(true);
	});

	it("starts-with (2) honours the saved path and query on a segment boundary", () => {
		const saved = "https://host.lan/grafana";
		expect(m(saved, 2, "https://host.lan/grafana")).toBe(true);
		expect(m(saved, 2, "https://host.lan/grafana/d/x?y=1")).toBe(true);
		expect(m(saved, 2, "https://host.lan/grafanax")).toBe(false);
		expect(m(saved, 2, "https://host.lan/")).toBe(false);
		expect(m(saved, 2, "https://host.lan")).toBe(false);
		expect(m("https://host.lan/login?next=a", 2, "https://host.lan/login?next=a&b=1")).toBe(true);
		expect(m("https://host.lan/login?next=a", 2, "https://host.lan/login")).toBe(false);
	});

	it("exact (3) and regex (4) use the full page URL", () => {
		expect(m("https://host.lan/login", 3, "https://host.lan/login")).toBe(true);
		expect(m("https://host.lan/login", 3, "https://host.lan/other")).toBe(false);
		expect(m("https://host.lan/login", 3, "https://host.lan/login?x=1")).toBe(false);
		expect(m("^https://host\\.lan/login$", 4, "https://host.lan/login")).toBe(true);
		expect(m("^https://host\\.lan/login$", 4, "https://host.lan/other")).toBe(false);
	});

	it("regex (4) works on anchored and metacharacter patterns", () => {
		expect(m("^https://(app|sso)\\.example\\.com$", 4, "https://sso.example.com")).toBe(true);
		expect(m("^https://app\\.example\\.com$", 4, "https://app.example.com.evil.net")).toBe(false);
		expect(m("(", 4, "https://x.com")).toBe(false);
	});

	it("base domain (0) is the registrable domain, not just subdomains", () => {
		expect(m("https://www.example.com", 0, "https://app.example.com")).toBe(true);
		expect(m("https://login.example.co.uk", 0, "https://example.co.uk")).toBe(true);
		expect(m("https://example.com", 0, "https://example.org")).toBe(false);
		expect(m("https://a.example.co.uk", 0, "https://b.other.co.uk")).toBe(false);
		expect(m("https://example.com", 0, "https://example.com.evil.net")).toBe(false);
	});

	it("base domain: google.com never matches script.google.com; bare suffixes and tenants never match", () => {
		expect(m("https://google.com", null, "https://script.google.com")).toBe(false);
		expect(m("https://accounts.google.com", null, "https://mail.google.com")).toBe(true);
		expect(m("https://com", 0, "https://anything.com")).toBe(false);
		expect(m("https://co.uk", 0, "https://shop.co.uk")).toBe(false);
		expect(m("https://alice.github.io", 0, "https://bob.github.io")).toBe(false);
		expect(m("https://github.io", 0, "https://bob.github.io")).toBe(false);
		expect(m("https://10.0.0.5", 0, "https://10.0.0.6")).toBe(false);
		expect(m("http://192.168.1.1", 0, "http://192.168.1.1")).toBe(true);
	});

	it("base domain: private suffixes are separate tenants", () => {
		for (const [a, b] of [["a.ui.nabu.casa", "b.ui.nabu.casa"], ["a.duckdns.org", "b.duckdns.org"], ["a.synology.me", "b.synology.me"], ["a.tail1.ts.net", "b.tail2.ts.net"], ["a.s3.amazonaws.com", "b.s3.amazonaws.com"], ["a.me.uk", "b.me.uk"]]) {
			expect(m(`https://${a}`, 0, `https://${b}`)).toBe(false);
			expect(m(`https://${a}`, 0, `https://x.${a}`)).toBe(true);
		}
	});

	it("host (1), exact (3), never (5), and https is never downgraded", () => {
		expect(m("https://a.example.com", 1, "https://b.example.com")).toBe(false);
		expect(m("https://a.example.com", 1, "https://a.example.com")).toBe(true);
		expect(m("https://example.com/", 3, "https://example.com")).toBe(true);
		expect(m("https://example.com", 5, "https://example.com")).toBe(false);
		expect(m("https://example.com", 0, "http://example.com")).toBe(false);
	});

	it("registrableDomain", () => {
		expect(registrableDomain("a.b.example.com")).toBe("example.com");
		expect(registrableDomain("com")).toBeUndefined();
		expect(registrableDomain("co.uk")).toBeUndefined();
		expect(registrableDomain("1.2.3.4")).toBeUndefined();
		expect(registrableDomain("x.vercel.app")).toBe("x.vercel.app");
	});
});

describe("loginCandidatesIn", () => {
	const item = (id: string, name: string, username: string, uris: { uri: string; match?: number }[]) => ({ id, name, type: 1, login: { username, password: "pw-long-enough", uris } });
	it("`exact` looks at the matched URIs only", () => {
		// `a` matched through the base domain; its other URI is the exact host but is set to never match.
		const a = item("a", "A", "u1", [{ uri: "https://example.com" }, { uri: "https://app.example.com", match: 5 }]);
		const b = item("b", "B", "u2", [{ uri: "https://app.example.com", match: 1 }]);
		expect(loginCandidatesIn([a, b] as never, "https://app.example.com").map((c) => c.id)).toEqual(["b", "a"]);
	});

	it("labels repeat-usernames as `username — item`", () => {
		const items = [item("a", "Work", "me@x.com", [{ uri: "https://x.com" }]), item("b", "Personal", "me@x.com", [{ uri: "https://x.com" }]), item("c", "Other", "you@x.com", [{ uri: "https://x.com" }])];
		expect(loginCandidatesIn(items as never, "https://x.com").map((c) => c.label)).toEqual(["me@x.com — Work", "me@x.com — Personal", "you@x.com"]);
	});
});

describe("regex URI match (match: 4)", () => {
	it("still matches a plain pattern", () => {
		expect(matchesLoginUri({ uri: "^https://app\\.example\\.com/.*", match: 4 }, "https://app.example.com/login")).toBe(true);
		expect(matchesLoginUri({ uri: "^https://app\\.example\\.com/.*", match: 4 }, "https://evil.test/")).toBe(false);
	});

	it("refuses a catastrophic pattern at once and caps the lengths it will evaluate", () => {
		const page = `https://example.com/${"a".repeat(40)}!`;
		const started = Date.now();
		expect(matchesLoginUri({ uri: "^(a+)+$", match: 4 }, page)).toBe(false);
		// Anchored, so it can never match (the page ends in "!"): only the time bound ends it, on any machine load.
		expect(matchesLoginUri({ uri: "^(.*a){20}$", match: 4 }, page)).toBe(false);
		expect(matchesLoginUri({ uri: `^${"a?".repeat(300)}`, match: 4 }, page)).toBe(false);
		expect(matchesLoginUri({ uri: ".", match: 4 }, `https://example.com/${"a".repeat(5000)}`)).toBe(false);
		// Two patterns run into the 50 ms bound; the rest are refused before running.
		expect(Date.now() - started).toBeLessThan(400);
	});
});

describe("SecretMask", () => {
	it("masks the JSON-escaped form of a value (it travels through JSON.stringify in a snapshot or eval result)", async () => {
		const { SecretMask } = await import("../src/vault/mask.ts");
		const mask = new SecretMask();
		mask.add(['pa"ss\\word1']);
		expect(mask.apply(JSON.stringify('x pa"ss\\word1 y'))).toBe('"x *** y"');
	});

	it("a leased value is masked only until released", async () => {
		const { SecretMask } = await import("../src/vault/mask.ts");
		const mask = new SecretMask();
		const release = mask.lease(["123456"]);
		expect(mask.apply("code 123456")).toBe("code ***");
		release();
		expect(mask.apply("code 123456")).toBe("code 123456");
	});
});
