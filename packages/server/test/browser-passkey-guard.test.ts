import { afterEach, describe, expect, it, vi } from "vitest";
import type { LiveAnswer, LivePromptSpec } from "../src/approvals/live.ts";
import { PasskeyGuard, type PasskeyGuardOptions } from "../src/browser/passkey-guard.ts";
import { parseShimMessage, shimProbe, shimSource } from "../src/browser/passkey-shim.ts";
import type { CdpCredential } from "../src/vault/passkeys.ts";

const KEY = "S0ME-PRIVATE-KEY-MATERIAL-base64==";
const ORIGIN = "https://app.example.com";
const SECRET = "per-browser-secret";
const SLOT = "__pkslot";

type Listener = (params: Record<string, unknown>, sessionId: string | undefined) => void;
afterEach(() => vi.useRealTimers());
const tick = () => (vi.isFakeTimers() ? vi.advanceTimersByTimeAsync(0).then(() => undefined) : new Promise<void>((r) => setTimeout(r, 0)));
const settle = async () => {
	for (let i = 0; i < 6; i++) await tick();
};

/** A fake Chromium connection: records commands, serves target info, lets a test fire events. */
function fakeBrowser(over: { failOn?: Record<string, string>; hang?: Set<string>; slow?: Set<string>; onSend?: (method: string, sessionId: string | undefined, b: { emit: (method: string, params: Record<string, unknown>, sessionId?: string) => void }) => void } = {}) {
	const calls: { method: string; params: Record<string, unknown>; sessionId?: string }[] = [];
	const listeners = new Map<string, Set<Listener>>();
	const closers = new Set<() => void>();
	const urls = new Map<string, string>();
	const probes = new Map<string, string>();
	const targetInfos: { targetId: string; type: string; url: string }[] = [];
	let attachN = 0;
	const conn = {
		async send(method: string, params: Record<string, unknown> = {}, sessionId?: string) {
			calls.push({ method, params: structuredClone(params), ...(sessionId === undefined ? {} : { sessionId }) });
			over.onSend?.(method, sessionId, api);
			if (over.hang?.has(method)) return new Promise(() => undefined);
			if (over.slow?.has(method)) await new Promise((r) => setTimeout(r, 5));
			if (over.failOn?.[method] !== undefined) throw new Error(over.failOn[method]);
			if (method === "Page.addScriptToEvaluateOnNewDocument") return { identifier: `script-${sessionId}` };
			if (method === "Target.getTargets") return { targetInfos: structuredClone(targetInfos) };
			if (method === "Target.attachToTarget") return { sessionId: `X${++attachN}` };
			if (method === "Target.getTargetInfo") return { targetInfo: { url: urls.get(String(params.targetId)) ?? ORIGIN } };
			if (method === "WebAuthn.addVirtualAuthenticator") return { authenticatorId: "A1" };
			if (method === "WebAuthn.getCredential") return { credential: { signCount: 6 } };
			if (method === "Runtime.evaluate" && String(params.expression).includes("CredentialsContainer")) return { result: { value: probes.get(sessionId ?? "") ?? "ok" } };
			return {};
		},
		on(method: string, listener: Listener) {
			if (!listeners.has(method)) listeners.set(method, new Set());
			listeners.get(method)!.add(listener);
			return () => listeners.get(method)!.delete(listener);
		},
		// The attach event is never emitted by this fake: the wait ends at once, as its timeout would.
		waitFor: () => Promise.reject(new Error("timeout")),
		onClose(listener: () => void) {
			closers.add(listener);
			return () => closers.delete(listener);
		},
	};
	const api = {
		conn,
		calls,
		urls,
		probes,
		targetInfos,
		emit: (method: string, params: Record<string, unknown>, sessionId?: string) => {
			for (const l of [...(listeners.get(method) ?? [])]) l(params, sessionId);
		},
		close: () => closers.forEach((c) => c()),
		methods: () => calls.map((c) => c.method),
		count: (method: string) => calls.filter((c) => c.method === method).length,
		listenerCount: () => [...listeners.values()].reduce((n, s) => n + s.size, 0) + closers.size,
		answers: () => calls.filter((c) => c.method === "Runtime.evaluate" && String(c.params.expression).includes("(\"")).map((c) => ({ sessionId: c.sessionId, contextId: c.params.contextId, expression: String(c.params.expression) })),
	};
	return api;
}
type Browser = ReturnType<typeof fakeBrowser>;

interface Rig {
	b: Browser;
	guard: PasskeyGuard;
	asked: { spec: LivePromptSpec; signal: AbortSignal | undefined }[];
	answerWith: (a: LiveAnswer) => void;
	changes: number[];
	vault: { unlocked: boolean; lockedListeners: Set<() => void> };
	finished: (number | undefined)[];
	passkeyCalls: { rpId: string; item: string; credential: string }[];
	lookups: { rpId: string; allow: Buffer[] | undefined }[];
	logs: string[];
	bindName: () => string;
	call: (msg: Record<string, unknown>, sessionId?: string, contextId?: number) => void;
	credential: CdpCredential;
}

async function rig(over: { candidates?: { id: string; name: string; label?: string }[]; unlocked?: boolean; browser?: Browser; options?: Partial<PasskeyGuardOptions>; autoAnswer?: LiveAnswer } = {}): Promise<Rig> {
	const b = over.browser ?? fakeBrowser();
	const asked: Rig["asked"] = [];
	let pending: ((a: LiveAnswer) => void) | undefined;
	const finished: Rig["finished"] = [];
	const passkeyCalls: Rig["passkeyCalls"] = [];
	const credential: CdpCredential = { credentialId: "AQID", isResidentCredential: true, rpId: "app.example.com", privateKey: KEY, signCount: -1 };
	const vault = { unlocked: over.unlocked ?? true, lockedListeners: new Set<() => void>() };
	const lookups: Rig["lookups"] = [];
	const logs: string[] = [];
	const candidates = (over.candidates ?? [{ id: "item-1", name: "Example" }]).map((c) => ({ id: `${c.id}|cred`, itemId: c.id, itemName: c.name, label: c.label ?? c.name, credentialId: "cred", rpId: "app.example.com", counter: 0 }));
	const options: PasskeyGuardOptions = {
		conn: b.conn,
		conversationId: "7",
		secret: SECRET,
		slot: SLOT,
		vault: {
			get unlocked() {
				return vault.unlocked;
			},
			onChange: (l: () => void) => (vault.lockedListeners.add(l), () => vault.lockedListeners.delete(l)),
			passkeyCandidates: async (rpId: string, allow?: Buffer[]) => {
				lookups.push({ rpId, allow });
				return candidates;
			},
			passkey: async (rpId: string, item: string, credentialId: string) => {
				passkeyCalls.push({ rpId, item, credential: credentialId });
				return { itemName: candidates.find((c) => c.itemId === item)?.itemName ?? "?", credential, finish: async (n?: number) => { credential.privateKey = ""; finished.push(n); } };
			},
		} as unknown as PasskeyGuardOptions["vault"],
		prompts: {
			ask: (spec, signal) =>
				new Promise<LiveAnswer>((resolve) => {
					asked.push({ spec, signal });
					pending = resolve;
					signal?.addEventListener("abort", () => resolve({ kind: "withdrawn" }), { once: true });
					if (over.autoAnswer !== undefined) resolve(over.autoAnswer);
				}),
		},
		onChange: () => undefined,
		log: (line: string) => logs.push(line),
		windowMs: 500,
		unlockWaitMs: 60,
		cooldownMs: 40,
		...over.options,
	};
	const changes: number[] = [];
	const wrapped = { ...options, onChange: () => changes.push(1) };
	const guard = await PasskeyGuard.start(wrapped);
	const bindName = () => String(b.calls.find((c) => c.method === "Runtime.addBinding")?.params.name);
	let n = 0;
	return {
		b,
		guard,
		asked,
		answerWith: (a) => pending?.(a),
		changes,
		vault,
		finished,
		passkeyCalls,
		lookups,
		logs,
		bindName,
		credential,
		call: (msg, sessionId = "S1", contextId = 7) => b.emit("Runtime.bindingCalled", { name: bindName(), payload: JSON.stringify({ id: `m${++n}`, ...msg }), executionContextId: contextId }, sessionId),
	};
}

