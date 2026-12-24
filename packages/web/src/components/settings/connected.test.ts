import type { McpConnectedService, ServerFrame } from "@jeffi/shared/protocol";
import { describe, expect, it, vi } from "vitest";
import { type PopupHandle, resolveStartPath, startMcpSignIn } from "../../lib/mcp-signin.ts";
import { MockMcp } from "../../mock/mcp.ts";
import { initialState, reduce } from "../../state/store.ts";
import { expiresNote, redirectProblem, serviceDot, serviceStatusLabel, showConnectedServices, signInLabel } from "./connected-lib.ts";

const svc = (patch: Partial<McpConnectedService> = {}): McpConnectedService => ({ server: "linear", url: "https://mcp.linear.example/mcp", status: "needs_sign_in", signIn: "callback", ...patch });

describe("Connected services helpers", () => {
	it("words and dots for each state, calm for a service nobody signed in to", () => {
		expect(serviceStatusLabel(svc({ status: "signed_in" }))).toBe("Signed in");
		expect(serviceStatusLabel(svc())).toBe("Needs sign-in");
		expect(serviceStatusLabel(svc({ status: "expired" }))).toBe("Expired");
		expect(["signed_in", "needs_sign_in", "expired"].map((status) => serviceDot({ status: status as "signed_in" }))).toEqual(["connected", "unknown", "untrusted"]);
		expect(signInLabel(svc({ status: "signed_in" }))).toBe("Sign in again");
		expect(signInLabel(svc())).toBe("Sign in");
	});

	it("shows only to admins and members, and only with something to sign in to", () => {
		expect(showConnectedServices("admin", [svc()])).toBe(true);
		expect(showConnectedServices("member", [svc()])).toBe(true);
		expect(showConnectedServices("restricted", [svc()])).toBe(false);
		expect(showConnectedServices("admin", [])).toBe(false);
		expect(showConnectedServices("admin", undefined)).toBe(false);
	});

	it("says when a signed-in service renews, never for the others", () => {
		const now = 1_000_000;
		expect(expiresNote(svc({ status: "signed_in", expiresAt: now + 30 * 60_000 }), now)).toBe("renews within 30 min");
		expect(expiresNote(svc({ status: "signed_in", expiresAt: now + 5 * 3_600_000 }), now)).toBe("renews within 5 h");
		expect(expiresNote(svc({ status: "signed_in", expiresAt: now - 1 }), now)).toBe("renewing");
		expect(expiresNote(svc({ status: "expired", expiresAt: now + 1000 }), now)).toBeUndefined();
	});

	it("checks a pasted address before sending it", () => {
		expect(redirectProblem("")).toMatch(/Paste/);
		expect(redirectProblem("not an address")).toMatch(/not an address/);
		expect(redirectProblem("ftp://127.0.0.1/callback?code=x")).toMatch(/starts with/);
		expect(redirectProblem("http://127.0.0.1/callback")).toMatch(/code=/);
		expect(redirectProblem("http://127.0.0.1/callback?code=abc&state=xyz")).toBeUndefined();
		expect(redirectProblem(" http://127.0.0.1/callback?error=access_denied ")).toBeUndefined();
	});
});

