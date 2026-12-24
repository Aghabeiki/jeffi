import { describe, expect, it } from "vitest";
import { type BwFido2Credential, fieldNames } from "../src/vault/items.ts";
import { SecretMask } from "../src/vault/mask.ts";
import { candidatesIn, credentialOf, labelDuplicates, rpIdFor, toCdpCredential } from "../src/vault/passkeys.ts";

// Bytes whose base64url form has "-" and "_" (and whose base64 form has "+" and "/"), so the alphabet conversion is tested.
const KEY_BYTES = Buffer.from([0xfb, 0xff, 0xfe, 0xfa, 0xbf, 0x3e, 0x3f, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]);
const KEY = KEY_BYTES.toString("base64url");
const ID = Buffer.from([1, 2, 3, 4, 250, 251]);
const cred = (over: Record<string, unknown> = {}) => ({
	credentialId: `b64.${ID.toString("base64url")}`,
	keyType: "public-key",
	keyAlgorithm: "ECDSA",
	keyCurve: "P-256",
	keyValue: KEY,
	rpId: "example.com",
	userHandle: Buffer.from("user-1").toString("base64url"),
	userName: "alex",
	userDisplayName: "Alex",
	counter: "0",
	discoverable: "true",
	...over,
});
const item = (creds: BwFido2Credential[], over: Record<string, unknown> = {}) => ({ id: "i1", type: 1, name: "Example", login: { fido2Credentials: creds }, ...over });

describe("rpIdFor", () => {
	it("is the page's requested rpId when it is the host or a parent domain of it, else the host", () => {
		expect(rpIdFor("https://login.sso.example.com", undefined)).toEqual({ ok: true, rpId: "login.sso.example.com", host: "login.sso.example.com" });
		expect(rpIdFor("https://gitlab.com", "gitlab.com")).toMatchObject({ ok: true, rpId: "gitlab.com" });
		expect(rpIdFor("https://app.example.com", "example.com")).toMatchObject({ ok: true, rpId: "example.com", host: "app.example.com" });
		expect(rpIdFor("https://Example.COM", null)).toMatchObject({ ok: true, rpId: "example.com" });
		expect(rpIdFor("http://localhost:8080", undefined)).toMatchObject({ ok: true, rpId: "localhost" });
	});

	it("refuses a sibling, a lookalike, an IP, a mixed-case rpId and a page that is not https (or loopback, or allowlisted)", () => {
		for (const rpId of ["evil.com", "other.example.com", "example.com.evil.net", "pp.example.com", "EXAMPLE.com"]) expect(rpIdFor("https://app.example.com", rpId), rpId).toMatchObject({ ok: false });
		expect(rpIdFor("https://10.0.0.5", "0.5")).toMatchObject({ ok: false });
		expect(rpIdFor("http://app.example.com", undefined)).toMatchObject({ ok: false, why: "passkeys only work on https pages" });
		expect(rpIdFor("http://127.0.0.1:3000", undefined)).toMatchObject({ ok: true });
		expect(rpIdFor("http://[::1]:3000", undefined)).toMatchObject({ ok: true });
		expect(rpIdFor("http://nas.lan:8080", undefined)).toMatchObject({ ok: false });
		expect(rpIdFor("not a url", undefined)).toMatchObject({ ok: false });
	});

	it("refuses a public or private suffix as a parent domain: the page cannot claim a passkey for every tenant of it", () => {
		for (const [page, rpId] of [["https://evil.github.io", "github.io"], ["https://abc.ui.nabu.casa", "ui.nabu.casa"], ["https://shop.co.uk", "co.uk"], ["https://a.b.com", "com"]] as const) {
			expect(rpIdFor(page, rpId), rpId).toMatchObject({ ok: false });
		}
		// A tenant's own domain under a private suffix is fine.
		expect(rpIdFor("https://app.evil.github.io", "evil.github.io")).toMatchObject({ ok: true, rpId: "evil.github.io" });
		expect(rpIdFor("https://evil.github.io", undefined)).toMatchObject({ ok: true, rpId: "evil.github.io" });
	});
});