/** A page target attached with the standard context for origin ORIGIN. */
async function page(t: Rig, sessionId = "S1", targetId = "T1", origin = ORIGIN, contextId = 7, extra: Record<string, unknown> = {}): Promise<void> {
	t.b.urls.set(targetId, `${origin}/login`);
	t.b.emit("Target.attachedToTarget", { sessionId, targetInfo: { type: "page", targetId }, waitingForDebugger: false, ...extra });
	await settle();
	t.b.emit("Runtime.executionContextCreated", { context: { id: contextId, origin } }, sessionId);
}

const CLEANUP = ["WebAuthn.removeCredential", "WebAuthn.clearCredentials", "WebAuthn.removeVirtualAuthenticator", "WebAuthn.disable"];
const asserted = (b: Browser, sessionId = "S1") => b.emit("WebAuthn.credentialAsserted", { authenticatorId: "A1", credential: { signCount: 6, privateKey: KEY } }, sessionId);
const secretFree = (value: unknown) => expect(JSON.stringify(value)).not.toContain(KEY);

describe("passkey guard: attaching", () => {
	it("auto-attaches with the debugger paused, and guards a page with the wrapper, the binding and its own auto-attach", async () => {
		const t = await rig();
		expect(t.b.calls[0]).toMatchObject({ method: "Target.setAutoAttach", params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true } });
		await page(t);
		const mine = t.b.calls.filter((c) => c.sessionId === "S1").map((c) => c.method);
		expect(mine).toEqual(["Runtime.enable", "Runtime.addBinding", "Page.enable", "Page.addScriptToEvaluateOnNewDocument", "Target.setAutoAttach", "Runtime.runIfWaitingForDebugger"]);
		const script = t.b.calls.find((c) => c.method === "Page.addScriptToEvaluateOnNewDocument")!;
		expect(script.params).toMatchObject({ runImmediately: true });
		expect(String(script.params.source)).toContain(t.bindName());
	});

	it("a paused popup gets every setup command queued before it is resumed (it answers nothing until then)", async () => {
		const t = await rig();
		t.b.emit("Target.attachedToTarget", { sessionId: "P1", targetInfo: { type: "page", targetId: "T9" }, waitingForDebugger: true });
		await settle();
		const methods = t.b.calls.filter((c) => c.sessionId === "P1").map((c) => c.method);
		expect(methods.at(-1)).toBe("Runtime.runIfWaitingForDebugger");
		expect(methods.slice(0, -1)).toContain("Page.addScriptToEvaluateOnNewDocument");
	});

	it("resumes a paused worker without guarding it, and still resumes a page whose setup fails", async () => {
		const failing = fakeBrowser({ failOn: { "Runtime.enable": "boom" } });
		const t = await rig({ browser: failing });
		failing.emit("Target.attachedToTarget", { sessionId: "W1", targetInfo: { type: "service_worker", targetId: "W" }, waitingForDebugger: true });
		failing.emit("Target.attachedToTarget", { sessionId: "S1", targetInfo: { type: "page", targetId: "T1" }, waitingForDebugger: true });
		await settle();
		expect(failing.calls.filter((c) => c.sessionId === "W1").map((c) => c.method)).toEqual(["Runtime.runIfWaitingForDebugger"]);
		expect(failing.calls.filter((c) => c.sessionId === "S1").map((c) => c.method)).toContain("Runtime.runIfWaitingForDebugger");
		expect(t.guard).toBeDefined();
	});

	it("a cross-site iframe gets its own session guarded, and its request is served through that session", async () => {
		const t = await rig({ autoAnswer: { kind: "approved" } });
		await page(t, "S1", "T1");
		t.b.urls.set("F1", "https://idp.example.net/frame");
		t.b.emit("Target.attachedToTarget", { sessionId: "F1s", targetInfo: { type: "iframe", targetId: "F1" }, waitingForDebugger: true }, "S1");
		await settle();
		expect(t.b.calls.filter((c) => c.sessionId === "F1s").map((c) => c.method)).toContain("Page.addScriptToEvaluateOnNewDocument");
		t.b.emit("Runtime.executionContextCreated", { context: { id: 3, origin: "https://idp.example.net" } }, "F1s");
		t.call({ op: "get", rpId: null }, "F1s", 3);
		await settle();
		asserted(t.b, "F1s");
		await settle();
		expect(t.passkeyCalls).toEqual([{ rpId: "idp.example.net", item: "item-1", credential: "cred" }]);
		expect(t.b.calls.filter((c) => c.method === "WebAuthn.addCredential").map((c) => c.sessionId)).toEqual(["F1s"]);
		expect(t.b.answers()).toEqual([expect.objectContaining({ sessionId: "F1s", contextId: 3, expression: expect.stringContaining(", true, ") })]);
	});

	it("the card for a cross-site iframe names the frame's site and the top page's, taken from the browser", async () => {
		const t = await rig();
		await page(t, "S1", "T1", "https://evil.example");
		t.b.urls.set("F1", "https://accounts.example/frame");
		t.b.emit("Target.attachedToTarget", { sessionId: "F1s", targetInfo: { type: "iframe", targetId: "F1" }, waitingForDebugger: true }, "S1");
		await settle();
		t.b.emit("Runtime.executionContextCreated", { context: { id: 3, origin: "https://accounts.example" } }, "F1s");
		t.call({ op: "get", rpId: null }, "F1s", 3);
		await settle();
		expect(t.asked).toHaveLength(1);
		expect(t.asked[0]!.spec.summary).toBe("Sign in to accounts.example, inside evil.example with a vault passkey");
		expect(t.asked[0]!.spec.arguments).toMatchObject({ origin: "https://accounts.example", topOrigin: "https://evil.example" });
	});

	it("an iframe already known from the browser-level auto-attach gets its top page when the page-level attach names it", async () => {
		const t = await rig();
		await page(t, "S1", "T1", "https://evil.example");
		t.b.urls.set("F1", "https://accounts.example/frame");
		// First seen at guard start by the browser-level auto-attach (no parent), then by the page's own.
		t.b.emit("Target.attachedToTarget", { sessionId: "F1a", targetInfo: { type: "iframe", targetId: "F1" }, waitingForDebugger: true });
		await settle();
		t.b.emit("Target.attachedToTarget", { sessionId: "F1b", targetInfo: { type: "iframe", targetId: "F1" }, waitingForDebugger: true }, "S1");
		await settle();
		t.b.emit("Runtime.executionContextCreated", { context: { id: 3, origin: "https://accounts.example" } }, "F1a");
		t.call({ op: "get", rpId: null }, "F1a", 3);
		await settle();
		expect(t.asked).toHaveLength(1);
		expect(t.asked[0]!.spec.arguments).toMatchObject({ topOrigin: "https://evil.example" });
	});

	it("a frame whose embedding page is unknown gets no card", async () => {
		const t = await rig();
		t.b.urls.set("F1", "https://accounts.example/frame");
		t.b.emit("Target.attachedToTarget", { sessionId: "F1s", targetInfo: { type: "iframe", targetId: "F1" }, waitingForDebugger: true }, "GONE");
		await settle();
		t.b.emit("Runtime.executionContextCreated", { context: { id: 3, origin: "https://accounts.example" } }, "F1s");
		t.call({ op: "get", rpId: null }, "F1s", 3);
		await settle();
		expect(t.asked).toHaveLength(0);
	});

	it("two sessions on one target guard it once, and one call seen twice makes one request", async () => {
		const t = await rig();
		await page(t, "S1", "T1");
		t.b.emit("Target.attachedToTarget", { sessionId: "S2", targetInfo: { type: "page", targetId: "T1" }, waitingForDebugger: false });
		await settle();
		expect(t.b.calls.filter((c) => c.sessionId === "S2").map((c) => c.method)).toEqual(["Runtime.runIfWaitingForDebugger"]);
		t.call({ op: "get", rpId: null });
		await settle();
		expect(t.asked).toHaveLength(1);
	});
});

