import { afterEach, describe, expect, it, vi } from "vitest";
import { type PasskeyConn, type PasskeyOptions, passkeySignIn } from "../src/browser/passkey.ts";
import { BrowserRefusal } from "../src/browser/actions.ts";
import { BROWSER_TOOL_CLASSES } from "../src/browser/labels.ts";
import type { BrowserManager } from "../src/browser/manager.ts";
import { BROWSER_ACTIONS, createBrowserTool, FILL_ACTIONS, PASSKEY_TRIGGERS, WRITE_ACTIONS } from "../src/browser/tool.ts";
import { VaultError } from "../src/vault/bw.ts";
import type { CdpCredential } from "../src/vault/passkeys.ts";

const KEY = "S0ME-PRIVATE-KEY-MATERIAL-base64==";
const TAB = { targetId: "T1", sessionId: "S1" };

type Listener = (params: Record<string, unknown>, sessionId: string | undefined) => void;

/** A fake Chromium connection: records every command and lets a test fire events. */
function fakeConn(initialUrl = "https://app.example.com/login", fail: Record<string, string> = {}) {
	let url = initialUrl;
	const calls: { method: string; params: Record<string, unknown>; sessionId?: string }[] = [];
	const listeners = new Map<string, Set<Listener>>();
	const closers = new Set<() => void>();
	let closed = false;
	let credentialAdded = false;
	const conn: PasskeyConn = {
		async send(method, params = {}, sessionId) {
			calls.push({ method, params: structuredClone(params), ...(sessionId === undefined ? {} : { sessionId }) });
			if (closed) throw new Error("the browser connection is closed");
			if (fail[method] !== undefined) throw new Error(fail[method]);
			// Like Chromium: a credential that was never added cannot be removed.
			if (method === "WebAuthn.addCredential") credentialAdded = true;
			if (method === "WebAuthn.removeCredential" && !credentialAdded) throw new Error("Could not find a credential with that ID");
			if (method === "Target.getTargetInfo") return { targetInfo: { url } };
			if (method === "WebAuthn.addVirtualAuthenticator") return { authenticatorId: "A1" };
			if (method === "WebAuthn.getCredential") return { credential: { signCount: 6 } };
			return {};
		},
		on(method, listener) {
			if (!listeners.has(method)) listeners.set(method, new Set());
			listeners.get(method)!.add(listener);
			return () => listeners.get(method)!.delete(listener);
		},
		onClose(listener) {
			closers.add(listener);
			return () => closers.delete(listener);
		},
	};
	return {
		conn,
		calls,
		moveTo: (next: string) => (url = next),
		methods: () => calls.map((c) => c.method),
		emit: (method: string, params: Record<string, unknown>, sessionId: string | undefined = TAB.sessionId) => {
			for (const l of [...(listeners.get(method) ?? [])]) l(params, sessionId);
		},
		close: () => {
			closed = true;
			for (const c of [...closers]) c();
		},
		listenerCount: () => [...listeners.values()].reduce((n, s) => n + s.size, 0) + closers.size,
	};
}

type Fake = ReturnType<typeof fakeConn>;
type Setup = { url?: string; fail?: Record<string, string>; onTrigger?: (fake: Fake) => Promise<void> | void; onVault?: (fake: Fake) => Promise<void> | void; vaultError?: Error; timeoutMs?: number; counter?: number };

function setup(over: Setup = {}) {
	const fake = fakeConn(over.url, over.fail);
	const credential: CdpCredential = { credentialId: "AQID", isResidentCredential: true, rpId: "app.example.com", privateKey: KEY, signCount: over.counter ?? -1 };
	const finished: (number | undefined)[] = [];
	const asked: { rpId: string; item: string; credential: string }[] = [];
	const log: string[] = [];
	let triggers = 0;
	const settle = async () => {
		log.push(`settle after ${fake.methods().at(-1)}`);
	};
	const trigger = async () => {
		triggers++;
		await over.onTrigger?.(fake);
	};
	const vault = {
		async passkey(rpId: string, item: string, credentialId: string) {
			asked.push({ rpId, item, credential: credentialId });
			await over.onVault?.(fake);
			if (over.vaultError) throw over.vaultError;
			return {
				itemName: "Example",
				credential,
				finish: async (signCount?: number) => {
					credential.privateKey = "";
					finished.push(signCount);
				},
			};
		},
	};
	const options: PasskeyOptions = { conn: fake.conn, tab: TAB, vault: vault as unknown as PasskeyOptions["vault"], rpId: "app.example.com", item: "Example", credential: "cred-1", origin: "https://app.example.com", trigger, settle, timeoutMs: over.timeoutMs ?? 2_000 };
	return { fake, options, credential, finished, asked, log, triggers: () => triggers };
}