describe("candidatesIn", () => {
	it("matches the rpId exactly: no suffix, no prefix, no case folding", () => {
		const rpId = "app.example.com";
		expect(candidatesIn(item([cred({ rpId })]), rpId)).toHaveLength(1);
		// A parent domain's passkey is not served on a subdomain (siblings, co.uk and github.io would share it).
		const sites = [["example.com", "app.example.com"], ["example.com", "sandbox.example.com"], ["co.uk", "shop.co.uk"], ["github.io", "me.github.io"]];
		for (const [stored, host] of sites) expect(candidatesIn(item([cred({ rpId: stored })]), host!), host).toEqual([]);
		for (const other of ["evil-example.com", "example.com.evil.net", "EXAMPLE.com", "sub.app.example.com", "com", "example.co"]) {
			expect(candidatesIn(item([cred({ rpId: other })]), rpId), other).toEqual([]);
		}
	});

	it("skips unsupported, malformed and non-login items, and carries names and ids only", () => {
		const rpId = "example.com";
		const bad = [cred({ keyAlgorithm: "RSA" }), cred({ keyCurve: "P-384" }), cred({ keyType: "other" }), cred({ keyValue: "" }), cred({ credentialId: "b64.***" }), cred({ credentialId: 5 }), null] as unknown as BwFido2Credential[]; // malformed JSON from outside
		expect(candidatesIn(item(bad), rpId)).toEqual([]);
		expect(candidatesIn(item([cred()], { type: 2 }), rpId)).toEqual([]);
		expect(candidatesIn({ ...item([cred()]), id: undefined }, rpId)).toEqual([]);
		const [one] = candidatesIn(item([cred({ counter: "7" })]), rpId);
		expect(one).toEqual({ id: `i1|b64.${ID.toString("base64url")}`, itemId: "i1", itemName: "Example", label: "alex", username: "alex", credentialId: `b64.${ID.toString("base64url")}`, rpId: "example.com", counter: 7 });
		expect(JSON.stringify(one)).not.toContain(KEY);
	});

	it("lists one candidate per credential, labelled by user name, else display name, else item name", () => {
		const second = Buffer.from("second").toString("base64url");
		const third = Buffer.from("third").toString("base64url");
		const found = candidatesIn(item([cred(), cred({ credentialId: `b64.${second}`, userName: "", userDisplayName: "Work" }), cred({ credentialId: `b64.${third}`, userName: undefined, userDisplayName: undefined })]), "example.com");
		expect(found.map((c) => c.label)).toEqual(["alex", "Work", "Example"]);
		expect(new Set(found.map((c) => c.id)).size).toBe(3);
	});

	it("narrows to the credentials the page allowed", () => {
		const second = Buffer.from("second");
		const it2 = item([cred(), cred({ credentialId: `b64.${second.toString("base64url")}` })]);
		expect(candidatesIn(it2, "example.com", [second]).map((c) => c.credentialId)).toEqual([`b64.${second.toString("base64url")}`]);
		expect(candidatesIn(it2, "example.com", [Buffer.from("none")])).toEqual([]);
		expect(candidatesIn(it2, "example.com", [])).toHaveLength(2);
	});

	it("accepts a legacy GUID credential id", () => {
		const guid = "01020304-0506-4708-8900-aabbccddeeff";
		expect(candidatesIn(item([cred({ credentialId: guid })]), "example.com")).toHaveLength(1);
		expect(toCdpCredential(cred({ credentialId: guid })).credentialId).toBe(Buffer.from("0102030405064708" + "8900aabbccddeeff", "hex").toString("base64"));
	});
});