describe("passkey guard: lifecycle", () => {
	it("start returns only after the targets that already exist are set up (the first navigation cannot beat the wrapper)", async () => {
		const b = fakeBrowser({
			slow: new Set(["Page.addScriptToEvaluateOnNewDocument"]),
			onSend: (method, _sid, api) => method === "Target.setAutoAttach" && api.emit("Target.attachedToTarget", { sessionId: "S1", targetInfo: { type: "page", targetId: "T1" }, waitingForDebugger: false }),
		});
		const t = await rig({ browser: b });
		expect(b.methods()).toContain("Page.addScriptToEvaluateOnNewDocument");
		b.urls.set("T1", `${ORIGIN}/login`);
		b.emit("Runtime.executionContextCreated", { context: { id: 7, origin: ORIGIN } }, "S1");
		t.call({ op: "get", rpId: null });
		await settle();
		expect(t.asked).toHaveLength(1);
	});

	it("stop takes the wrapper out of the targets: switched off, script and binding removed, Runtime disabled, auto-attach off", async () => {
		const t = await rig();
		await page(t);
		t.call({ op: "get", rpId: null });
		await settle();
		await t.guard.stop();
		const sent = t.b.calls.filter((c) => c.sessionId === "S1").map((c) => c.method);
		// Switched off first, Runtime disabled last.
		expect(sent.at(-1)).toBe("Runtime.disable");
		expect(sent.lastIndexOf("Runtime.evaluate")).toBeLessThan(sent.indexOf("Page.removeScriptToEvaluateOnNewDocument"));
		expect(t.b.calls.find((c) => c.method === "Page.removeScriptToEvaluateOnNewDocument")?.params).toEqual({ identifier: "script-S1" });
		expect(t.b.calls.find((c) => c.method === "Runtime.removeBinding")?.params).toMatchObject({ name: t.bindName() });
		expect(t.b.calls.filter((c) => c.method === "Target.setAutoAttach").at(-1)?.params).toMatchObject({ autoAttach: false });
		expect(t.b.calls.some((c) => c.method === "Runtime.evaluate" && String(c.params.expression).endsWith('("", false, "passkeys are not available here")'))).toBe(true);
		expect(t.asked[0]!.signal?.aborted).toBe(true);
		expect(t.b.listenerCount()).toBe(0);
		await t.guard.stop();
	});

	it("stop on a lost connection does not hang or throw", async () => {
		const t = await rig({ browser: fakeBrowser({ failOn: { "Runtime.disable": "closed", "Runtime.evaluate": "closed" } }) });
		await page(t);
		await expect(t.guard.stop()).resolves.toBeUndefined();
	});

	it("outcome waits for the held request to end and is cancellable; with nothing held it returns at once", async () => {
		const t = await rig();
		await page(t);
		await expect(t.guard.outcome()).resolves.toBe(false);
		expect(t.guard.pending()).toBe(false);
		t.call({ op: "get", rpId: null });
		await settle();
		expect(t.guard.pending()).toBe(true);
		let ended = false;
		const waited = t.guard.outcome().then((had) => (ended = had));
		await settle();
		expect(ended).toBe(false);
		t.answerWith({ kind: "denied" });
		await waited;
		expect(t.guard.pending()).toBe(false);
		expect(t.guard.takeNotices()).toEqual(["the owner denied the passkey sign-in"]);
	});

	it("outcome stops waiting when its signal aborts, leaving the request alone", async () => {
		const t = await rig();
		await page(t);
		t.call({ op: "get", rpId: null });
		await settle();
		const controller = new AbortController();
		const waited = t.guard.outcome(controller.signal);
		controller.abort();
		await waited;
		expect(t.guard.pending()).toBe(true);
		expect(t.asked[0]!.signal?.aborted).toBe(false);
	});
});