const CLEANUP = ["WebAuthn.removeCredential", "WebAuthn.clearCredentials", "WebAuthn.removeVirtualAuthenticator", "WebAuthn.disable"];
const asserted = (fake: Fake) => fake.emit("WebAuthn.credentialAsserted", { authenticatorId: "A1", credential: { signCount: 6, privateKey: KEY } });
const navigated = (fake: Fake, url: string, frame: Record<string, unknown> = {}) => fake.emit("Page.frameNavigated", { frame: { url, ...frame } });
const added = (t: ReturnType<typeof setup>) => t.fake.methods().includes("WebAuthn.addCredential");

describe("passkey sign-in", () => {
	it("loads the credential, lets the page's held call sign, turns presence off at once, removes everything, then settles", async () => {
		const t = setup({ counter: 5, onTrigger: asserted });
		const out = await passkeySignIn(t.options);
		expect(out).toEqual({ text: expect.stringContaining("Signed in to https://app.example.com with a vault passkey"), origin: "https://app.example.com" });
		expect(t.asked).toEqual([{ rpId: "app.example.com", item: "Example", credential: "cred-1" }]);
		expect(t.fake.methods()).toEqual([
			"Target.getTargetInfo",
			"Target.getTargetInfo",
			"WebAuthn.enable",
			"WebAuthn.addVirtualAuthenticator",
			"Target.getTargetInfo",
			"WebAuthn.addCredential",
			"WebAuthn.setAutomaticPresenceSimulation",
			"WebAuthn.setAutomaticPresenceSimulation",
			...CLEANUP,
		]);
		// Created with presence off; switched on only after addCredential, switched off at the assertion.
		const presence = t.fake.calls.filter((c) => c.method === "WebAuthn.setAutomaticPresenceSimulation").map((c) => c.params);
		expect(presence).toEqual([
			{ authenticatorId: "A1", enabled: true },
			{ authenticatorId: "A1", enabled: false },
		]);
		const add = t.fake.calls.find((c) => c.method === "WebAuthn.addCredential")!;
		expect(add.params).toMatchObject({ authenticatorId: "A1", credential: { rpId: "app.example.com", signCount: 5 } });
		expect(add.sessionId).toBe("S1");
		expect(t.fake.calls.find((c) => c.method === "WebAuthn.addVirtualAuthenticator")!.params).toMatchObject({ options: { automaticPresenceSimulation: false, isUserVerified: true } });
		// The trigger returns right away (no settle while armed); the page settles only after the key is gone.
		expect(t.triggers()).toBe(1);
		expect(t.log).toEqual(["settle after WebAuthn.disable"]);
		expect(t.finished).toEqual([6]);
		expect(t.credential.privateKey).toBe("");
		expect(t.fake.listenerCount()).toBe(0);
		expect(JSON.stringify(out)).not.toContain(KEY);
		// The key is in exactly one command.
		expect(t.fake.calls.filter((c) => JSON.stringify(c).includes(KEY)).map((c) => c.method)).toEqual(["WebAuthn.addCredential"]);
	});

	it("falls back to reading the counter when the event carries none", async () => {
		const t = setup({ onTrigger: (f) => f.emit("WebAuthn.credentialAsserted", { authenticatorId: "A1" }) });
		await passkeySignIn(t.options);
		expect(t.fake.methods()).toContain("WebAuthn.getCredential");
		expect(t.finished).toEqual([6]);
	});

	it("ignores an assertion from another tab", async () => {
		const t = setup({ timeoutMs: 40, onTrigger: (f) => f.emit("WebAuthn.credentialAsserted", {}, "OTHER") });
		await expect(passkeySignIn(t.options)).rejects.toThrow(/did not complete a passkey sign-in/);
		expect(t.finished).toEqual([undefined]);
		expect(t.fake.methods().slice(-4)).toEqual(CLEANUP);
		expect(t.log).toEqual([]);
	});

	it("removes everything and keeps the counter when the page never signs (timeout)", async () => {
		const t = setup({ timeoutMs: 30 });
		await expect(passkeySignIn(t.options)).rejects.toBeInstanceOf(BrowserRefusal);
		expect(t.fake.methods().slice(-4)).toEqual(CLEANUP);
		expect(t.finished).toEqual([undefined]);
		expect(t.credential.privateKey).toBe("");
		expect(t.fake.listenerCount()).toBe(0);
	});

	it.each([
		["the target is destroyed", (f: Fake) => f.emit("Target.targetDestroyed", { targetId: "T1" }, undefined), /page was closed/],
		["the session detaches", (f: Fake) => f.emit("Target.detachedFromTarget", { sessionId: "S1" }, undefined), /page was closed/],
		["the connection is lost", (f: Fake) => f.close(), /connection was lost/],
	])("cleans up when %s while waiting, without closing a tab that is already gone", async (_name, event, message) => {
		const t = setup({ onTrigger: event });
		await expect(passkeySignIn(t.options)).rejects.toThrow(message);
		expect(t.fake.methods()).toEqual(expect.arrayContaining(CLEANUP));
		expect(t.fake.methods()).not.toContain("Target.closeTarget");
		expect(t.finished).toEqual([undefined]);
		expect(t.credential.privateKey).toBe("");
		expect(t.fake.listenerCount()).toBe(0);
	});

	it("ignores another tab's destruction", async () => {
		const t = setup({
			onTrigger: (f) => {
				f.emit("Target.targetDestroyed", { targetId: "T2" }, undefined);
				asserted(f);
			},
		});
		await expect(passkeySignIn(t.options)).resolves.toBeDefined();
	});

	it("turns a protocol error into fixed text that never carries the key, and still cleans up", async () => {
		const t = setup({ fail: { "WebAuthn.addCredential": `invalid privateKey ${KEY}` } });
		const error = await passkeySignIn(t.options).catch((e: Error) => e);
		expect(error).toBeInstanceOf(BrowserRefusal);
		expect((error as Error).message).toBe("could not use the passkey safely; nothing was kept in the browser");
		expect((error as Error).message).not.toContain(KEY);
		expect(t.fake.methods().slice(-4)).toEqual(CLEANUP);
		expect(t.credential.privateKey).toBe("");
		expect(t.finished).toEqual([undefined]);
	});

	it("disables the domain even when no authenticator was created", async () => {
		const t = setup({ fail: { "WebAuthn.addVirtualAuthenticator": "boom" } });
		await expect(passkeySignIn(t.options)).rejects.toBeInstanceOf(BrowserRefusal);
		expect(t.fake.methods().slice(-2)).toEqual(["WebAuthn.addVirtualAuthenticator", "WebAuthn.disable"]);
	});

	it("keeps cleaning up when a cleanup step fails, then closes the live tab so nothing stays armed", async () => {
		const t = setup({ onTrigger: asserted, fail: { "WebAuthn.removeVirtualAuthenticator": "gone" } });
		await expect(passkeySignIn(t.options)).resolves.toBeDefined();
		expect(t.fake.methods().slice(-5)).toEqual([...CLEANUP, "Target.closeTarget"]);
		expect(t.fake.calls.at(-1)!.params).toEqual({ targetId: "T1" });
	});

	it("cleans up when the trigger itself fails, and does not settle", async () => {
		const t = setup({
			onTrigger: () => {
				throw new BrowserRefusal("e7 is not on the page");
			},
		});
		await expect(passkeySignIn(t.options)).rejects.toThrow("e7 is not on the page");
		expect(t.fake.methods().slice(-4)).toEqual(CLEANUP);
		expect(t.finished).toEqual([undefined]);
		expect(t.log).toEqual([]);
	});

	it("refuses an http page (not a secure context) before anything is loaded", async () => {
		const t = setup({ url: "http://app.example.com/", onTrigger: asserted });
		const http = { ...t.options, origin: "http://app.example.com" };
		await expect(passkeySignIn(http)).rejects.toThrow(/passkeys only work on https pages/);
		expect(t.asked).toEqual([]);
		expect(t.fake.methods()).toEqual(["Target.getTargetInfo"]);
	});

	it("the page's own `done` (its native call finished) ends the window at once: signed in, counter read first, nothing left", async () => {
		const t = setup({ counter: 5, onTrigger: () => undefined });
		const out = await passkeySignIn({ ...t.options, done: Promise.resolve(true), timeoutMs: 60_000 });
		expect(out.text).toContain("Signed in");
		expect(t.fake.methods().slice(-5)).toEqual(["WebAuthn.getCredential", ...CLEANUP]);
		expect(t.finished).toEqual([6]);
		expect(t.log).toEqual(["settle after WebAuthn.disable"]);
	});

	it("a `done` that says the page's call failed ends the window as a failure and removes the key", async () => {
		let giveUp!: (ok: boolean) => void;
		const t = setup({ onTrigger: () => giveUp(false) });
		await expect(passkeySignIn({ ...t.options, done: new Promise<boolean>((r) => (giveUp = r)), timeoutMs: 60_000 })).rejects.toThrow(/gave up/);
		expect(t.fake.methods().slice(-4)).toEqual(CLEANUP);
		expect(t.finished).toEqual([undefined]);
	});

	describe("the window", () => {
		afterEach(() => vi.useRealTimers());
		it("lasts 120 s by default, then removes the key", async () => {
			vi.useFakeTimers();
			const t = setup({ onTrigger: () => undefined });
			const { timeoutMs: _unused, ...options } = t.options;
			let end: unknown;
			void passkeySignIn(options).catch((e) => (end = e));
			await vi.advanceTimersByTimeAsync(119_000);
			expect(end).toBeUndefined();
			expect(t.fake.methods()).not.toContain("WebAuthn.disable");
			await vi.advanceTimersByTimeAsync(2_000);
			expect(String(end)).toMatch(/did not complete a passkey sign-in/);
			expect(t.fake.methods().slice(-4)).toEqual(CLEANUP);
		});
	});

	it("serves a loopback http page without an allowlist, and refuses an rpId that is not the page's own", async () => {
		const t = setup({ url: "http://localhost:3000/", onTrigger: asserted });
		const local = { ...t.options, origin: "http://localhost:3000", rpId: "localhost" };
		await expect(passkeySignIn(local)).resolves.toMatchObject({ origin: "http://localhost:3000" });
		await expect(passkeySignIn({ ...local, rpId: "evil.com" })).rejects.toThrow(/not its own/);
	});

	it("refuses a page without a usable origin", async () => {
		const t = setup({ url: "about:blank" });
		await expect(passkeySignIn(t.options)).rejects.toThrow("the page has no usable origin");
		expect(t.asked).toEqual([]);
	});

	it("passes a vault refusal through and touches no browser state", async () => {
		const t = setup({ vaultError: new VaultError("not_found", 'vault item "Example" has no passkey for app.example.com') });
		await expect(passkeySignIn(t.options)).rejects.toThrow('vault item "Example" has no passkey for app.example.com');
		expect(t.fake.methods()).toEqual(["Target.getTargetInfo"]);
	});

	it("takes the lock before the first await: two calls started together, only one runs", async () => {
		const t = setup({ onTrigger: asserted });
		const results = await Promise.allSettled([passkeySignIn(t.options), passkeySignIn(t.options)]);
		expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
		expect(String((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason)).toContain("another passkey sign-in is in progress");
		expect(t.fake.methods().filter((m) => m === "WebAuthn.enable")).toHaveLength(1);
		expect(t.fake.methods().filter((m) => m === "WebAuthn.disable")).toHaveLength(1);
		await expect(passkeySignIn(t.options)).resolves.toBeDefined(); // the lock was released
		expect(t.fake.methods().filter((m) => m === "WebAuthn.enable")).toHaveLength(2);
	});

	it("allows one sign-in at a time per browser, and releases the lock on every path", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const t = setup({ onTrigger: (f) => gate.then(() => asserted(f)) });
		const first = passkeySignIn(t.options);
		await new Promise((r) => setTimeout(r, 5));
		await expect(passkeySignIn(t.options)).rejects.toThrow("another passkey sign-in is in progress");
		release();
		await first;
		const again = setup({ onTrigger: asserted });
		await expect(passkeySignIn({ ...again.options, conn: t.options.conn, trigger: t.options.trigger })).resolves.toBeDefined();
	});
});

