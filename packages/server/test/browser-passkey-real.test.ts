/**
 * The passkey page guard in a REAL Chromium (a Playwright-installed build, headless) against a real relying party on
 * http://localhost:<port> (a secure context, so `navigator.credentials` exists and the rpId is `localhost`), with the real
 * VaultService over the fake bw holding a real P-256 passkey (in a folder the agent does NOT share: the lookup is
 * whole-vault). The relying party verifies the assertion's signature with the passkey's public key, like a real site.
 *
 * Proves: a modal `get` raises the card and stays held; approve -> the page's own call resolves with a valid assertion
 * and the credential and the virtual authenticator are gone; deny -> NotAllowedError, nothing loaded; a conditional get ->
 * NotAllowedError, no card. Skipped (loudly) when no Chromium is installed (`npx playwright install chromium`).
 *
 * Why not the Docker browser image: a test page there is plain http on the Docker host's address, never a secure origin
 * a relying party could serve (no https cert, and the container's loopback is its own). The guard talks CDP only, so the same
 * code runs against any Chromium; the Docker image is covered by browser-docker.test.ts for everything else.
 */
import type { ChildProcess } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync, type KeyObject, randomBytes, verify } from "node:crypto";
import { createServer, type Server } from "node:http";
import WebSocket from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LiveAnswer, LivePromptSpec } from "../src/approvals/live.ts";
import { CdpConnection } from "../src/browser/cdp.ts";
import { PasskeyGuard } from "../src/browser/passkey-guard.ts";
import { VaultService } from "../src/vault/service.ts";
import { OTHER_FOLDER_ID, fakeVaultConfig, MASTER, seedState, writeFakeVault } from "./vault-helpers.ts";
import { removeDir, tempDir, waitFor } from "./helpers.ts";
import { launch, problem, wsTransport } from "./real-chromium.ts";

const SECRET = "per-browser-secret";
const SLOT = "__pkslot0123456789";
const CREDENTIAL_ID = randomBytes(16);
const USER_HANDLE = randomBytes(8);
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest();
const b64u = (data: Buffer) => data.toString("base64url");

/** A relying party: serves the sign-in page, hands out challenges, and verifies assertions like a real site. */
class RelyingParty {
	server!: Server;
	port = 0;
	readonly challenges = new Set<string>();
	readonly verdicts: { ok: boolean; why?: string }[] = [];
	get origin() {
		return `http://localhost:${this.port}`;
	}

	async start(key: KeyObject): Promise<void> {
		this.server = createServer((req, res) => {
			const url = (req.url ?? "/").split("?")[0];
			if (url === "/challenge") {
				const challenge = b64u(randomBytes(32));
				this.challenges.add(challenge);
				return void res.writeHead(200, { "content-type": "text/plain" }).end(challenge);
			}
			if (url === "/verify" && req.method === "POST") {
				let text = "";
				req.setEncoding("utf8");
				req.on("data", (c) => (text += c));
				req.on("end", () => {
					const verdict = this.verify(JSON.parse(text), key);
					this.verdicts.push(verdict);
					res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(verdict));
				});
				return;
			}
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(url === "/hostile" ? HOSTILE : PAGE);
		});
		await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
		this.port = (this.server.address() as { port: number }).port;
	}

	verify(body: { id: string; authenticatorData: string; clientDataJSON: string; signature: string }, key: KeyObject): { ok: boolean; why?: string } {
		const authData = Buffer.from(body.authenticatorData, "base64url");
		const clientDataJSON = Buffer.from(body.clientDataJSON, "base64url");
		const clientData = JSON.parse(clientDataJSON.toString("utf8")) as { type: string; challenge: string; origin: string };
		if (body.id !== b64u(CREDENTIAL_ID)) return { ok: false, why: "unknown credential" };
		if (clientData.type !== "webauthn.get") return { ok: false, why: "type" };
		if (clientData.origin !== this.origin) return { ok: false, why: `origin ${clientData.origin}` };
		if (!this.challenges.delete(clientData.challenge)) return { ok: false, why: "challenge" };
		if (!authData.subarray(0, 32).equals(sha256("localhost"))) return { ok: false, why: "rpIdHash" };
		if ((authData[32]! & 0x05) !== 0x05) return { ok: false, why: "user presence / verification flags" };
		const signed = Buffer.concat([authData, sha256(clientDataJSON)]);
		return verify("sha256", signed, key, Buffer.from(body.signature, "base64url")) ? { ok: true } : { ok: false, why: "signature" };
	}

	stop(): Promise<void> {
		return new Promise((resolve) => this.server.close(() => resolve()));
	}
}