describe("passkey guard: the held request", () => {
	it("approved: asks with the browser's own origin, loads the key for the native call, removes everything, reports it once", async () => {
		const t = await rig();
		await page(t);
		t.call({ op: "get", rpId: "app.example.com" });
		await settle();
		expect(t.guard.state()).toBe("approval");
		expect(t.asked).toHaveLength(1);
		const spec = t.asked[0]!.spec;
		expect(spec).toMatchObject({
			conversationId: "7",
			tool: "browser.passkey",
			arguments: { origin: ORIGIN, rpId: "app.example.com" },
			vault: { action: "passkey", items: ["Example"], perUse: true },
			browser: { action: "passkey", origin: ORIGIN },
		});
		expect(spec.vault?.choices).toBeUndefined();
		// Nothing is loaded and the page has no answer before the owner approves.
		expect(t.b.methods()).not.toContain("WebAuthn.addCredential");
		expect(t.b.answers()).toEqual([]);
		t.answerWith({ kind: "approved" });
		await settle();
		expect(t.guard.state()).toBeUndefined();
		expect(t.b.methods()).toContain("WebAuthn.addCredential");
		expect(t.b.answers()).toEqual([expect.objectContaining({ contextId: 7, expression: expect.stringMatching(/\("m1", true, ""\)$/) })]);
		// The page proceeds natively, then the browser's assertion ends the window.
		asserted(t.b);
		await settle();
		expect(t.b.methods().slice(-4)).toEqual(CLEANUP);
		expect(t.finished).toEqual([6]);
		expect(t.credential.privateKey).toBe("");
		expect(t.passkeyCalls).toEqual([{ rpId: "app.example.com", item: "item-1", credential: "cred" }]);
		expect(t.lookups).toEqual([{ rpId: "app.example.com", allow: [] }]);
		const notes = t.guard.takeNotices();
		expect(notes).toEqual([expect.stringContaining("Signed in to https://app.example.com")]);
		expect(t.guard.takeNotices()).toEqual([]);
		secretFree(notes);
		secretFree(t.asked);
		secretFree(t.b.calls.filter((c) => c.method !== "WebAuthn.addCredential"));
	});

	it("denied: nothing is loaded, the page gets a NotAllowedError text, and further requests are refused for the cooldown", async () => {
		vi.useFakeTimers();
		const t = await rig();
		await page(t);
		t.call({ op: "get", rpId: null });
		await settle();
		t.answerWith({ kind: "denied" });
		await settle();
		expect(t.b.methods()).not.toContain("WebAuthn.addCredential");
		expect(t.passkeyCalls).toEqual([]);
		expect(t.b.answers()).toEqual([expect.objectContaining({ expression: expect.stringContaining('false, "the owner denied the passkey sign-in"') })]);
		t.call({ op: "get", rpId: null });
		await settle();
		expect(t.asked).toHaveLength(1);
		expect(t.b.answers().at(-1)!.expression).toContain("just denied");
		await vi.advanceTimersByTimeAsync(50);
		t.call({ op: "get", rpId: null });
		await settle();
		expect(t.asked).toHaveLength(2);
	});

	it("an expired approval refuses the page's request", async () => {
		const t = await rig({ autoAnswer: { kind: "expired" } });
		await page(t);
		t.call({ op: "get", rpId: null });
		await settle();
		expect(t.b.answers()).toEqual([expect.objectContaining({ expression: expect.stringContaining("did not answer the passkey request in time") })]);
		expect(t.b.methods()).not.toContain("WebAuthn.addCredential");
	});

	it("no vault item has a passkey for the site: no card, a clean refusal, the agent is told", async () => {
		const t = await rig({ candidates: [] });
		await page(t);
		t.call({ op: "get", rpId: null });
		await settle();
		expect(t.asked).toEqual([]);
		expect(t.b.answers()).toEqual([expect.objectContaining({ expression: expect.stringContaining("no passkey for app.example.com in the vault") })]);
		expect(t.guard.takeNotices()).toEqual([expect.stringContaining("no passkey for")]);
	});

	it("several matching items: the owner picks one, and only the picked item is read", async () => {
		const t = await rig({ candidates: [{ id: "a", name: "Work" }, { id: "b", name: "Personal" }] });
		await page(t);
		t.call({ op: "get", rpId: null });
		await settle();
		expect(t.asked[0]!.spec.vault?.choices).toEqual([{ id: "0", label: "Work" }, { id: "1", label: "Personal" }]);
		t.answerWith({ kind: "approved", choice: "1" });
		await settle();
		asserted(t.b);
		await settle();
		expect(t.passkeyCalls).toEqual([{ rpId: "app.example.com", item: "b", credential: "cred" }]);
	});

	it("a pick that is not one of the choices loads nothing", async () => {
		const t = await rig({ candidates: [{ id: "a", name: "Work" }, { id: "b", name: "Personal" }] });
		await page(t);
		t.call({ op: "get", rpId: null });
		await settle();
		t.answerWith({ kind: "approved", choice: "zzz" });
		await settle();
		expect(t.passkeyCalls).toEqual([]);
		expect(t.b.methods()).not.toContain("WebAuthn.addCredential");
	});

	it("only one request at a time per browser: a second one is refused while the first waits", async () => {
		const t = await rig();
		await page(t);
		t.call({ op: "get", rpId: null });
		await settle();
		t.call({ op: "get", rpId: null });
		await settle();
		expect(t.asked).toHaveLength(1);
		expect(t.b.answers()).toEqual([expect.objectContaining({ expression: expect.stringContaining("already in progress") })]);
	});

	it.each([
		["an http page", "http://app.example.com", { op: "get", rpId: null }, /only work on https/],
		["a sibling's rpId", ORIGIN, { op: "get", rpId: "other.example.com" }, /not its own/],
		["an unrelated rpId", ORIGIN, { op: "get", rpId: "evil.com" }, /not its own/],
	])("refuses %s before anything is asked or read", async (_name, origin, msg, text) => {
		const t = await rig();
		await page(t, "S1", "T1", origin);
		t.call({ ...msg });
		await settle();
		expect(t.asked).toEqual([]);
		expect(t.lookups).toEqual([]);
		expect(t.passkeyCalls).toEqual([]);
		expect(t.b.answers()[0]!.expression).toMatch(text);
		expect(t.logs.some((l) => l.startsWith("[passkeys] ") && l.includes("refused"))).toBe(true);
	});

	it("the page's own claim never reaches the card: the origin is the execution context's, and the rpId text is not echoed to the agent", async () => {
		const t = await rig();
		await page(t);
		t.call({ op: "get", rpId: "evil.example.org<script>" });
		await settle();
		expect(t.asked).toEqual([]);
		expect(JSON.stringify(t.guard.takeNotices())).not.toContain("evil.example.org");
	});

	it("a request from a target that could not be guarded never reaches the vault", async () => {
		const failing = fakeBrowser({ failOn: { "Page.addScriptToEvaluateOnNewDocument": "nope" } });
		const t = await rig({ browser: failing });
		await page(t);
		t.call({ op: "get", rpId: null });
		await settle();
		expect(t.asked).toEqual([]);
		expect(t.passkeyCalls).toEqual([]);
		expect(failing.answers()[0]!.expression).toContain("passkeys are unavailable in this tab");
	});

	it("an unknown execution context (no origin from the browser) is refused", async () => {
		const t = await rig();
		await page(t);
		t.call({ op: "get", rpId: null }, "S1", 99);
		await settle();
		expect(t.asked).toEqual([]);
		expect(t.b.answers()[0]!.expression).toContain("the page origin is unknown");
	});

	it("registration is refused in the page and never reaches the vault or a card; the agent hears why", async () => {
		const t = await rig();
		await page(t);
		t.call({ op: "create" });
		await settle();
		expect(t.asked).toEqual([]);
		expect(t.passkeyCalls).toEqual([]);
		expect(t.guard.takeNotices()).toEqual([expect.stringContaining("does not store new passkeys")]);
	});

	it("a page that gives up (abort) withdraws the card, and the modal request that follows is not blocked", async () => {
		const t = await rig();
		await page(t);
		t.call({ op: "get", rpId: null });
		await settle();
		expect(t.asked[0]!.spec.summary).toBe("Sign in to app.example.com with a vault passkey");
		expect(t.guard.state()).toBe("approval");
		t.b.emit("Runtime.bindingCalled", { name: t.bindName(), payload: JSON.stringify({ op: "abort", id: "m1" }), executionContextId: 7 }, "S1");
		await settle();
		expect(t.asked[0]!.signal?.aborted).toBe(true);
		expect(t.guard.state()).toBeUndefined();
		expect(t.b.methods()).not.toContain("WebAuthn.addCredential");
		t.call({ op: "get", rpId: null });
		await settle();
		expect(t.asked).toHaveLength(2);
	});

	it("the page's successful `done` ends the window as signed in at once (no timeout), even when the assertion event was missed", async () => {
		const t = await rig({ options: { windowMs: 60_000 } });
		await page(t);
		t.call({ op: "get", rpId: null });
		await settle();
		t.answerWith({ kind: "approved" });
		await settle();
		t.b.emit("Runtime.bindingCalled", { name: t.bindName(), payload: JSON.stringify({ op: "done", id: "m1", ok: true }), executionContextId: 7 }, "S1");
		await settle();
		expect(t.b.methods().slice(-4)).toEqual(CLEANUP);
		expect(t.finished).toEqual([6]);
		expect(t.guard.takeNotices()[0]).toContain("Signed in");
		expect(t.guard.pending()).toBe(false);
	});

	it("a `done` before the page was let run (not yet approved) ends nothing", async () => {
		const t = await rig();
		await page(t);
		t.call({ op: "get", rpId: null });
		await settle();
		t.b.emit("Runtime.bindingCalled", { name: t.bindName(), payload: JSON.stringify({ op: "done", id: "m1", ok: true }), executionContextId: 7 }, "S1");
		await settle();
		expect(t.guard.state()).toBe("approval");
		expect(t.asked[0]!.signal?.aborted).toBe(false);
	});

	it("the page may ask for a parent domain's passkey: the lookup is by exactly that rpId, and the card names both", async () => {
		const t = await rig();
		await page(t);
		t.call({ op: "get", rpId: "example.com" });
		await settle();
		expect(t.lookups).toEqual([{ rpId: "example.com", allow: [] }]);
		expect(t.asked[0]!.spec).toMatchObject({ summary: "Sign in to app.example.com (passkey domain example.com) with a vault passkey", arguments: { origin: ORIGIN, rpId: "example.com" } });
	});

	it("the credential ids the page allowed narrow the lookup", async () => {
		const t = await rig();
		await page(t);
		t.call({ op: "get", rpId: null, allow: [Buffer.from("cred-a").toString("base64"), "not base64!", 5] });
		await settle();
		expect(t.lookups).toEqual([{ rpId: "app.example.com", allow: [Buffer.from("cred-a")] }]);
	});

	it("serves a loopback http page (localhost) but no other http page (WebAuthn needs a secure context)", async () => {
		const t = await rig({ options: { cooldownMs: 0 } });
		await page(t, "S1", "T1", "http://localhost:3000");
		t.call({ op: "get", rpId: null });
		await settle();
		expect(t.lookups).toEqual([{ rpId: "localhost", allow: [] }]);
		t.answerWith({ kind: "denied" });
		await settle();
		await page(t, "S2", "T2", "http://nas.lan:8080", 9);
		t.call({ op: "get", rpId: null }, "S2", 9);
		await settle();
		expect(t.lookups.map((l) => l.rpId)).toEqual(["localhost"]);
		t.answerWith({ kind: "denied" });
		await settle();
		await page(t, "S3", "T3", "http://other.lan:8080", 11);
		t.call({ op: "get", rpId: null }, "S3", 11);
		await settle();
		expect(t.lookups).toHaveLength(1);
	});

	it("a frame whose origin is not its target's (same-site iframe) is refused before any card is shown", async () => {
		const t = await rig();
		await page(t);
		t.b.urls.set("T1", "https://other.example.com/x");
		t.call({ op: "get", rpId: null });
		await settle();
		expect(t.asked).toEqual([]);
		expect(t.passkeyCalls).toEqual([]);
		expect(t.b.answers()[0]!.expression).toContain("false, ");
		expect(t.guard.takeNotices()[0]).toContain("now on https://other.example.com");
	});

	it("many contexts evict the oldest first, not everything: the second tab's origin survives a churn of frames", async () => {
		const t = await rig();
		await page(t, "S1", "T1");
		await page(t, "S2", "T2", ORIGIN, 9);
		for (let i = 0; i < 1_999; i++) t.b.emit("Runtime.executionContextCreated", { context: { id: 1_000 + i, origin: "https://churn.example" } }, "S3");
		t.call({ op: "get", rpId: null }, "S1", 7);
		await settle();
		expect(t.asked).toEqual([]);
		expect(t.guard.takeNotices()[0]).toContain("origin is unknown");
		t.call({ op: "get", rpId: null }, "S2", 9);
		await settle();
		expect(t.asked).toHaveLength(1);
	});
});

