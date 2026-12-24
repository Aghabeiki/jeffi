/**
 * The owner's "Fill from vault" in a REAL Chromium (headless, over CDP) against a local login form on
 * http://localhost:<port>, with the real VaultService over the fake bw holding a matching login in a folder the agent does
 * NOT share (the lookup is whole-vault), and the real fill path (src/browser/fill.ts) with the real fence.
 *
 * Proves: the request raises the card for the page's own origin (from CDP); approve -> the form's username and password
 * fields hold the values, the live view is not paused, the agent's eval would be fenced, and the password, the TOTP secret
 * and the code are in no output the owner, the agent or the approvals see; the second step (a page that asks only for the
 * code) is filled without a second card; deny -> nothing typed, then a cooldown; a page the vault has no login for -> no
 * card. Skipped (loudly) when no Chromium is installed (`npx playwright install chromium`).
 */
import type { ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import WebSocket from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LiveAnswer, LivePromptSpec } from "../src/approvals/live.ts";
import { CdpConnection } from "../src/browser/cdp.ts";
import { FenceKeeper } from "../src/browser/fence.ts";
import { fillLogin } from "../src/browser/fill.ts";
import { OwnerFills, type OwnerFillSession } from "../src/browser/owner-fill.ts";
import { parseTotp, totpCode } from "../src/browser/totp.ts";
import { VaultService } from "../src/vault/service.ts";
import { removeDir, tempDir, waitFor } from "./helpers.ts";
import { launch, problem, wsTransport } from "./real-chromium.ts";
import { fakeVaultConfig, MASTER, OTHER_FOLDER_ID, seedState, writeFakeVault } from "./vault-helpers.ts";

const PASSWORD = "test-only-password-4711";
const TOTP_SECRET = "JBSWY3DPEHPK3PXP";
const NOW = Date.now();
let offset = 0;

const form = (body: string) => `<!doctype html><meta charset=utf-8><title>Sign in</title><body>${body}</body>`;
const LOGIN = form(`<form autocomplete=off onsubmit="return false"><input id=user type=text autocomplete=username name=user><input id=pass type=password name=pass><button id=go>Sign in</button></form>`);
const CODE = form(`<form onsubmit="return false"><input id=code type=text autocomplete=one-time-code name=otp></form>`);

/** A search box has the focus; the login form is another form on the page. */
const SEARCH = form(`<form onsubmit="return false"><input id=q type=search></form><form autocomplete=off onsubmit="return false"><input id=user type=text autocomplete=username><input id=pass type=password></form><script>document.getElementById('q').focus()</script>`);
/** Home Assistant style: user name and password in two different open shadow roots, no <form>. */
const SHADOW = form(`<div id=host></div><script>
const root = document.getElementById('host').attachShadow({ mode: 'open' });
root.innerHTML = '<div id=a></div><div id=b></div>';
const a = root.getElementById('a').attachShadow({ mode: 'open' }); a.innerHTML = '<input id=user type=text autocomplete=username>';
const b = root.getElementById('b').attachShadow({ mode: 'open' }); b.innerHTML = '<input id=pass type=password>';
a.getElementById('user').focus();
</script>`);
const SHADOW_VALUE = (id: string, side: "a" | "b") => `document.getElementById('host').shadowRoot.getElementById('${side}').shadowRoot.getElementById('${id}').value`;

