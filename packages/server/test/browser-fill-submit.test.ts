/** `fill_login {submit}` into a cross-origin iframe: Enter goes to the iframe's own CDP session, and only while it is the document that was filled. */
import { describe, expect, it } from "vitest";
import { fillLoginForm, type FillSession, type LoginForm } from "../src/browser/fill.ts";

const ORIGIN = "https://login.example.com";

function setup(frameLoader: () => string, origin = ORIGIN, approvedPlainHttp?: string, approvedOrigin?: string) {
	const sent: { method: string; sessionId?: string }[] = [];
	const conn = {
		send: async (method: string, _params?: unknown, sessionId?: string) => {
			sent.push({ method, ...(sessionId === undefined ? {} : { sessionId }) });
			if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F", url: `${origin}/`, loaderId: frameLoader() } } };
			return { result: { value: true } };
		},
	};
	const armed: boolean[] = [];
	const session = { conn, tab: () => undefined, armFence: (_tab: unknown, _viewable: boolean, inSubframe: boolean) => void armed.push(inSubframe), settle: async () => undefined } as unknown as FillSession;
	const form: LoginForm = { tab: { targetId: "T", sessionId: "TAB" } as never, frame: { id: "F", url: `${origin}/`, loaderId: "L1" }, sessionId: "FRAME", origin, url: `${origin}/`, codeOnly: false, field: () => "obj", release: async () => undefined };
	const vault = { login: async () => ({ name: "x", password: "pw", username: "u", uris: [{ uri: origin }] }), mask: { lease: () => () => undefined } } as never;
	return { sent, armed, tabFrame: (id: string) => ((form.tab as { frameId?: string }).frameId = id), run: () => fillLoginForm(form, { session, vault, item: "i", submit: true, ...(approvedPlainHttp === undefined ? {} : { approvedPlainHttp }), ...(approvedOrigin === undefined ? {} : { approvedOrigin }) }) };
}

describe("fill_login submit", () => {
	it("sends Enter to the session of the frame that was filled, not the tab's", async () => {
		const { sent, run } = setup(() => "L1");
		await run();
		const keys = sent.filter((s) => s.method === "Input.dispatchKeyEvent");
		expect(keys).toHaveLength(2);
		expect(keys.every((k) => k.sessionId === "FRAME")).toBe(true);
	});

	it("does not submit when the filled document was replaced since the last field", async () => {
		let loader = "L1";
		const { sent, run } = setup(() => loader);
		const original = sent.push.bind(sent);
		sent.push = (...items) => (items.some((i) => i.method === "Input.insertText" && i.sessionId === "FRAME") && sent.filter((s) => s.method === "Input.insertText").length >= 1 ? ((loader = "L2"), original(...items)) : original(...items));
		await expect(run()).rejects.toThrow(/not submitted/);
		expect(sent.some((s) => s.method === "Input.dispatchKeyEvent")).toBe(false);
	});
});

describe("fill into a page that is not encrypted", () => {
	const PLAIN = "http://nas.lan:8080";

	it("types nothing into an http page the owner has not approved on a card that says so", async () => {
		const { sent, run } = setup(() => "L1", PLAIN);
		await expect(run()).rejects.toThrow(/not encrypted/);
		expect(sent.some((s) => s.method === "Input.insertText")).toBe(false);
	});

	it("an approval for another origin does not cover it", async () => {
		const { sent, run } = setup(() => "L1", PLAIN, "http://other.lan");
		await expect(run()).rejects.toThrow(/not encrypted/);
		expect(sent.some((s) => s.method === "Input.insertText")).toBe(false);
	});

	it("fills it once the owner approved exactly this origin", async () => {
		const { sent, run } = setup(() => "L1", PLAIN, PLAIN);
		await run();
		expect(sent.some((s) => s.method === "Input.insertText")).toBe(true);
	});
});

describe("fill into the form the card named", () => {
	it("types nothing when the form found now is on another site than the one approved", async () => {
		const { sent, run } = setup(() => "L1", ORIGIN, undefined, "https://shop.example.com");
		await expect(run()).rejects.toThrow(/now on https:\/\/login\.example\.com, not https:\/\/shop\.example\.com that was approved/);
		expect(sent.some((s) => s.method === "Input.insertText")).toBe(false);
	});

	it("fills the form on the approved site", async () => {
		const { sent, run } = setup(() => "L1", ORIGIN, undefined, ORIGIN);
		await run();
		expect(sent.some((s) => s.method === "Input.insertText")).toBe(true);
	});
});

describe("the fence of a fill into an iframe", () => {
	it("is a subframe fence when the form is in another frame than the tab's top one, even in the tab's own session", async () => {
		const { armed, tabFrame, run } = setup(() => "L1");
		tabFrame("TOP");
		await run();
		expect(armed.length).toBeGreaterThan(0);
		expect(armed.every((inSubframe) => inSubframe)).toBe(true);
	});

	it("is a plain fence when the form is the top frame's own", async () => {
		const { armed, tabFrame, run } = setup(() => "L1");
		tabFrame("F");
		await run();
		expect(armed.every((inSubframe) => !inSubframe)).toBe(true);
	});
});