describe("passkey window stop signal", () => {
	it("ends the window at once when the page gives up on its call, removes everything and keeps the counter", async () => {
		const stop = new AbortController();
		const t = setup({ onTrigger: () => stop.abort() });
		await expect(passkeySignIn({ ...t.options, stop: stop.signal })).rejects.toThrow(/gave up on the sign-in/);
		expect(t.fake.methods().slice(-4)).toEqual(CLEANUP);
		expect(t.finished).toEqual([undefined]);
		expect(t.fake.listenerCount()).toBe(0);
	});

	it("an already aborted signal loads nothing into the browser", async () => {
		const stop = new AbortController();
		stop.abort();
		const t = setup({});
		await expect(passkeySignIn({ ...t.options, stop: stop.signal })).rejects.toThrow(/gave up on the sign-in/);
		expect(t.fake.methods()).not.toContain("WebAuthn.addCredential");
		expect(t.triggers()).toBe(0);
	});
});

describe("passkey cleanup of a window that never loaded the key", () => {
	it.each([
		["the tab moves before the key is added", (t: ReturnType<typeof setup>) => { const send = t.fake.conn.send; t.fake.conn.send = async (m, p, s, o) => { const r = await send(m, p, s, o); if (m === "WebAuthn.addVirtualAuthenticator") t.fake.moveTo("https://sandbox.example.com/"); return r; }; }, {}],
		["addCredential is rejected", () => undefined, { "WebAuthn.addCredential": "invalid" }],
	])("does not remove a credential that was never added and never closes the tab: %s", async (_name, arrange, fail) => {
		const t = setup({ fail });
		arrange(t);
		await expect(passkeySignIn(t.options)).rejects.toBeInstanceOf(BrowserRefusal);
		const methods = t.fake.methods();
		if (Object.keys(fail).length === 0) expect(methods).not.toContain("WebAuthn.removeCredential");
		expect(methods).toContain("WebAuthn.removeVirtualAuthenticator");
		expect(methods.at(-1)).toBe("WebAuthn.disable");
		expect(methods).not.toContain("Target.closeTarget");
		expect(t.log).toEqual([]);
	});

	it("a failed removeCredential alone (authenticator and domain removed) keeps the tab", async () => {
		const t = setup({ onTrigger: asserted, fail: { "WebAuthn.removeCredential": "gone" } });
		await expect(passkeySignIn(t.options)).resolves.toBeDefined();
		expect(t.fake.methods()).not.toContain("Target.closeTarget");
		expect(t.log).toEqual(["settle after WebAuthn.disable"]);
	});

	it("never settles a tab it closed after a failed cleanup", async () => {
		const t = setup({ onTrigger: asserted, fail: { "WebAuthn.disable": "boom" } });
		await expect(passkeySignIn(t.options)).resolves.toBeDefined();
		expect(t.fake.methods().at(-1)).toBe("Target.closeTarget");
		expect(t.log).toEqual([]);
	});

	it("keeps the key off until the listeners exist: presence is enabled after addCredential, before the trigger", async () => {
		const t = setup({ onTrigger: asserted });
		await passkeySignIn(t.options);
		const m = t.fake.methods();
		const on = t.fake.calls.findIndex((c) => c.method === "WebAuthn.setAutomaticPresenceSimulation" && c.params.enabled === true);
		expect(on).toBeGreaterThan(m.indexOf("WebAuthn.addCredential"));
	});
});