describe("Starting a sign-in", () => {
	it("resolves the start route under the app's base (appending &origin= on /api/mcp/oauth/start, preserving search and hash): nothing at the root, the Ingress prefix under Ingress, never twice", () => {
		const enc = encodeURIComponent("https://ha.example:8123");
		expect(resolveStartPath("/api/mcp/oauth/start?server=linear#step", { pathname: "/", origin: "https://ha.example:8123" })).toBe(`/api/mcp/oauth/start?server=linear&origin=${enc}#step`);
		const ingress = { pathname: "/api/hassio_ingress/TOKEN/", origin: "https://ha.example:8123" };
		expect(resolveStartPath("/api/mcp/oauth/start?server=linear", ingress)).toBe(`/api/hassio_ingress/TOKEN/api/mcp/oauth/start?server=linear&origin=${enc}`);
		expect(resolveStartPath("/api/hassio_ingress/TOKEN/api/mcp/oauth/start?server=linear", ingress)).toBe(`/api/hassio_ingress/TOKEN/api/mcp/oauth/start?server=linear&origin=${enc}`);
		expect(resolveStartPath("/api/hassio_ingress/TOKEN/api/mcp/oauth/start", { pathname: "/api/hassio_ingress/TOKEN/index.html" })).toBe("/api/hassio_ingress/TOKEN/api/mcp/oauth/start");
		// Leaves non-start paths (such as the in-browser mock's /?mcp_signed_in=...) and already-set origin parameters untouched.
		expect(resolveStartPath("/?mcp_signed_in=linear", ingress)).toBe("/api/hassio_ingress/TOKEN/?mcp_signed_in=linear");
		expect(resolveStartPath("/api/mcp/oauth/start?server=linear&origin=https%3A%2F%2Fcustom.example", ingress)).toBe(
			"/api/hassio_ingress/TOKEN/api/mcp/oauth/start?server=linear&origin=https%3A%2F%2Fcustom.example",
		);
	});

	it("refuses off-origin, control-character, protocol-relative, backslash, scheme and traversal open redirects", () => {
		const bad = [
			"",
			"relative/path",
			"https://evil.example/x",
			"http://localhost/api/mcp/oauth/start",
			"javascript:alert(1)",
			"/javascript:alert(1)", // note: valid relative path "/javascript:alert(1)" vs bare "javascript:alert(1)" tested separately below
			"//evil.example/x",
			"///evil.example/x",
			"/\\evil.example",
			"/\t/evil.example",
			"/\n/evil.example",
			"/\r/evil.example",
			"/\u0000/evil.example",
			"/\u007f/evil.example",
			"/api/\t/start",
			"/%09/evil.example",
			"/%0a/evil.example",
			"/%0d/evil.example",
			"/%5c/evil.example",
			"/a/..//evil.example",
		].filter((x) => x !== "/javascript:alert(1)");
		for (const candidate of bad) {
			expect(resolveStartPath(candidate, { pathname: "/", origin: "https://ha.example" }), JSON.stringify(candidate)).toBeUndefined();
		}
		expect(resolveStartPath("javascript:alert(1)")).toBeUndefined();
		expect(resolveStartPath("JavaScript://%0aalert(1)")).toBeUndefined();
	});

	it("sends the browser to the start route in callback mode, or reports why not", async () => {
		const go = vi.fn();
		expect(await startMcpSignIn(async (_s, opts) => ({ ok: true, data: { signedIn: false, startPath: opts?.paste ? "/paste" : "/api/mcp/oauth/start?server=linear" } }), "linear", { go })).toBeUndefined();
		expect(go).toHaveBeenCalledWith("/api/mcp/oauth/start?server=linear");
		go.mockClear();
		expect(await startMcpSignIn(async () => ({ ok: true, data: { signedIn: true } }), "linear", { go })).toBeUndefined();
		expect(await startMcpSignIn(async () => ({ ok: false, error: "not allowed" }), "linear", { go })).toBe("not allowed");
		expect(await startMcpSignIn(async () => ({ ok: true, data: { signedIn: false, startPath: "/\t/evil.example" } }), "linear", { go })).toMatch(/did not give/);
		expect(go).not.toHaveBeenCalled();
	});

	it("opens a popup synchronously before awaiting in paste mode, passes paste: true, navigates on ack and closes on error", async () => {
		const order: string[] = [];
		const makePopup = (): PopupHandle & { closed: boolean } => ({
			opener: { window: true },
			location: { href: "about:blank" },
			closed: false,
			close() {
				this.closed = true;
			},
		});
		let popup = makePopup();
		const onPasteStarted = vi.fn();
		const err = await startMcpSignIn(
			async (server, opts) => {
				order.push(`await:${server}:${String(opts?.paste)}`);
				await Promise.resolve();
				return { ok: true, data: { signedIn: false, startPath: "/api/mcp/oauth/start?server=linear&paste=1" } };
			},
			"linear",
			{
				paste: true,
				openPopup: () => {
					order.push("popup");
					return popup;
				},
				onPasteStarted,
			},
		);
		expect(err).toBeUndefined();
		expect(order).toEqual(["popup", "await:linear:true"]);
		expect(popup.opener).toBeNull();
		expect(popup.location.href).toBe("/api/mcp/oauth/start?server=linear&paste=1");
		expect(popup.closed).toBe(false);
		expect(onPasteStarted).toHaveBeenCalledOnce();

		// Server error closes the pre-opened blank tab.
		popup = makePopup();
		expect(await startMcpSignIn(async () => ({ ok: false, error: "denied" }), "linear", { paste: true, openPopup: () => popup })).toBe("denied");
		expect(popup.closed).toBe(true);

		// Unsafe startPath closes the pre-opened blank tab.
		popup = makePopup();
		expect(await startMcpSignIn(async () => ({ ok: true, data: { signedIn: false, startPath: "https://evil.example" } }), "linear", { paste: true, openPopup: () => popup })).toMatch(/did not give/);
		expect(popup.closed).toBe(true);

		// Blocked popup reports a clear message instead of navigating the current tab away.
		const go = vi.fn();
		expect(await startMcpSignIn(async () => ({ ok: true, data: { signedIn: false, startPath: "/api/mcp/oauth/start" } }), "linear", { paste: true, openPopup: () => null, go })).toMatch(/blocked/);
		expect(go).not.toHaveBeenCalled();
	});
});

describe("mcp_oauth in the client state", () => {
	it("keeps the person's own list, replaced whole by each frame, and clears mcpOAuth and mcpView on hello", () => {
		const first = [svc()];
		let s = reduce(initialState(), { type: "frame", frame: { type: "mcp_oauth", services: first } as ServerFrame });
		s = reduce(s, { type: "frame", frame: { type: "mcp_view", view: { servers: [] } } as ServerFrame });
		expect(s.mcpOAuth).toBe(first);
		expect(s.mcpView).toEqual({ servers: [] });
		s = reduce(s, { type: "frame", frame: { type: "mcp_oauth", services: [svc({ status: "signed_in" })] } as ServerFrame });
		expect(s.mcpOAuth).toEqual([svc({ status: "signed_in" })]);
		s = reduce(s, {
			type: "frame",
			frame: { type: "hello", agent: { name: "jeffi", version: "1.0.6", model: "m", modelReady: true, vault: "absent" }, hosts: [], conversations: [], rootConversationId: "main", serverTime: 1000 } as unknown as ServerFrame,
		});
		expect(s.mcpOAuth).toBeUndefined();
		expect(s.mcpView).toBeUndefined();
	});
});