describe.skipIf(problem !== undefined)("Fill from vault in a real Chromium", { timeout: 90_000 }, () => {
	const dirs: string[] = [];
	let site: Server;
	let origin: string;
	let vault: VaultService;
	let chrome: ChildProcess;
	let conn: CdpConnection;
	let targetId: string;
	let sessionId: string;
	let fills: OwnerFills;
	let session: OwnerFillSession;
	let fence: FenceKeeper;
	const asked: LivePromptSpec[] = [];
	let answer: LiveAnswer = { kind: "approved" };
	/** Page changes while the card is up (the owner is deciding). */
	let whileAsking: (() => Promise<unknown>) | undefined;
	/** Everything an owner, the agent or the approvals are shown. */
	const seen: unknown[] = [];

	beforeAll(async () => {
		site = createServer((req, res) => {
			const port = (site.address() as { port: number }).port;
			// /outer is served on 127.0.0.1 and frames the login of `localhost` (another site: an out-of-process iframe).
			const html = { "/code": CODE, "/search": SEARCH, "/shadow": SHADOW, "/outer": form(`<iframe id=f src="http://localhost:${port}/" width=600 height=300></iframe>`) }[req.url ?? ""] ?? LOGIN;
			res.writeHead(200, { "content-type": "text/html" }).end(html);
		});
		await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
		const port = (site.address() as { port: number }).port;
		origin = `http://localhost:${port}`;
		const appDir = await tempDir("jeffi-bw-");
		const runtimeDir = await tempDir("jeffi-rt-");
		const profile = await tempDir("jeffi-chrome-");
		dirs.push(appDir, runtimeDir, profile);
		// A folder the agent does not share, and an unrelated login for another site.
		writeFakeVault(
			appDir,
			seedState([
				{ id: "l1", type: 1, name: "Local site", folderId: OTHER_FOLDER_ID, login: { username: "alex", password: PASSWORD, totp: TOTP_SECRET, uris: [{ uri: origin }] } },
				{ id: "l2", type: 1, name: "Elsewhere", folderId: OTHER_FOLDER_ID, login: { username: "other", password: "other-pw-pw-pw", uris: [{ uri: "https://elsewhere.test" }] } },
			]),
		);
		vault = new VaultService({ config: fakeVaultConfig(appDir), runtimeDir });
		await vault.unlock(MASTER);

		const launched = await launch(profile);
		chrome = launched.child;
		const ws = new WebSocket(launched.url);
		await new Promise<void>((resolve, reject) => (ws.once("open", () => resolve()), ws.once("error", reject)));
		conn = new CdpConnection(wsTransport(ws));
		({ targetId } = await conn.send("Target.createTarget", { url: `${origin}/` }));
		sessionId = (await conn.send("Target.attachToTarget", { targetId, flatten: true })).sessionId;
		fence = new FenceKeeper({ onChange: () => undefined });
		session = {
			conversationId: "1",
			stopped: false,
			origin: () => origin,
			conn,
			tab: () => ({ targetId, sessionId, url: `${origin}/` }) as never,
			armFence: (tab: { targetId: string; loaderId?: string; url: string }, viewable?: boolean, inSubframe?: boolean) => fence.arm(tab.targetId, tab.loaderId, tab.url, viewable ?? false, inSubframe ?? false),
			settle: async () => undefined,
		} as unknown as OwnerFillSession;
		const prompts = {
			ask: async (spec: LivePromptSpec) => {
				asked.push(spec);
				seen.push(spec);
				await whileAsking?.();
				return answer;
			},
		};
		fills = new OwnerFills({ deps: () => ({ vault, prompts }), onChange: () => undefined, now: () => NOW + offset, cooldownMs: 300 });
		await waitFor(async () => (await evaluate(`location.origin === ${JSON.stringify(origin)} && document.readyState`)) === "complete", 15_000, "page loaded");
	}, 90_000);

	afterAll(async () => {
		fence?.close();
		conn?.close();
		// Wait for Chromium to be gone before its profile is removed (it writes into it while it exits).
		if (chrome !== undefined && chrome.exitCode === null && chrome.signalCode === null) {
			const gone = new Promise<void>((resolve) => chrome!.once("exit", () => resolve()));
			chrome.kill("SIGKILL");
			await Promise.race([gone, new Promise((resolve) => setTimeout(resolve, 5_000))]);
		}
		await vault?.close().catch(() => undefined);
		await new Promise<void>((resolve) => site?.close(() => resolve()));
		for (const dir of dirs) await removeDir(dir);
	});

	async function evaluate(expression: string): Promise<unknown> {
		const r = await conn.send("Runtime.evaluate", { expression, returnByValue: true }, sessionId);
		if (r.exceptionDetails) throw new Error(`page threw: ${JSON.stringify(r.exceptionDetails).slice(0, 300)}`);
		return r.result.value;
	}
	const go = async (path: string) => {
		await conn.send("Page.navigate", { url: `${origin}${path}` }, sessionId);
		await waitFor(async () => (await evaluate(`location.pathname === ${JSON.stringify(path)} && document.readyState`)) === "complete", 15_000, "navigated");
	};
	const value = (id: string) => evaluate(`document.getElementById(${JSON.stringify(id)}).value`);

	it("approve: the card names the page's own origin, then the form holds the values; nothing leaks and the live view stays open", async () => {
		answer = { kind: "approved" };
		const result = await fills.request(session);
		seen.push(result, fills.takeNotices("1"));
		expect(result).toEqual({ outcome: "filled", text: "Filled username + password for localhost:" + new URL(origin).port + "." });
		expect(asked).toHaveLength(1);
		expect(asked[0]).toMatchObject({ tool: "browser.fill", arguments: { origin }, browser: { action: "fill_login", origin }, vault: { action: "login", perUse: true, items: ["alex"] } });
		expect(await value("user")).toBe("alex");
		expect(await value("pass")).toBe(PASSWORD);
		// the owner's own fill: the agent is fenced out of this document, the owner's view is not paused
		expect(fence.current).toBeDefined();
		expect(fence.paused).toBe(false);
		const everything = JSON.stringify(seen);
		for (const secret of [PASSWORD, TOTP_SECRET]) expect(everything).not.toContain(secret);
		expect(everything).toContain("The owner filled username + password");
	});

	it("a page that asks only for the code, right after, is filled without a second card", async () => {
		await go("/code");
		const result = await fills.request(session);
		seen.push(result);
		expect(result.outcome).toBe("filled");
		expect(asked).toHaveLength(1);
		const code = totpCode(parseTotp(TOTP_SECRET), NOW + offset);
		expect(await value("code")).toBe(code);
		expect(JSON.stringify(seen)).not.toContain(code);
	});

	it("deny: nothing is typed, and a second press right after is refused without a card", async () => {
		await go("/");
		answer = { kind: "denied" };
		expect(await fills.request(session)).toMatchObject({ outcome: "denied" });
		expect(await value("pass")).toBe("");
		const cards = asked.length;
		expect((await fills.request(session)).outcome).toBe("denied");
		expect(asked).toHaveLength(cards);
		offset += 400;
		answer = { kind: "approved" };
		expect((await fills.request(session)).outcome).toBe("filled");
		expect(await value("pass")).toBe(PASSWORD);
	});

	it("a site the vault has no login for gets no card and nothing typed", async () => {
		const port = new URL(origin).port;
		await conn.send("Page.navigate", { url: `http://127.0.0.1:${port}/` }, sessionId);
		await waitFor(async () => (await evaluate("location.hostname === '127.0.0.1' && document.readyState")) === "complete", 15_000, "navigated");
		const cards = asked.length;
		expect(await fills.request(session)).toEqual({ outcome: "none", text: `No saved login for 127.0.0.1:${port}.` });
		expect(asked).toHaveLength(cards);
		expect(await value("pass")).toBe("");
	});

	it("a focused search box does not hide the login form: the password field is found anyway", async () => {
		await go("/search");
		answer = { kind: "approved" };
		expect((await fills.request(session)).outcome).toBe("filled");
		expect(await value("user")).toBe("alex");
		expect(await value("pass")).toBe(PASSWORD);
		expect(await value("q")).toBe("");
	});

	it("a login form in open shadow roots (Home Assistant's own) is filled", async () => {
		await go("/shadow");
		expect((await fills.request(session)).outcome).toBe("filled");
		expect(await evaluate(SHADOW_VALUE("user", "a"))).toBe("alex");
		expect(await evaluate(SHADOW_VALUE("pass", "b"))).toBe(PASSWORD);
	});

	it("a login form in a cross-origin iframe is filled, and the card names the iframe's origin", async () => {
		const port = new URL(origin).port;
		await conn.send("Page.navigate", { url: `http://127.0.0.1:${port}/outer` }, sessionId);
		await waitFor(async () => (await evaluate("location.pathname === '/outer' && document.readyState")) === "complete", 15_000, "navigated");
		await waitFor(async () => ((await conn.send("Target.getTargets")).targetInfos as { type: string }[]).some((t) => t.type === "iframe"), 15_000, "iframe target");
		const cards = asked.length;
		expect((await fills.request(session)).outcome).toBe("filled");
		expect(asked[cards]).toMatchObject({ arguments: { origin } });
		const frame = ((await conn.send("Target.getTargets")).targetInfos as { type: string; targetId: string }[]).find((t) => t.type === "iframe")!;
		const { sessionId: frameSession } = await conn.send("Target.attachToTarget", { targetId: frame.targetId, flatten: true });
		const read = async (id: string) => (await conn.send("Runtime.evaluate", { expression: `document.getElementById('${id}').value`, returnByValue: true }, frameSession)).result.value;
		expect(await read("pass")).toBe(PASSWORD);
		expect(await read("user")).toBe("alex");
	});

	it("submit in a cross-origin iframe sends Enter to the iframe's own session, and the fill fences the tab as a subframe fill", async () => {
		const port = new URL(origin).port;
		await conn.send("Page.navigate", { url: `http://127.0.0.1:${port}/outer` }, sessionId);
		await waitFor(async () => (await evaluate("location.pathname === '/outer' && document.readyState")) === "complete", 15_000, "navigated");
		await waitFor(async () => ((await conn.send("Target.getTargets")).targetInfos as { type: string }[]).some((t) => t.type === "iframe"), 15_000, "iframe target");
		const frame = ((await conn.send("Target.getTargets")).targetInfos as { type: string; targetId: string }[]).find((t) => t.type === "iframe")!;
		const { sessionId: frameSession } = await conn.send("Target.attachToTarget", { targetId: frame.targetId, flatten: true });
		const inFrame = async (expression: string) => (await conn.send("Runtime.evaluate", { expression, returnByValue: true }, frameSession)).result.value;
		await inFrame("window.submits = 0; document.querySelector('form').addEventListener('submit', () => { window.submits++; })");
		fence.close();
		const result = await fillLogin({ session, codeOnly: false, approvedPlainHttp: origin, vault, item: "l1", submit: true });
		expect(result.filled).toEqual(["username", "password"]);
		expect(await inFrame("window.submits")).toBe(1);
		expect(fence.current).toMatchObject({ inSubframe: true });
	});

	it("a field that turns into a plain text box while the owner decides is not typed into", async () => {
		await go("/");
		whileAsking = () => evaluate("document.getElementById('pass').type = 'text'");
		answer = { kind: "approved" };
		const result = await fills.request(session);
		whileAsking = undefined;
		expect(result.outcome).toBe("refused");
		expect(await value("pass")).toBe("");
	});
});