describe("passkey origin binding", () => {
	it("refuses before the vault is read when the tab is not on the approved origin", async () => {
		const t = setup({ url: "https://evil.example.com/" });
		await expect(passkeySignIn(t.options)).rejects.toThrow("the page is now on https://evil.example.com, not https://app.example.com that was approved");
		expect(t.asked).toEqual([]);
		expect(t.fake.methods()).toEqual(["Target.getTargetInfo"]);
	});

	it("refuses when the tab moved while the vault was being read: the key never reaches the browser", async () => {
		const t = setup({ onVault: (f) => void f.moveTo("https://sandbox.example.com/") });
		await expect(passkeySignIn(t.options)).rejects.toThrow(/sandbox\.example\.com, not https:\/\/app\.example\.com/);
		expect(added(t)).toBe(false);
		expect(t.credential.privateKey).toBe("");
		expect(t.finished).toEqual([undefined]);
		expect(t.fake.listenerCount()).toBe(0);
	});

	it("re-checks right before the key is added (the tab moves while the authenticator is made)", async () => {
		const t = setup();
		const send = t.fake.conn.send;
		t.fake.conn.send = async (method, params, sessionId, timeout) => {
			const result = await send(method, params, sessionId, timeout);
			if (method === "WebAuthn.addVirtualAuthenticator") t.fake.moveTo("https://sandbox.example.com/");
			return result;
		};
		await expect(passkeySignIn(t.options)).rejects.toThrow(/sandbox\.example\.com/);
		expect(added(t)).toBe(false);
		expect(t.fake.methods()).not.toContain("WebAuthn.removeCredential");
		expect(t.fake.methods().slice(-3)).toEqual(CLEANUP.slice(1));
	});

	it("aborts and cleans up when the main frame navigates to another origin before the assertion", async () => {
		const t = setup({ onTrigger: (f) => navigated(f, "https://sandbox.example.com/login") });
		await expect(passkeySignIn(t.options)).rejects.toThrow(/moved to another origin/);
		expect(t.fake.methods().slice(-4)).toEqual(CLEANUP);
		expect(t.finished).toEqual([undefined]);
		expect(t.credential.privateKey).toBe("");
		expect(t.log).toEqual([]);
	});

	it("aborts a move that happens while the vault is being read, before the key is added", async () => {
		const t = setup({ onVault: (f) => navigated(f, "https://sandbox.example.com/") });
		await expect(passkeySignIn(t.options)).rejects.toThrow(/moved to another origin/);
		expect(added(t)).toBe(false);
	});

	it("keeps going on a same-origin navigation and on a subframe's navigation", async () => {
		const t = setup({
			onTrigger: (f) => {
				navigated(f, "https://app.example.com/next");
				navigated(f, "https://evil.example.net/", { parentId: "F0" });
				f.emit("Page.frameNavigated", { frame: { url: "https://evil.example.net/" } }, "OTHER");
				asserted(f);
			},
		});
		await expect(passkeySignIn(t.options)).resolves.toBeDefined();
	});

	it("does not treat a navigation after the assertion (the login redirect) as a failure", async () => {
		const t = setup({
			onTrigger: (f) => {
				asserted(f);
				navigated(f, "https://app.example.com/home");
				navigated(f, "https://other.example.net/");
			},
		});
		await expect(passkeySignIn(t.options)).resolves.toBeDefined();
		expect(t.finished).toEqual([6]);
	});
});