describe("the mock's OAuth servers", () => {
	const frames = (mcp: MockMcp) => {
		const sent: ServerFrame[] = [];
		return { sent, receive: (f: object) => new Promise<unknown>((resolve, reject) => mcp.receive(f as never, (d) => resolve(d), (e) => reject(new Error(e)), (x) => sent.push(x))) };
	};
	const services = (mcp: MockMcp) => (mcp.helloFrames()[1] as { services: McpConnectedService[] }).services;

	it("lists all 5 servers in hello summary and only enabled OAuth servers in mcp_oauth", async () => {
		const mcp = new MockMcp();
		const [summary] = mcp.helloFrames();
		expect((summary as { servers: { name: string }[] }).servers.map((s) => s.name)).toEqual(["cmdb", "linear", "notion", "sentry", "weather"]);
		expect(services(mcp).map((s) => [s.server, s.status, s.signIn])).toEqual([["linear", "needs_sign_in", "callback"], ["notion", "signed_in", "callback"], ["sentry", "expired", "paste"]]);
		const { receive } = frames(mcp);
		await receive({ type: "mcp_enable", name: "linear", enabled: false });
		expect(services(mcp).map((s) => s.server)).toEqual(["notion", "sentry"]);
	});

	it("sign-in returns a route back to the app root with a marker the next load reads", async () => {
		const mcp = new MockMcp();
		const { receive } = frames(mcp);
		expect(await receive({ type: "mcp_signin", server: "linear" })).toMatchObject({ signedIn: false, startPath: "/?mcp_signed_in=linear" });
		expect(services(new MockMcp({ signedIn: ["linear"] })).find((s) => s.server === "linear")?.status).toBe("signed_in");
	});

	it("a pasted address completes the sign-in, a wrong one is refused, sign-out takes it back", async () => {
		const mcp = new MockMcp();
		const { sent, receive } = frames(mcp);
		await expect(receive({ type: "mcp_signin", server: "sentry", redirectUrl: "https://example.com/?code=x" })).rejects.toThrow(/not the address/);
		expect(await receive({ type: "mcp_signin", server: "sentry", redirectUrl: "http://127.0.0.1/callback?code=abc&state=s" })).toEqual({ signedIn: true });
		expect(services(mcp).find((s) => s.server === "sentry")?.status).toBe("signed_in");
		expect(sent.map((f) => f.type)).toEqual(["mcp", "mcp_view", "mcp_oauth"]);
		expect(mcp.view().servers.find((s) => s.name === "sentry")?.status).toBe("connected");
		await receive({ type: "mcp_signout", server: "sentry" });
		expect(services(mcp).find((s) => s.server === "sentry")?.status).toBe("needs_sign_in");
		expect(mcp.view().servers.find((s) => s.name === "sentry")?.status).toBe("needs_auth");
	});

	it("a package source installs through its phases, one view per phase, then the server connects; a failing one is not kept", async () => {
		const mcp = new MockMcp({ phaseMs: 0 });
		const { sent, receive } = frames(mcp);
		await receive({ type: "mcp_save", draft: { name: "tool", transport: "stdio", source: { source: "npm:@acme/tool@2.1.0", bin: "tool" }, command: "tool" } });
		const phases = sent.flatMap((f) => (f.type === "mcp_view" ? [f.view.servers.find((s) => s.name === "tool")?.installPhase] : []));
		expect(phases).toEqual(["queued", "downloading", "installing", "verifying", undefined]);
		const tool = mcp.view().servers.find((s) => s.name === "tool")!;
		expect(tool).toMatchObject({ status: "connected", installed: { version: "2.1.0", bin: "tool" } });
		await expect(receive({ type: "mcp_save", draft: { name: "broken", transport: "stdio", source: { source: "npm:fail-pkg" } } })).rejects.toThrow(/404/);
		expect(mcp.view().servers.some((s) => s.name === "broken")).toBe(false);
	});

	it("tests tell the reason: a URL that wants OAuth, a rejected token, a good one", async () => {
		const { receive } = frames(new MockMcp());
		expect(await receive({ type: "mcp_test", draft: { name: "x", transport: "http", url: "https://oauth.example/mcp" } })).toMatchObject({ ok: false, authError: "oauth" });
		expect(await receive({ type: "mcp_test", draft: { name: "x", transport: "http", url: "https://locked.example/mcp" } })).toMatchObject({ ok: false, authError: "credentials" });
		expect(await receive({ type: "mcp_test", draft: { name: "x", transport: "http", url: "https://fine.example/mcp" } })).toMatchObject({ ok: true });
	});
});