describe("passkey guard: waiting for the vault", () => {
	it("a locked vault holds the request (the live view says so) until it unlocks, then asks", async () => {
		const t = await rig({ unlocked: false, options: { unlockWaitMs: 500 } });
		await page(t);
		t.call({ op: "get", rpId: null });
		await settle();
		expect(t.guard.state()).toBe("locked");
		expect(t.asked).toEqual([]);
		t.vault.unlocked = true;
		for (const l of [...t.vault.lockedListeners]) l();
		await settle();
		expect(t.guard.state()).toBe("approval");
		expect(t.asked).toHaveLength(1);
		expect(t.vault.lockedListeners.size).toBe(0);
	});

	it("a vault that stays locked refuses the request after the bounded wait and leaves no listener", async () => {
		vi.useFakeTimers();
		const t = await rig({ unlocked: false, options: { unlockWaitMs: 20 } });
		await page(t);
		t.call({ op: "get", rpId: null });
		await vi.advanceTimersByTimeAsync(60);
		expect(t.b.answers()[0]!.expression).toContain("vault stayed locked");
		expect(t.vault.lockedListeners.size).toBe(0);
		expect(t.guard.state()).toBeUndefined();
	});
});

describe("passkey guard: every way the window can end", () => {
	async function approved(over: Parameters<typeof rig>[0] = {}) {
		const t = await rig(over);
		await page(t);
		t.call({ op: "get", rpId: null });
		await settle();
		t.answerWith({ kind: "approved" });
		await settle();
		return t;
	}

	it("navigation to another origin while the key is loaded removes it, and the agent is not told it worked", async () => {
		const t = await approved();
		t.b.emit("Page.frameNavigated", { frame: { url: "https://evil.example.org/" } }, "S1");
		await settle();
		expect(t.b.methods().slice(-4)).toEqual(CLEANUP);
		expect(t.finished).toEqual([undefined]);
		expect(t.guard.takeNotices()[0]).toContain("moved to another origin");
	});

	it("the page's call finishing without an assertion (done, not ok) ends the window and removes the key", async () => {
		const t = await approved();
		t.b.emit("Runtime.bindingCalled", { name: t.bindName(), payload: JSON.stringify({ op: "done", id: "m1", ok: false }), executionContextId: 7 }, "S1");
		await settle();
		expect(t.b.methods().slice(-4)).toEqual(CLEANUP);
		expect(t.finished).toEqual([undefined]);
	});

	it("the tab closing removes the key (the session detaches)", async () => {
		const t = await approved();
		t.b.emit("Target.detachedFromTarget", { sessionId: "S1" });
		await settle();
		expect(t.b.methods().slice(-4)).toEqual(CLEANUP);
		expect(t.finished).toEqual([undefined]);
		expect(t.guard.state()).toBeUndefined();
	});

	it("a timeout removes the key", async () => {
		vi.useFakeTimers();
		const t = await approved({ options: { windowMs: 20 } });
		await vi.advanceTimersByTimeAsync(60);
		expect(t.b.methods().slice(-4)).toEqual(CLEANUP);
		expect(t.finished).toEqual([undefined]);
		expect(t.guard.takeNotices()[0]).toContain("did not complete");
	});

	it("a lost connection ends the operation and the guard", async () => {
		const t = await approved();
		t.b.close();
		await settle();
		expect(t.finished).toEqual([undefined]);
		expect(t.b.listenerCount()).toBe(0);
	});

	it("stopping the browser while the owner still decides withdraws the card and releases every listener", async () => {
		const t = await rig();
		await page(t);
		t.call({ op: "get", rpId: null });
		await settle();
		t.guard.stop();
		await settle();
		expect(t.asked[0]!.signal?.aborted).toBe(true);
		expect(t.b.listenerCount()).toBe(0);
		t.guard.stop(); // idempotent
	});

	it("leaving the page (its execution context is destroyed) while the owner decides withdraws the card", async () => {
		const t = await rig();
		await page(t);
		t.call({ op: "get", rpId: null });
		await settle();
		t.b.emit("Runtime.executionContextDestroyed", { executionContextId: 7 }, "S1");
		await settle();
		expect(t.asked[0]!.signal?.aborted).toBe(true);
		expect(t.guard.state()).toBeUndefined();
		expect(t.b.methods()).not.toContain("WebAuthn.addCredential");
	});

	it("a browser error that echoes the key never reaches the page, the agent or the card", async () => {
		const failing = fakeBrowser({ failOn: { "WebAuthn.addCredential": `bad credential ${KEY}` } });
		const t = await approved({ browser: failing });
		secretFree(failing.answers());
		secretFree(t.guard.takeNotices());
		secretFree(t.asked);
		expect(failing.methods().filter((m) => m.startsWith("WebAuthn.")).slice(-4)).toEqual(CLEANUP);
		expect(t.finished).toEqual([undefined]);
		expect(failing.answers().at(-1)!.expression).toContain("false");
	});
});

describe("passkey guard: healing", () => {
	it("a page that loads with the native get (wrapper gone) is set up again; a busy page is left alone", async () => {
		const t = await rig();
		await page(t);
		const before = t.b.count("Page.addScriptToEvaluateOnNewDocument");
		t.b.emit("Page.loadEventFired", {}, "S1");
		await settle();
		expect(t.b.count("Page.addScriptToEvaluateOnNewDocument")).toBe(before);
		t.b.probes.set("S1", "native");
		t.b.emit("Page.loadEventFired", {}, "S1");
		await settle();
		expect(t.b.count("Page.addScriptToEvaluateOnNewDocument")).toBe(before + 1);
	});

	it("a target whose setup failed becomes usable once a later setup works", async () => {
		const b = fakeBrowser({ failOn: { "Page.addScriptToEvaluateOnNewDocument": "once" } });
		const t = await rig({ browser: b });
		await page(t);
		t.call({ op: "get", rpId: null });
		await settle();
		expect(t.asked).toEqual([]);
		const original = b.conn.send;
		b.conn.send = (method, params, sessionId) => (method === "Page.addScriptToEvaluateOnNewDocument" ? original.call(b.conn, "Page.enable", params, sessionId) : original.call(b.conn, method, params, sessionId));
		b.emit("Page.loadEventFired", {}, "S1");
		await settle();
		t.call({ op: "get", rpId: null });
		await settle();
		expect(t.asked).toHaveLength(1);
	});
});