describe("passkey key window", () => {
	it("aborts when the page registers a new passkey (credentialAdded), with a clear message and no counter", async () => {
		const t = setup({ onTrigger: (f) => f.emit("WebAuthn.credentialAdded", { authenticatorId: "A1", credential: { privateKey: KEY } }) });
		const error = await passkeySignIn(t.options).catch((e: Error) => e);
		expect((error as Error).message).toMatch(/tried to register a new passkey/);
		expect((error as Error).message).not.toContain(KEY);
		expect(t.fake.methods().slice(-4)).toEqual(CLEANUP);
		expect(t.finished).toEqual([undefined]);
	});

	it("does not mistake an event from another tab for a registration", async () => {
		const t = setup({
			onTrigger: (f) => {
				f.emit("WebAuthn.credentialAdded", {}, "OTHER");
				asserted(f);
			},
		});
		await expect(passkeySignIn(t.options)).resolves.toBeDefined();
	});

	it("a second assertion after the first is not served: presence is off before the page can ask again", async () => {
		const t = setup({
			onTrigger: (f) => {
				asserted(f);
				asserted(f);
			},
		});
		await passkeySignIn(t.options);
		expect(t.fake.calls.filter((c) => c.method === "WebAuthn.setAutomaticPresenceSimulation" && c.params.enabled === false)).toHaveLength(1);
		expect(t.fake.methods().lastIndexOf("WebAuthn.setAutomaticPresenceSimulation")).toBeLessThan(t.fake.methods().indexOf("WebAuthn.removeCredential"));
	});

	it("still settles the page after a successful sign-in even when settling fails", async () => {
		const t = setup({ onTrigger: asserted });
		t.options.settle = () => Promise.reject(new Error("tab gone"));
		await expect(passkeySignIn(t.options)).resolves.toBeDefined();
		expect(t.finished).toEqual([6]);
	});
});