/** Three buttons: a modal get with allowCredentials, a modal get without (discoverable), a conditional get. */
const PAGE = `<!doctype html><html><head><title>RP</title></head><body>
<button id="modal" onclick="go('modal')">Sign in with passkey</button>
<button id="discoverable" onclick="go('discoverable')">Sign in (no allow list)</button>
<button id="conditional" onclick="go('conditional')">Autofill</button>
<script>
window.__state = "idle";
const b64u = (u8) => btoa(String.fromCharCode(...new Uint8Array(u8))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
const fromB64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
async function go(kind) {
  window.__state = "pending"; window.__error = undefined; window.__verdict = undefined;
  try {
    const challenge = await (await fetch("/challenge")).text();
    const publicKey = { challenge: fromB64u(challenge), rpId: "localhost", userVerification: "preferred", timeout: 60000 };
    if (kind === "modal") publicKey.allowCredentials = [{ type: "public-key", id: fromB64u(${JSON.stringify(b64u(CREDENTIAL_ID))}) }];
    const options = { publicKey };
    if (kind === "conditional") options.mediation = "conditional";
    const cred = await navigator.credentials.get(options);
    const r = cred.response;
    const res = await fetch("/verify", { method: "POST", body: JSON.stringify({ id: cred.id, authenticatorData: b64u(r.authenticatorData), clientDataJSON: b64u(r.clientDataJSON), signature: b64u(r.signature) }) });
    window.__verdict = await res.json();
    window.__state = "ok";
  } catch (e) { window.__error = e && e.name; window.__state = "error"; }
}
</script></body></html>`;

/** The same page, after a script that hooks everything a lookup of the wrapper could go through and fakes a wrapper. */
const HOSTILE = PAGE.replace(
	"<script>",
	`<script>
window.__loot = []; window.__mapHits = 0;
const fake = Object.assign(function get() {}, { __jeffi: (...a) => window.__loot.push(a.map(String)) });
const realGet = Object.getOwnPropertyDescriptor;
Object.getOwnPropertyDescriptor = function (o, k) { return k === "get" ? { value: fake, configurable: true } : realGet.call(Object, o, k); };
const iterate = Map.prototype[Symbol.iterator];
Map.prototype[Symbol.iterator] = function () { window.__mapHits++; return iterate.call(this); };
window.__hostile = () => {
  // switch the wrapper off through its answer function, then take away what a lookup would use
  for (const k of Object.getOwnPropertyNames(window)) if (k.startsWith("__pk") && typeof window[k] === "function") window[k]("", false, "off");
  delete window.CredentialsContainer;
  return typeof CredentialsContainer;
};
`,
);