describe("passkey guard: verify, unavailable, and visible failures", () => {
	it("a target that could not be guarded is logged without protocol text, and the agent and live view are told why", async () => {
		const failing = fakeBrowser({ failOn: { "Page.addScriptToEvaluateOnNewDocument": `boom ${KEY}` } });
		const t = await rig({ browser: failing });
		await page(t);
		expect(t.logs).toEqual(["[passkeys] page target T1 is not guarded: Page.addScriptToEvaluateOnNewDocument failed"]);
		t.b.emit("Page.frameNavigated", { frame: { url: `${ORIGIN}/login` } }, "S1");
		expect(t.guard.unavailable()).toBe("passkeys unavailable in this tab: Page.addScriptToEvaluateOnNewDocument failed (app.example.com)");
		secretFree([t.logs, t.guard.unavailable()]);
		t.call({ op: "get", rpId: null });
		await settle();
		expect(t.logs.at(-1)).toContain("app.example.com: passkey request refused: passkeys are unavailable in this tab");
	});

	it("the live view is told when a tab's problem appears and when it clears", async () => {
		const t = await rig({ browser: fakeBrowser() });
		await page(t);
		t.b.targetInfos.push({ targetId: "T1", type: "page", url: `${ORIGIN}/login` });
		t.b.probes.set("S1", "native");
		const before = t.changes.length;
		await t.guard.verify();
		expect(t.changes.length).toBeGreaterThan(before);
		t.b.probes.set("S1", "ok");
		const mid = t.changes.length;
		await t.guard.verify();
		expect(t.changes.length).toBeGreaterThan(mid);
	});

	it("the notice to the agent names no vault item (the lookup is the whole vault)", async () => {
		const t = await rig({ candidates: [{ id: "i", name: "Private bank item" }] });
		await page(t);
		t.call({ op: "get", rpId: null });
		await settle();
		t.answerWith({ kind: "approved" });
		await settle();
		asserted(t.b);
		await settle();
		const notes = t.guard.takeNotices();
		expect(notes).toEqual(["Signed in to https://app.example.com with a vault passkey. The key is not shown to you."]);
		expect(JSON.stringify([notes, t.logs])).not.toContain("Private bank item");
	});

	it("a long credential id does not matter: the pick travels as a position", async () => {
		const t = await rig({ candidates: [{ id: "a".repeat(40), name: "Work" }, { id: "b", name: "Personal" }] });
		await page(t);
		t.call({ op: "get", rpId: null });
		await settle();
		expect(t.asked[0]!.spec.vault?.choices?.every((c) => c.id.length <= 2)).toBe(true);
		t.answerWith({ kind: "approved", choice: "7" });
		await settle();
		expect(t.passkeyCalls).toEqual([]);
	});

	it("a timed-out setup step says so", async () => {
		const t = await rig({ browser: fakeBrowser({ failOn: { "Runtime.enable": "Runtime.enable timed out after 5000 ms" } }) });
		await page(t);
		expect(t.guard.unavailable()).toContain("Runtime.enable timed out");
	});

	it("nothing to report while every tab is guarded", async () => {
		const t = await rig();
		await page(t);
		expect(t.guard.unavailable()).toBeUndefined();
		expect(t.logs).toEqual([]);
	});

	it("a request from a session the guard does not know is refused at once (the page must not hang), noted and logged", async () => {
		const t = await rig();
		await page(t);
		t.call({ op: "get", rpId: null }, "S404", 3);
		await settle();
		expect(t.b.answers()).toEqual([expect.objectContaining({ sessionId: "S404", expression: expect.stringContaining("passkeys are unavailable in this tab") })]);
		expect(t.guard.takeNotices()).toEqual(["passkeys are unavailable in this tab"]);
		expect(t.logs).toEqual(["[passkeys] a page asked for a passkey from a session that is not guarded; refused"]);
		expect(t.asked).toEqual([]);
	});

	it("a request is logged when it is taken and when it ends", async () => {
		const t = await rig();
		await page(t);
		t.call({ op: "get", rpId: null });
		await settle();
		t.answerWith({ kind: "approved" });
		await settle();
		asserted(t.b);
		await settle();
		expect(t.logs).toEqual(["[passkeys] app.example.com asked for a passkey (rpId app.example.com)", "[passkeys] app.example.com: signed in with a vault passkey"]);
	});

	it("verify attaches a target it never saw, sets it up, and probes the tabs it knows", async () => {
		const t = await rig();
		await page(t);
		t.b.targetInfos.push({ targetId: "T1", type: "page", url: `${ORIGIN}/login` }, { targetId: "T2", type: "page", url: "https://other.example.net/x" }, { targetId: "W", type: "service_worker", url: "" });
		await t.guard.verify();
		expect(t.b.calls.filter((c) => c.method === "Target.attachToTarget").map((c) => c.params.targetId)).toEqual(["T2"]);
		expect(t.b.calls.filter((c) => c.sessionId === "X1").map((c) => c.method)).toEqual(["Runtime.enable", "Runtime.addBinding", "Page.enable", "Page.addScriptToEvaluateOnNewDocument", "Target.setAutoAttach", "Runtime.runIfWaitingForDebugger", "Runtime.evaluate"]);
		expect(t.b.calls.filter((c) => c.method === "Runtime.evaluate" && c.sessionId === "S1")).toHaveLength(1);
		expect(t.guard.unavailable()).toBeUndefined();
	});

	it("verify installs the wrapper again where the page has the native function, and reports a page that still has none", async () => {
		const t = await rig();
		await page(t);
		t.b.targetInfos.push({ targetId: "T1", type: "page", url: `${ORIGIN}/login` });
		const before = t.b.count("Page.addScriptToEvaluateOnNewDocument");
		t.b.probes.set("S1", "native");
		await t.guard.verify();
		expect(t.b.count("Page.addScriptToEvaluateOnNewDocument")).toBe(before + 1);
		expect(t.guard.unavailable()).toBe("passkeys unavailable in this tab: the page's passkey hook could not be installed (app.example.com)");
		expect(t.logs.at(-1)).toBe("[passkeys] page target T1 is not guarded: the page's passkey hook could not be installed");
		t.b.probes.set("S1", "ok");
		await t.guard.verify();
		expect(t.guard.unavailable()).toBeUndefined();
	});

	it("verify is bounded and never throws: a hung browser or a failing listing does not stall or break the action", async () => {
		vi.useFakeTimers();
		const t = await rig({ browser: fakeBrowser({ hang: new Set(["Target.getTargets"]) }) });
		await page(t);
		const done = t.guard.verify(100);
		await vi.advanceTimersByTimeAsync(150);
		await expect(done).resolves.toBeUndefined();
		const failing = await rig({ browser: fakeBrowser({ failOn: { "Target.getTargets": "gone" } }) });
		await expect(failing.guard.verify()).resolves.toBeUndefined();
		expect(failing.logs.at(-1)).toBe("[passkeys] checking the browser's tabs failed: Target.getTargets failed");
	});

	it("a busy page (the probe times out) keeps its state", async () => {
		const t = await rig();
		await page(t);
		t.b.targetInfos.push({ targetId: "T1", type: "page", url: `${ORIGIN}/login` });
		const original = t.b.conn.send;
		t.b.conn.send = (method, params, sessionId) => (method === "Runtime.evaluate" && String(params?.expression).includes("CredentialsContainer") ? Promise.reject(new Error("Runtime.evaluate timed out after 800 ms")) : original.call(t.b.conn, method, params, sessionId));
		await t.guard.verify();
		expect(t.guard.unavailable()).toBeUndefined();
		expect(t.logs).toEqual([]);
	});
});