describe("passkeys through the page guard, not an agent action", () => {
	const manager = (notices: string[]) =>
		({
			config: { allowUnattended: false },
			fills: { takeNotices: () => [], active: () => false },
			passkeys: () => ({ takeNotices: () => notices.splice(0), verify: async () => undefined, unavailable: () => undefined, outcome: async () => false }),
			get: () => session,
		}) as unknown as BrowserManager;
	const session = {
		ownerControl: false,
		touch: () => undefined,
		front: async () => undefined,
		origin: () => "https://app.example.com",
		listTabs: () => [{ index: 0, url: "https://app.example.com/login", title: "Login", current: true }],
		tabs: new Map([["T1", { targetId: "T1", sessionId: "S1", url: "https://app.example.com/login", title: "Login" }]]),
		currentTarget: "T1",
	};
	const exec = (tool: unknown, args: Record<string, unknown>) => (tool as { execute: (a: unknown, b: unknown, c: unknown) => Promise<{ output: { text?: string }[] }> }).execute(args, { conversationId: "7", memo: async () => Promise.reject(new Error("none")) }, {});

	it("while the owner's fill is running the agent's page-changing actions are refused; reads still work", async () => {
		let active = true;
		const mgr = { ...manager([]), fills: { takeNotices: () => [], active: () => active } } as unknown as BrowserManager;
		const tool = createBrowserTool({ manager: mgr });
		const click = await exec(tool, { action: "click", ref: "e1" });
		expect(click.output[0]!.text).toContain("the owner is filling a saved login");
		const nav = await exec(tool, { action: "navigate", url: "https://app.example.com/x" });
		expect(nav.output[0]!.text).toContain("the owner is filling a saved login");
		expect((await exec(tool, { action: "tabs" })).output[0]!.text).not.toContain("the owner is filling");
		active = false;
		expect((await exec(tool, { action: "tabs" })).output[0]!.text).toContain("Login");
	});

	it("the browser tool has no passkey action: the page's own request is what the owner approves", () => {
		expect(BROWSER_ACTIONS).not.toContain("passkey");
		expect(WRITE_ACTIONS.has("passkey")).toBe(false);
		expect(FILL_ACTIONS.has("passkey")).toBe(false);
		expect(BROWSER_TOOL_CLASSES["browser.passkey"]).toBeUndefined();
		const tool = createBrowserTool({ manager: manager([]) }) as unknown as { description: string };
		expect(tool.description).toContain("just click that control");
		expect(tool.description).not.toMatch(/passkey \{item/);
	});

	describe("waiting for a held request", () => {
		const waiting = (notices: string[]) => {
			let release!: () => void;
			const held = new Promise<void>((r) => (release = r));
			let pending = true;
			const settled: unknown[] = [];
			const calls: string[] = [];
			const guard = {
				pending: () => pending,
				verify: async () => void calls.push("verify"),
				unavailable: () => undefined,
				outcome: (signal?: AbortSignal, graceMs?: number) => new Promise<boolean>((resolve) => (calls.push(`outcome ${graceMs}`), signal?.addEventListener("abort", () => resolve(false), { once: true }), void held.then(() => resolve(true)))),
				takeNotices: () => notices.splice(0),
			};
			const done = () => {
				pending = false;
				notices.push("the owner denied the passkey sign-in");
				release();
			};
			const withGuard = { ...session, stopped: false, settle: async (tab: unknown) => void settled.push(tab) };
			const mgr = { config: { allowUnattended: false }, fills: { takeNotices: () => [], active: () => false }, passkeys: () => guard, get: () => withGuard } as unknown as BrowserManager;
			return { mgr, done, settled, calls };
		};
		const run = (tool: unknown, args: Record<string, unknown>, abortSignal?: AbortSignal) =>
			(tool as { execute: (a: unknown, b: unknown, c: unknown) => Promise<{ output: { text?: string }[] }> }).execute(args, { conversationId: "7", memo: async () => Promise.reject(new Error("none")) }, { abortSignal });

		it("checks every tab before an action that can start a sign-in, and gives its request a moment to arrive; reads and fills do neither", async () => {
			const w = waiting([]);
			w.done();
			const tool = createBrowserTool({ manager: w.mgr, passkeyGraceMs: 7 });
			await run(tool, { action: "tabs" });
			expect(w.calls).toEqual(["outcome 0"]);
			for (const action of ["click", "type", "press", "navigate", "reload", "back", "new_tab", "switch_tab"]) expect(PASSKEY_TRIGGERS.has(action), action).toBe(true);
			for (const action of ["snapshot", "screenshot", "eval", "fill_login", "tabs", "close_tab"]) expect(PASSKEY_TRIGGERS.has(action), action).toBe(false);
		});

		it("an action that starts a passkey request returns only after its outcome, and the result says what happened", async () => {
			const w = waiting([]);
			let result: string | undefined;
			const call = run(createBrowserTool({ manager: w.mgr }), { action: "tabs" }).then((r) => (result = r.output[0]!.text));
			await new Promise((r) => setTimeout(r, 5));
			expect(result).toBeUndefined();
			w.done();
			await call;
			expect(result).toMatch(/Passkey: the owner denied the passkey sign-in/);
			expect(w.settled).toHaveLength(1);
		});

		it("the call's own cancel ends the wait (the request keeps its own limits), without settling a page the agent left", async () => {
			const w = waiting([]);
			const controller = new AbortController();
			let result: string | undefined;
			const call = run(createBrowserTool({ manager: w.mgr }), { action: "tabs" }, controller.signal).then((r) => (result = r.output[0]!.text));
			await new Promise((r) => setTimeout(r, 5));
			expect(result).toBeUndefined();
			controller.abort();
			await call;
			expect(result).toBeDefined();
			expect(w.settled).toEqual([]);
		});
	});

	it("the page line (\"Now on:\") is read after the passkey outcome and the settle, and a result never ends in two full stops", async () => {
		let url = "https://app.example.com/login";
		const tab = { targetId: "T1", sessionId: "S1", get url() { return url; }, title: "Login" };
		const sess = { ...session, stopped: false, tabs: new Map([["T1", tab]]), labels: new Map([["e1", "Sign in."]]), click: async () => undefined, settle: async () => void (url = "https://app.example.com/home"), dialog: undefined };
		const guard = { takeNotices: () => [], verify: async () => undefined, unavailable: () => undefined, outcome: async () => { await new Promise((r) => setTimeout(r, 5)); return true; } };
		const mgr = { config: { allowUnattended: false }, fills: { takeNotices: () => [], active: () => false }, passkeys: () => guard, get: () => sess } as unknown as BrowserManager;
		const out = await exec(createBrowserTool({ manager: mgr }), { action: "click", ref: "e1" });
		expect(out.output[0]!.text).toContain("https://app.example.com/home");
		expect(out.output[0]!.text).not.toContain("/login");
		expect(out.output[0]!.text).not.toContain("..");
	});

	it("says in the result when a tab could not be guarded", async () => {
		const mgr = { ...manager([]), passkeys: () => ({ takeNotices: () => [], verify: async () => undefined, unavailable: () => "passkeys unavailable in this tab: Runtime.enable failed (app.example.com)", outcome: async () => false }) } as unknown as BrowserManager;
		const out = await exec(createBrowserTool({ manager: mgr }), { action: "tabs" });
		expect(out.output[0]!.text).toMatch(/\npasskeys unavailable in this tab: Runtime\.enable failed \(app\.example\.com\)$/);
	});

	it("tells the agent, once, what happened to a page's passkey request, with the result of its next action", async () => {
		const notices = ['no vault item has a passkey for app.example.com (a passkey is only used on the exact site it was registered for)'];
		const tool = createBrowserTool({ manager: manager(notices) });
		const first = await exec(tool, { action: "tabs" });
		expect(first.output[0]!.text).toMatch(/Passkey: no vault item has a passkey for app\.example\.com/);
		const second = await exec(tool, { action: "tabs" });
		expect(second.output[0]!.text).not.toContain("Passkey:");
	});
});