describe("labelDuplicates", () => {
	it("tells equal labels apart by the user name, then the item, then the credential", () => {
		const other = Buffer.from("other").toString("base64url");
		const third = Buffer.from("third").toString("base64url");
		const list = [
			...candidatesIn(item([cred({ userName: "", userDisplayName: "Work" })], { id: "a", name: "Work login" }), "example.com"),
			...candidatesIn(item([cred({ credentialId: `b64.${other}`, userName: "", userDisplayName: "Work" })], { id: "b", name: "Work backup" }), "example.com"),
			...candidatesIn(item([cred({ credentialId: `b64.${third}`, userName: "alex" })], { id: "c", name: "Solo" }), "example.com"),
		];
		expect(list.map((c) => c.label)).toEqual(["Work", "Work", "alex"]);
		const labelled = labelDuplicates(list).map((c) => c.label);
		expect(labelled).toEqual(["Work — Work login", "Work — Work backup", "alex"]);
	});

	it("numbers them when item and user name are the same too", () => {
		const other = Buffer.from("other").toString("base64url");
		const list = candidatesIn(item([cred(), cred({ credentialId: `b64.${other}` })]), "example.com");
		const labelled = labelDuplicates(list).map((c) => c.label);
		expect(new Set(labelled).size).toBe(2);
		expect(labelled).toEqual(["alex — Example (1)", "alex — Example (2)"]);
	});
});

describe("toCdpCredential", () => {
	it("converts to the standard base64 Chrome wants and loads a missing counter as -1", () => {
		const out = toCdpCredential(cred());
		expect(out).toEqual({
			credentialId: ID.toString("base64"),
			isResidentCredential: true,
			rpId: "example.com",
			privateKey: KEY_BYTES.toString("base64"),
			userHandle: Buffer.from("user-1").toString("base64"),
			signCount: -1,
			userName: "alex",
			userDisplayName: "Alex",
		});
		expect(out.privateKey).toMatch(/[+/]/);
		expect(KEY).toMatch(/[-_]/);
		expect(toCdpCredential(cred({ counter: "41" })).signCount).toBe(41);
		expect(toCdpCredential(cred({ counter: "junk" })).signCount).toBe(-1);
		expect(toCdpCredential(cred({ discoverable: "false", userHandle: undefined })).isResidentCredential).toBe(false);
		expect("userHandle" in toCdpCredential(cred({ userHandle: "" }))).toBe(false);
	});

	it("refuses what it cannot sign with", () => {
		expect(() => toCdpCredential(cred({ keyAlgorithm: "RSA" }))).toThrow("unsupported passkey");
		expect(() => toCdpCredential(undefined)).toThrow("unsupported passkey");
	});
});

describe("credentialOf", () => {
	it("finds the credential a candidate names, or none once it is gone", () => {
		const it1 = item([cred()]);
		const [c] = candidatesIn(it1, "example.com");
		expect(credentialOf(it1, c!)?.userName).toBe("alex");
		expect(credentialOf(item([]), c!)).toBeUndefined();
		expect(credentialOf(item([cred({ rpId: "other.com" })]), c!)).toBeUndefined();
	});
});

describe("passkey visibility and masking", () => {
	it("lists a passkey item's `passkey` field name (never a value)", () => {
		expect(fieldNames(item([cred()]))).toEqual(["passkey"]);
		expect(fieldNames(item([]))).toEqual([]);
	});

	it("masks a leased key only until it is released, and keeps a permanently added value", () => {
		const mask = new SecretMask();
		const key = toCdpCredential(cred()).privateKey;
		const releaseA = mask.lease([KEY, key]);
		const releaseB = mask.lease([KEY, key]);
		expect(mask.apply(`k ${KEY} ${key}`)).toBe("k *** ***");
		releaseA();
		expect(mask.apply(KEY)).toBe("***");
		releaseB();
		releaseB();
		expect(mask.apply(`k ${KEY} ${key}`)).toBe(`k ${KEY} ${key}`);
		mask.add([KEY]);
		mask.lease([KEY])();
		expect(mask.apply(KEY)).toBe("***");
	});
});