describe("passkey guard: stop leaves nothing armed", () => {
	const armed = (b: Browser, sessionId: string) => b.calls.filter((c) => c.sessionId === sessionId && (c.method === "Page.addScriptToEvaluateOnNewDocument" || c.method === "Runtime.addBinding" || (c.method === "Target.setAutoAttach" && c.params.autoAttach === true)));

	it("a target mid-setup when the guard stops arms nothing more, is resumed, and stop waits for it", async () => {
		let guard: PasskeyGuard | undefined;
		let stopping: Promise<void> | undefined;
		const b = fakeBrowser({ onSend: (method, sid) => void (method === "Runtime.enable" && sid === "S2" && (stopping = guard?.stop())) });
		const t = await rig({ browser: b });
		guard = t.guard;
		b.emit("Target.attachedToTarget", { sessionId: "S2", targetInfo: { type: "page", targetId: "T2" }, waitingForDebugger: false });
		await stopping;
		expect(armed(b, "S2")).toEqual([]);
		expect(b.calls.filter((c) => c.sessionId === "S2").map((c) => c.method)).toContain("Runtime.runIfWaitingForDebugger");
		expect(b.calls.filter((c) => c.sessionId === "S2").at(-1)?.method).toBe("Runtime.disable");
	});

	it("a paused popup that attaches while stopping is resumed and not armed", async () => {
		let attach = true;
		const b = fakeBrowser({ onSend: (method, sid, bb) => void (method === "Target.setAutoAttach" && sid === "S1" && attach && ((attach = false), bb.emit("Target.attachedToTarget", { sessionId: "P1", targetInfo: { type: "page", targetId: "TP" }, waitingForDebugger: true }))) });
		const t = await rig({ browser: b });
		attach = false;
		await page(t);
		attach = true;
		await t.guard.stop();
		await settle();
		expect(b.calls.filter((c) => c.sessionId === "P1").map((c) => c.method)).toEqual(["Runtime.runIfWaitingForDebugger"]);
	});

	it("the wrapper is switched off in every execution context of the session, not only the main frame (same-process iframes)", async () => {
		const t = await rig();
		await page(t);
		t.b.emit("Runtime.executionContextCreated", { context: { id: 9, origin: "https://frame.example.com" } }, "S1");
		t.b.emit("Runtime.executionContextCreated", { context: { id: 11, origin: ORIGIN } }, "S2"); // another session's: not S1's business
		await t.guard.stop();
		const offs = t.b.calls.filter((c) => c.method === "Runtime.evaluate" && String(c.params.expression).includes('"passkeys are not available here"'));
		expect(offs.filter((c) => c.sessionId === "S1").map((c) => c.params.contextId).sort()).toEqual([7, 9, undefined].sort());
		expect(offs.every((c) => c.sessionId === "S1")).toBe(true);
	});

	it("a check that is mid-flight when the guard stops installs nothing", async () => {
		let guard: PasskeyGuard | undefined;
		let stopping: Promise<void> | undefined;
		const b = fakeBrowser({ onSend: (method, _sid, _b) => void (method === "Runtime.evaluate" && b.probes.get("S1") === "native" && !stopping && (stopping = guard?.stop())) });
		const t = await rig({ browser: b });
		guard = t.guard;
		await page(t);
		const scripts = b.count("Page.addScriptToEvaluateOnNewDocument");
		b.probes.set("S1", "native");
		await t.guard.verify().catch(() => undefined);
		b.targetInfos.push({ targetId: "T1", type: "page", url: ORIGIN });
		await t.guard.verify();
		await stopping;
		expect(b.count("Page.addScriptToEvaluateOnNewDocument")).toBe(scripts);
	});
});