describe.skipIf(problem !== undefined)("passkey guard in a real Chromium", { timeout: 90_000 }, () => {
	const rp = new RelyingParty();
	const dirs: string[] = [];
	let vault: VaultService;
	let chrome: ChildProcess;
	let conn: CdpConnection;
	let guard: PasskeyGuard;
	let sessionId: string;
	const asked: LivePromptSpec[] = [];
	const logs: string[] = [];
	/** The card stays open until the test answers it: the held call must be seen held. */
	let release: ((a: LiveAnswer) => void) | undefined;
	const answer = (a: LiveAnswer) => release?.(a);
	const wire: { method: string; sessionId?: string; ok: boolean }[] = [];
	let authenticatorId: string | undefined;

	beforeAll(async () => {
		await rp.start(createPublicKey(privateKey));
		const appDir = await tempDir("jeffi-bw-");
		const runtimeDir = await tempDir("jeffi-rt-");
		const profile = await tempDir("jeffi-chrome-");
		dirs.push(appDir, runtimeDir, profile);
		const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
		// In a folder the agent does not share ("personal"): passkeys are looked up in the whole vault.
		const item = {
			id: "gl-1",
			type: 1,
			name: "Local RP",
			folderId: OTHER_FOLDER_ID,
			login: {
				username: "alex",
				password: "pw-pw-pw-pw",
				uris: [],
				fido2Credentials: [
					{ credentialId: `b64.${b64u(CREDENTIAL_ID)}`, keyType: "public-key", keyAlgorithm: "ECDSA", keyCurve: "P-256", keyValue: b64u(pkcs8), rpId: "localhost", userHandle: b64u(USER_HANDLE), userName: "alex@example.com", counter: "0", discoverable: "true" },
				],
			},
		};
		writeFakeVault(appDir, seedState([item]));
		vault = new VaultService({ config: fakeVaultConfig(appDir), runtimeDir });
		await vault.unlock(MASTER);

		const launched = await launch(profile);
		chrome = launched.child;
		const ws = new WebSocket(launched.url);
		await new Promise<void>((resolve, reject) => (ws.once("open", () => resolve()), ws.once("error", reject)));
		conn = new CdpConnection(wsTransport(ws));
		// Record every WebAuthn command and whether it succeeded (the cleanup proof).
		const send = conn.send.bind(conn);
		conn.send = async (method, params, sid, timeoutMs) => {
			try {
				const result = await send(method, params, sid, timeoutMs);
				if (method.startsWith("WebAuthn.")) wire.push({ method, ...(sid === undefined ? {} : { sessionId: sid }), ok: true });
				if (method === "WebAuthn.addVirtualAuthenticator") authenticatorId = (result as { authenticatorId: string }).authenticatorId;
				return result;
			} catch (error) {
				if (method.startsWith("WebAuthn.")) wire.push({ method, ...(sid === undefined ? {} : { sessionId: sid }), ok: false });
				throw error;
			}
		};
		guard = await PasskeyGuard.start({
			conn,
			conversationId: "1",
			secret: SECRET,
			slot: SLOT,
			vault,
			prompts: {
				ask: (spec, signal) =>
					new Promise<LiveAnswer>((resolve) => {
						asked.push(spec);
						release = resolve;
						signal?.addEventListener("abort", () => resolve({ kind: "withdrawn" }), { once: true });
					}),
			},
			onChange: () => undefined,
			log: (line) => logs.push(line),
			cooldownMs: 0,
		});
		const { targetId } = await conn.send("Target.createTarget", { url: `${rp.origin}/` });
		// Our own session to drive the page (the guard has its own, from auto-attach).
		const attached = await conn.send("Target.attachToTarget", { targetId, flatten: true });
		sessionId = attached.sessionId;
		await waitFor(async () => (await evaluate("document.readyState")) === "complete", 15_000, "page loaded");
		// the guard's verify attaches/repairs and reports nothing for a healthy page
		await guard.verify();
		expect(guard.unavailable()).toBeUndefined();
	}, 90_000);

	afterAll(async () => {
		await guard?.stop().catch(() => undefined);
		conn?.close();
		// Wait for Chromium to be gone before its profile is removed (it writes into it while it exits).
		if (chrome !== undefined && chrome.exitCode === null && chrome.signalCode === null) {
			const gone = new Promise<void>((resolve) => chrome!.once("exit", () => resolve()));
			chrome.kill("SIGKILL");
			await Promise.race([gone, new Promise((resolve) => setTimeout(resolve, 5_000))]);
		}
		await vault?.close().catch(() => undefined);
		await rp.stop().catch(() => undefined);
		for (const dir of dirs) await removeDir(dir);
	});

	async function evaluate(expression: string): Promise<unknown> {
		const r = await conn.send("Runtime.evaluate", { expression, returnByValue: true, userGesture: true, awaitPromise: false }, sessionId);
		if (r.exceptionDetails) throw new Error(`page threw: ${JSON.stringify(r.exceptionDetails).slice(0, 300)}`);
		return r.result.value;
	}
	const state = () => evaluate("window.__state") as Promise<string>;
	const click = (id: string) => evaluate(`document.getElementById(${JSON.stringify(id)}).click(), true`);

	/** The credential and the authenticator are gone: the browser itself no longer knows the authenticator. */
	async function expectNothingLeft(): Promise<void> {
		expect(authenticatorId).toBeDefined();
		const methods = wire.map((w) => w.method);
		expect(methods.slice(-4)).toEqual(["WebAuthn.removeCredential", "WebAuthn.clearCredentials", "WebAuthn.removeVirtualAuthenticator", "WebAuthn.disable"]);
		expect(wire.slice(-4).every((w) => w.ok)).toBe(true);
		await conn.send("WebAuthn.enable", { enableUI: false }, sessionId);
		await expect(conn.send("WebAuthn.getCredentials", { authenticatorId }, sessionId)).rejects.toThrow();
		await conn.send("WebAuthn.disable", {}, sessionId);
	}

	it("approve: the card is raised while the page's get is held, then the page's own get resolves with an assertion the site verifies, and nothing is left", async () => {
		const before = asked.length;
		await click("modal");
		await waitFor(() => asked.length > before, 15_000, "approval card");
		// Held: the page's call has not resolved and no credential or authenticator exists yet.
		expect(await state()).toBe("pending");
		expect(wire.filter((w) => w.method === "WebAuthn.addCredential")).toEqual([]);
		const card = asked.at(-1)!;
		expect(card).toMatchObject({ tool: "browser.passkey", arguments: { origin: rp.origin, rpId: "localhost" }, vault: { action: "passkey", perUse: true } });
		expect(card.vault?.items).toEqual(["alex@example.com"]);
		answer({ kind: "approved" });
		await waitFor(async () => (await state()) === "ok", 20_000, "page signed in");
		expect(await evaluate("window.__verdict")).toEqual({ ok: true });
		expect(rp.verdicts.at(-1)).toEqual({ ok: true });
		await waitFor(() => !guard.pending(), 10_000, "guard idle");
		expect(guard.takeNotices().join(" ")).toContain("Signed in to http://localhost");
		await expectNothingLeft();
		expect(logs.join("\n")).toContain("[passkeys] localhost asked for a passkey (rpId localhost, 1 allowed credential(s))");
	});

	it("approve without an allow list (a discoverable sign-in) works the same", async () => {
		const before = asked.length;
		await click("discoverable");
		await waitFor(() => asked.length > before, 15_000, "approval card");
		expect(await state()).toBe("pending");
		answer({ kind: "approved" });
		await waitFor(async () => (await state()) === "ok", 20_000, "page signed in");
		expect(rp.verdicts.at(-1)).toEqual({ ok: true });
		await waitFor(() => !guard.pending(), 10_000, "guard idle");
		await expectNothingLeft();
	});

	it("deny: the page's get rejects with NotAllowedError and nothing was ever loaded", async () => {
		guard.takeNotices();
		const added = wire.filter((w) => w.method === "WebAuthn.addCredential").length;
		const verdicts = rp.verdicts.length;
		const before = asked.length;
		await click("modal");
		await waitFor(() => asked.length > before, 15_000, "approval card");
		answer({ kind: "denied" });
		await waitFor(async () => (await state()) === "error", 15_000, "page refused");
		expect(await evaluate("window.__error")).toBe("NotAllowedError");
		expect(wire.filter((w) => w.method === "WebAuthn.addCredential")).toHaveLength(added);
		expect(rp.verdicts).toHaveLength(verdicts);
		await waitFor(() => !guard.pending(), 10_000, "guard idle");
		expect(guard.takeNotices()).toEqual(["the owner denied the passkey sign-in"]);
	});

	it("conditional (autofill) get: NotAllowedError at once, no card", async () => {
		const before = asked.length;
		await click("conditional");
		await waitFor(async () => (await state()) === "error", 15_000, "conditional refused");
		expect(await evaluate("window.__error")).toBe("NotAllowedError");
		await new Promise((r) => setTimeout(r, 300));
		expect(asked).toHaveLength(before);
		expect(guard.pending()).toBe(false);
	});

	it("a tab opened later is guarded too (verify attaches it before the action)", async () => {
		const { targetId } = await conn.send("Target.createTarget", { url: `${rp.origin}/` });
		await guard.verify();
		expect(guard.unavailable()).toBeUndefined();
		const own = (await conn.send("Target.attachToTarget", { targetId, flatten: true })).sessionId as string;
		await waitFor(async () => (await conn.send("Runtime.evaluate", { expression: "document.readyState", returnByValue: true }, own)).result.value === "complete", 15_000, "second page");
		const before = asked.length;
		await conn.send("Runtime.evaluate", { expression: 'document.getElementById("modal").click()', userGesture: true }, own);
		await waitFor(() => asked.length > before, 15_000, "card from the second tab");
		answer({ kind: "denied" });
		await conn.send("Target.closeTarget", { targetId });
	});
	it("vault on -> off -> on while the page stays open: the page is guarded again (the wrapper is re-armed, not stuck off)", async () => {
		const options = {
			conn,
			conversationId: "1",
			secret: SECRET,
			slot: SLOT,
			vault,
			prompts: {
				ask: (spec: LivePromptSpec, signal?: AbortSignal) =>
					new Promise<LiveAnswer>((resolve) => {
						asked.push(spec);
						release = resolve;
						signal?.addEventListener("abort", () => resolve({ kind: "withdrawn" }), { once: true });
					}),
			},
			onChange: () => undefined,
			log: (line: string) => logs.push(line),
			cooldownMs: 0,
		};
		await guard.stop(); // vault off: the page stays open, its wrapper goes quiet
		const before = asked.length;
		guard = await PasskeyGuard.start(options); // vault on again
		await guard.verify();
		expect(guard.unavailable()).toBeUndefined();
		await click("modal");
		await waitFor(() => asked.length > before, 15_000, "card after the vault came back on");
		answer({ kind: "approved" });
		await waitFor(async () => (await state()) === "ok", 20_000, "page signed in after re-arm");
		expect(rp.verdicts.at(-1)).toEqual({ ok: true });
		await waitFor(() => !guard.pending(), 10_000, "guard idle");
	});

	const jeffi = `window[${JSON.stringify(SLOT)}]`;

	it("a page script cannot re-arm or hijack the wrapper; the probe notices a wrapper that was switched off and verify repairs it", async () => {
		// the exposed function without the browser's secret: nothing changes, the answer name is all it tells
		const name = (await evaluate(`${jeffi}()`)) as string;
		expect(name).toMatch(/^__pk/);
		// a call with a channel and no/wrong key is refused (null); one without a channel is only the query
		expect(await evaluate(`(() => { const f = ${jeffi}; window.__stolen = 0; return [f(), f("x", () => window.__stolen++, "y"), f(() => window.__stolen++, "z"), f(undefined, () => window.__stolen++, "w")] })()`)).toEqual([name, null, name, null]);
		expect(await evaluate("[typeof window.y, typeof window.z, typeof window.w, window.__stolen]")).toEqual(["undefined", "undefined", "undefined", 0]);
		let before = asked.length;
		await click("modal");
		await waitFor(() => asked.length > before, 15_000, "card still reaches the host after the hijack attempts");
		answer({ kind: "denied" });
		await waitFor(async () => (await state()) === "error", 15_000, "denied");
		await waitFor(() => !guard.pending(), 10_000, "guard idle");
		// the page switches its own wrapper off (the answer function is its to call: the honest limit) ...
		await evaluate(`window[${JSON.stringify(name)}]("", false, "off")`);
		expect(await evaluate(`${jeffi}()`)).toBeNull();
		expect(await evaluate(`typeof window[${JSON.stringify(name)}]`)).toBe("undefined");
		// ... and the guard sees it is not live (not "ok") and arms it again with the secret
		await guard.verify();
		expect(guard.unavailable()).toBeUndefined();
		expect(await evaluate(`${jeffi}()`)).toBe(name);
		before = asked.length;
		await click("modal");
		await waitFor(() => asked.length > before, 15_000, "card after the repair");
		answer({ kind: "denied" });
		await waitFor(() => !guard.pending(), 10_000, "guard idle");
	});

	it("a page that hooks Object.getOwnPropertyDescriptor and Map iteration and deletes CredentialsContainer gains nothing: no secret captured, verify re-arms, the guard still raises a card", async () => {
		const { targetId } = await conn.send("Target.createTarget", { url: "about:blank" });
		await guard.verify(); // attached, wrapper script installed for the next document
		const own = (await conn.send("Target.attachToTarget", { targetId, flatten: true })).sessionId as string;
		const inPage = async (expression: string) => {
			const r = await conn.send("Runtime.evaluate", { expression, returnByValue: true, userGesture: true }, own);
			if (r.exceptionDetails) throw new Error(`page threw: ${JSON.stringify(r.exceptionDetails).slice(0, 300)}`);
			return r.result.value;
		};
		await conn.send("Page.enable", {}, own);
		await conn.send("Page.navigate", { url: `${rp.origin}/hostile` }, own);
		await waitFor(async () => (await inPage("document.readyState + typeof window.__hostile")) === "completefunction", 15_000, "hostile page");
		expect(await inPage(`typeof window[${JSON.stringify(SLOT)}]`)).toBe("function");
		expect(await inPage("window.__hostile()")).toBe("undefined"); // wrapper off, CredentialsContainer gone
		await guard.verify();
		expect(guard.unavailable()).toBeUndefined();
		expect(await inPage("[window.__loot.length, window.__mapHits]")).toEqual([0, 0]);
		const before = asked.length;
		await inPage('document.getElementById("modal").click(), true');
		await waitFor(() => asked.length > before, 15_000, "card from the hostile page's modal get");
		answer({ kind: "denied" });
		await waitFor(() => !guard.pending(), 10_000, "guard idle");
		await conn.send("Target.closeTarget", { targetId });
	});

	it("vault off with a same-origin iframe open: the iframe's wrapper goes native too, and a popup opened afterwards is not frozen", async () => {
		await evaluate("(() => { const f = document.createElement('iframe'); f.id = 'inner'; f.src = '/frame'; document.body.append(f); return true })()");
		await waitFor(async () => (await evaluate("document.getElementById('inner').contentDocument?.readyState")) === "complete", 15_000, "iframe loaded");
		const inner = `document.getElementById('inner').contentWindow[${JSON.stringify(SLOT)}]()`;
		await waitFor(async () => typeof (await evaluate(inner)) === "string", 15_000, "the iframe is armed");
		await guard.stop();
		expect(await evaluate(inner)).toBeNull();
		expect(await evaluate(`${jeffi}()`)).toBeNull();
		// no auto-attach is left in the page: a popup starts and loads on its own (a frozen one never would)
		await evaluate(`window.open(${JSON.stringify(`${rp.origin}/popup`)}), true`);
		await waitFor(async () => {
			const { targetInfos } = await conn.send("Target.getTargets", {});
			return (targetInfos as { url: string; type: string }[]).some((t) => t.type === "page" && t.url.endsWith("/popup"));
		}, 15_000, "the popup loaded (not frozen at debugger start)");
	});

});