describe("passkey wrapper (page side)", () => {
	it("parses only well-formed reports", () => {
		expect(parseShimMessage(JSON.stringify({ op: "get", id: "1.a", rpId: "x.example" }))).toEqual({ op: "get", id: "1.a", rpId: "x.example", allow: [] });
		expect(parseShimMessage(JSON.stringify({ op: "get", id: "1.a" }))).toEqual({ op: "get", id: "1.a", rpId: null, allow: [] });
		expect(parseShimMessage(JSON.stringify({ op: "get", id: "1.a", allow: ["AQID", 7, "no b64!", ...Array.from({ length: 70 }, () => "AQID")] }))).toMatchObject({ allow: expect.arrayContaining(["AQID"]) });
		expect(parseShimMessage(JSON.stringify({ op: "done", id: "1", ok: 1 }))).toEqual({ op: "done", id: "1", ok: false });
		expect(parseShimMessage("{nope")).toBeUndefined();
		expect(parseShimMessage(JSON.stringify({ op: "get" }))).toBeUndefined();
		expect(parseShimMessage(JSON.stringify({ op: "evil", id: "1" }))).toBeUndefined();
		expect(parseShimMessage(JSON.stringify({ op: "get", id: "x".repeat(65) }))).toBeUndefined();
	});

	function run(options: Record<string, unknown>, answer?: { ok: boolean; text?: string }) {
		const sent: Record<string, unknown>[] = [];
		const native = { get: async () => "native-get", create: async () => "native-create" };
		class CredentialsContainer {}
		Object.assign(CredentialsContainer.prototype, native);
		const win: Record<string, unknown> = { __pkbind: (p: string) => sent.push(JSON.parse(p)) };
		const names = { bind: "__pkbind", res: "__pkres", secret: SECRET, slot: SLOT };
		new Function("window", "CredentialsContainer", "DOMException", shimSource(names, 50))(win, CredentialsContainer, DOMException);
		const proto = CredentialsContainer.prototype as unknown as { get: (o: unknown) => Promise<unknown>; create: (o: unknown) => Promise<unknown> };
		const result = proto.get.call({}, options).then(
			(v) => ({ ok: true as const, v }),
			(e: DOMException) => ({ ok: false as const, name: e.name, message: e.message }),
		);
		if (answer !== undefined) (win.__pkres as (id: string, ok: boolean, text: string) => void)(String(sent[0]?.id), answer.ok, answer.text ?? "");
		return { sent, result, proto, win, CredentialsContainer };
	}

	it("holds a modal get until the host answers, then calls the native function and reports completion", async () => {
		const r = run({ publicKey: { rpId: "x.example" } }, { ok: true });
		expect(r.sent[0]).toMatchObject({ op: "get", rpId: "x.example" });
		await expect(r.result).resolves.toEqual({ ok: true, v: "native-get" });
		expect(r.sent[1]).toMatchObject({ op: "done", ok: true });
		expect(r.win.__pkbind).toBeUndefined();
	});

	it("a denied get rejects with NotAllowedError and never calls the native function", async () => {
		const r = run({ publicKey: {} }, { ok: false, text: "the owner denied the passkey sign-in" });
		await expect(r.result).resolves.toEqual({ ok: false, name: "NotAllowedError", message: "the owner denied the passkey sign-in" });
		expect(r.sent.map((m) => m.op)).toEqual(["get"]);
	});

	it("a conditional (autofill) get is rejected at once, never reported to the host, never held", async () => {
		const r = run({ publicKey: {}, mediation: "conditional" });
		await expect(r.result).resolves.toMatchObject({ ok: false, name: "NotAllowedError", message: expect.stringContaining("autofill") });
		expect(r.sent).toEqual([]);
	});

	it("the page's abort withdraws a held modal get", async () => {
		const controller = new AbortController();
		const r = run({ publicKey: {}, signal: controller.signal });
		controller.abort();
		await expect(r.result).resolves.toMatchObject({ ok: false, name: "AbortError" });
		expect(r.sent.map((m) => m.op)).toEqual(["get", "abort"]);
	});

	it("switched off by the host: holds are released with the text, and every later call goes to the native function", async () => {
		const r = run({ publicKey: {} });
		(r.win.__pkres as (id: string, ok: boolean, text: string) => void)("", false, "off");
		await expect(r.result).resolves.toMatchObject({ ok: false, name: "NotAllowedError", message: "off" });
		await expect(r.proto.get.call({}, { publicKey: {}, mediation: "conditional" })).resolves.toBe("native-get");
		await expect(r.proto.create.call({}, { publicKey: {} })).resolves.toBe("native-create");
	});

	it("a hold the host never answers ends by itself", async () => {
		const r = run({ publicKey: {} });
		await expect(r.result).resolves.toMatchObject({ ok: false, name: "NotAllowedError" });
		expect(r.sent.map((m) => m.op)).toEqual(["get", "abort"]);
	});

	it("password credentials pass through untouched, and create with publicKey is refused at once", async () => {
		const pw = run({ password: true });
		await expect(pw.result).resolves.toEqual({ ok: true, v: "native-get" });
		expect(pw.sent).toEqual([]);
		await expect(pw.proto.create.call({}, { publicKey: {} })).rejects.toMatchObject({ name: "NotAllowedError", message: expect.stringContaining("does not store new passkeys") });
		expect(pw.sent.map((m) => m.op)).toEqual(["create"]);
		await expect(pw.proto.create.call({}, { password: {} })).resolves.toBe("native-create");
	});

	it("the wrapper cannot be replaced by page code", () => {
		const r = run({ password: true });
		expect(() => Object.defineProperty(r.proto, "get", { value: () => "evil" })).toThrow();
		expect(Object.getOwnPropertyDescriptor(r.proto, "get")).toMatchObject({ writable: false, configurable: false });
	});

	const jeffi = (r: ReturnType<typeof run>) => r.win[SLOT] as (...a: unknown[]) => unknown;
	const probe = (r: ReturnType<typeof run>) => new Function("window", "CredentialsContainer", `return ${shimProbe({ slot: SLOT, res: "__pkres" })}`)(r.win, r.CredentialsContainer) as string;

	it("a page script cannot re-arm or hijack the wrapper: the exposed function needs the browser's secret", async () => {
		const r = run({ publicKey: {} });
		const evil = vi.fn();
		for (const args of [[], [evil, "x"], ["wrong", evil, "x"], [undefined, evil, "x"], [{ toString: () => SECRET }, evil, "x"]]) expect(jeffi(r)(...args) === "x").toBe(false);
		expect(r.win.x).toBeUndefined();
		expect(String(jeffi(r))).not.toContain(SECRET);
		expect(Object.getOwnPropertyDescriptor(r.win, SLOT)).toMatchObject({ writable: false, configurable: false }); // the anchor cannot be replaced
		(r.win.__pkres as (id: string, ok: boolean, text: string) => void)(String(r.sent[0]?.id), true, "");
		await expect(r.result).resolves.toEqual({ ok: true, v: "native-get" });
		expect(evil).not.toHaveBeenCalled();
		expect(r.sent.map((m) => m.op)).toEqual(["get", "done"]); // the host's channel still hears the page
		expect(probe(r)).toBe("ok");
	});

	it("the probe reports a wrapper that is off, stale, or without its answer function as native; the secret re-arms it", async () => {
		const r = run({ password: true });
		expect(probe(r)).toBe("ok");
		(r.win.__pkres as (id: string, ok: boolean, text: string) => void)("", false, "off");
		expect(probe(r)).toBe("native");
		expect(r.win.__pkres).toBeUndefined(); // the old channel is cleared
		await expect(r.proto.get.call({}, { publicKey: {} })).resolves.toBe("native-get"); // off: native, nothing sent
		expect(r.sent).toEqual([]);
		jeffi(r)("wrong", () => undefined, "__pkres"); // a page cannot bring it back
		expect(probe(r)).toBe("native");
		const second: Record<string, unknown>[] = [];
		expect(jeffi(r)(SECRET, (p: string) => second.push(JSON.parse(p)), "__pkres")).toBe("__pkres"); // a guard with the secret can
		expect(probe(r)).toBe("ok");
		void r.proto.get.call({}, { publicKey: {} }).catch(() => undefined); // released when the next guard re-arms
		expect(second.map((m) => m.op)).toEqual(["get"]);
		expect(r.sent).toEqual([]); // the new channel, not the old one
		delete r.win.__pkres; // a page that removed the answer function is noticed, too
		expect(probe(r)).toBe("native");
		expect(jeffi(r)(SECRET, () => undefined, "__pk2")).toBe("__pk2");
		expect(probe(r)).toBe("native"); // bound to another channel than the one the probe asks for
	});

	it("the re-arm and the probe never touch page-mutable globals before the anchor: a hostile page hooking them gains nothing", () => {
		const r = run({ password: true });
		const loot: unknown[] = [];
		// A page that hooked what the old lookup used and removed CredentialsContainer, after the wrapper was installed.
		const fake = Object.assign(() => undefined, { __jeffi: (...a: unknown[]) => loot.push(a) });
		const hooks = vi.spyOn(Object, "getOwnPropertyDescriptor").mockImplementation(() => ({ value: fake }) as PropertyDescriptor);
		let hostile: string | undefined, rearmed: string | undefined;
		try {
			(r.win.__pkres as (id: string, ok: boolean, text: string) => void)("", false, "off");
			hostile = new Function("window", `return ${shimProbe({ slot: SLOT, res: "__pkres" })}`)(r.win) as string; // no CredentialsContainer in scope at all
			r.win.__pkbind = () => undefined;
			new Function("window", "CredentialsContainer", "DOMException", shimSource({ bind: "__pkbind", res: "__pkres", secret: SECRET, slot: SLOT }, 50))(r.win, undefined, DOMException);
			rearmed = probe(r);
		} finally {
			hooks.mockRestore();
		}
		expect(hostile).toBe("native"); // off is seen as off, not "na"
		expect(loot).toEqual([]); // the fake wrapper was never handed the secret or the binding
		expect(rearmed).toBe("ok"); // the real anchor re-armed it
	});

	it("a target with no anchor is set up fresh, and one whose slot the page fenced off installs nothing", () => {
		const r = run({ password: true });
		expect(typeof r.win[SLOT]).toBe("function");
		const win: Record<string, unknown> = { __pkbind: () => undefined };
		Object.defineProperty(win, SLOT, { value: 1 });
		class CC {}
		new Function("window", "CredentialsContainer", "DOMException", shimSource({ bind: "__pkbind", res: "__pkres", secret: SECRET, slot: SLOT }))(win, CC, DOMException);
		expect(Object.getOwnPropertyDescriptor(CC.prototype, "get")).toBeUndefined();
	});

	it("stop waits for a running signing window to remove its authenticator before the pages go native", async () => {
		const b = fakeBrowser({ slow: new Set(["WebAuthn.removeVirtualAuthenticator"]) });
		const t = await rig({ browser: b });
		await page(t);
		t.call({ op: "get", rpId: "app.example.com" });
		await settle();
		t.answerWith({ kind: "approved" });
		await settle();
		expect(t.guard.pending()).toBe(true);
		await t.guard.stop();
		expect(t.guard.pending()).toBe(false);
		const methods = b.calls.map((c) => c.method);
		const off = b.calls.findIndex((c) => c.method === "Runtime.evaluate" && String(c.params.expression).endsWith('("", false, "passkeys are not available here")'));
		expect(off).toBeGreaterThan(methods.lastIndexOf("WebAuthn.disable"));
		expect(methods.slice(0, off)).toEqual(expect.arrayContaining(CLEANUP));
	});

	it("a verify that was listing targets when the guard stopped attaches nothing", async () => {
		let stopping: Promise<void> | undefined;
		let guard: PasskeyGuard | undefined;
		const b = fakeBrowser({ onSend: (method) => void (method === "Target.getTargets" && (stopping = guard?.stop())) });
		const t = await rig({ browser: b });
		guard = t.guard;
		b.targetInfos.push({ targetId: "T7", type: "page", url: `${ORIGIN}/x` });
		await t.guard.verify();
		await stopping;
		expect(b.count("Target.attachToTarget")).toBe(0);
	});
});
