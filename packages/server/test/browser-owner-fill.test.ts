/**
 * The owner's "Fill from vault" (src/browser/owner-fill.ts): whole-vault candidates for the CDP origin, the approval card
 * and pick, the cooldown after a deny, one fill at a time, the TOTP continuation, the notices the agent hears, and that no
 * value ever appears in any output. The CDP work (fill.ts) is replaced; its own behaviour is covered in browser-unit.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveAnswer, LivePromptSpec } from "../src/approvals/live.ts";
import { fillLoginForm, locateLoginForm, type LoginForm } from "../src/browser/fill.ts";
import { BrowserRefusal } from "../src/browser/actions.ts";
import { OwnerFills, type OwnerFillSession } from "../src/browser/owner-fill.ts";
import { FenceKeeper } from "../src/browser/fence.ts";
import { loginCandidatesIn } from "../src/vault/logins.ts";
import type { BwItem, BwLoginUri } from "../src/vault/items.ts";

vi.mock("../src/browser/fill.ts", async (original) => ({ ...(await original<typeof import("../src/browser/fill.ts")>()), locateLoginForm: vi.fn(), fillLoginForm: vi.fn() }));

const PASSWORD = "hunter2-s3cret";
const TOTP_SECRET = "TESTONLYTESTONLY";
const item = (id: string, name: string, uris: BwLoginUri[], over: Record<string, unknown> = {}): BwItem => ({ id, type: 1, name, login: { username: `${name}@mail`, password: PASSWORD, uris, ...over } });
const VAULT_ITEMS: BwItem[] = [
	item("a", "Parent", [{ uri: "https://example.com" }]),
	item("b", "Exact", [{ uri: "https://app.example.com/login", match: 1 }], { totp: TOTP_SECRET }),
	item("c", "Other site", [{ uri: "https://other.test" }]),
	{ ...item("d", "Trashed", [{ uri: "https://app.example.com" }]), deletedDate: "2026-01-01" },
	{ ...item("e", "A note", [{ uri: "https://app.example.com" }]), type: 2 },
	item("f", "Regex never", [{ uri: "https://app.example.com", match: 5 }]),
];

const form = (origin: string, codeOnly = false): LoginForm => ({ tab: { targetId: "T", sessionId: "S" } as never, frame: { id: "F", url: origin, loaderId: "L" }, sessionId: "S", origin, url: origin, codeOnly, field: () => "obj", release: async () => undefined });

describe("login candidates of the whole vault", () => {
	it("fit by Bitwarden's URI rules, exact host first, never a trashed item, a note or a never-match; names and ids only", () => {
		const found = loginCandidatesIn(VAULT_ITEMS, "https://app.example.com");
		expect(found.map((c) => c.id)).toEqual(["b", "a"]);
		expect(found[0]).toEqual({ id: "b", itemName: "Exact", label: "Exact@mail", username: "Exact@mail", hasTotp: true });
		expect(JSON.stringify(found)).not.toContain(PASSWORD);
		expect(JSON.stringify(found)).not.toContain(TOTP_SECRET);
		expect(loginCandidatesIn(VAULT_ITEMS, "https://example.com.evil.net")).toEqual([]);
		expect(loginCandidatesIn(VAULT_ITEMS, "http://app.example.com")).toEqual([]);
	});
});

describe("OwnerFills", () => {
	let asked: LivePromptSpec[];
	let answer: (spec: LivePromptSpec) => Promise<LiveAnswer>;
	let now: number;
	let changes: number;
	let candidates: ReturnType<typeof loginCandidatesIn>;
	let session: OwnerFillSession;
	let fills: OwnerFills;
	let unlocked: boolean;
	let on: boolean;

	beforeEach(() => {
		asked = [];
		now = 1_000_000;
		changes = 0;
		unlocked = true;
		on = true;
		candidates = loginCandidatesIn(VAULT_ITEMS, "https://app.example.com");
		answer = async () => ({ kind: "approved", choice: "0" });
		session = { conversationId: "7", origin: () => "https://app.example.com", stopped: false } as unknown as OwnerFillSession;
		vi.mocked(locateLoginForm).mockReset().mockImplementation(async () => form("https://app.example.com"));
		vi.mocked(fillLoginForm).mockReset().mockImplementation(async (_form, options) => ({ text: `Filled password of vault item "${options.item}"`, origin: "https://app.example.com", filled: ["username", "password"] }));
		const vault = { get unlocked() { return unlocked; }, loginCandidates: async () => candidates, login: async () => Promise.reject(new Error("unused")), mask: { add: () => undefined } };
		const prompts = { ask: async (spec: LivePromptSpec) => (asked.push(spec), answer(spec)) };
		fills = new OwnerFills({ deps: () => (on ? ({ vault, prompts } as never) : undefined), onChange: () => changes++, now: () => now });
	});

	it("asks with a card for the page's site (from CDP) naming the matching accounts, then fills the one picked, into a live view that stays open", async () => {
		answer = async () => ({ kind: "approved", choice: "1" });
		const result = await fills.request(session);
		expect(result).toEqual({ outcome: "filled", text: "Filled username + password for app.example.com." });
		expect(asked).toHaveLength(1);
		const card = asked[0]!;
		expect(card).toMatchObject({ conversationId: "7", tool: "browser.fill", summary: "Fill a saved login into app.example.com", browser: { action: "fill_login", origin: "https://app.example.com" } });
		expect(card.vault).toMatchObject({ action: "login", perUse: true, items: ["Exact@mail", "Parent@mail"], choices: [{ id: "0", label: "Exact@mail" }, { id: "1", label: "Parent@mail" }] });
		expect(vi.mocked(fillLoginForm)).toHaveBeenCalledOnce();
		expect(vi.mocked(fillLoginForm).mock.calls[0]![1]).toMatchObject({ item: "a", submit: false, viewable: true });
		expect(fills.state("7")).toBeUndefined();
	});

	it("a single account needs no pick; no saved login means no card", async () => {
		candidates = candidates.slice(0, 1);
		answer = async () => ({ kind: "approved" });
		expect((await fills.request(session)).outcome).toBe("filled");
		expect(asked[0]!.vault?.choices).toBeUndefined();
		asked.length = 0;
		candidates = [];
		expect(await fills.request(session)).toEqual({ outcome: "none", text: "No saved login for app.example.com." });
		expect(asked).toEqual([]);
	});

	it("shows that it waits for the owner while the card is up", async () => {
		let release!: (a: LiveAnswer) => void;
		answer = () => new Promise((resolve) => (release = resolve));
		const pending = fills.request(session);
		await vi.waitFor(() => expect(fills.state("7")).toBe("approval"));
		expect(changes).toBeGreaterThan(0);
		expect((await fills.request(session)).text).toMatch(/already waiting/);
		release({ kind: "approved", choice: "0" });
		expect((await pending).outcome).toBe("filled");
		expect(fills.state("7")).toBeUndefined();
	});

	it("start acks at once and the end result is shown for a while; a request that ends at once answers with that outcome", async () => {
		vi.useFakeTimers();
		try {
			let release!: (a: LiveAnswer) => void;
			answer = () => new Promise((resolve) => (release = resolve));
			expect(fills.start(session)).toMatchObject({ outcome: "asked" });
			await vi.waitFor(() => expect(fills.state("7")).toBe("approval"));
			expect(fills.start(session).text).toMatch(/already waiting/);
			release({ kind: "approved", choice: "0" });
			await vi.waitFor(() => expect(fills.result("7")?.outcome).toBe("filled"));
			expect(fills.state("7")).toBeUndefined();
			await vi.advanceTimersByTimeAsync(10_001);
			expect(fills.result("7")).toBeUndefined();
			unlocked = false;
			expect(fills.start(session)).toMatchObject({ outcome: "locked" });
		} finally {
			vi.useRealTimers();
		}
	});

	it("a denial fills nothing and pauses further requests for a few seconds", async () => {
		answer = async () => ({ kind: "denied" });
		expect(await fills.request(session)).toMatchObject({ outcome: "denied", text: "You denied the fill." });
		expect(vi.mocked(fillLoginForm)).not.toHaveBeenCalled();
		asked.length = 0;
		expect((await fills.request(session)).outcome).toBe("denied");
		expect(asked).toEqual([]);
		now += 5_001;
		answer = async () => ({ kind: "approved", choice: "0" });
		expect((await fills.request(session)).outcome).toBe("filled");
	});

	it("an unanswered card expires; a withdrawn one (the browser went away) says so; neither fills", async () => {
		answer = async () => ({ kind: "expired" });
		expect((await fills.request(session)).outcome).toBe("expired");
		answer = async () => ({ kind: "withdrawn" });
		expect((await fills.request(session)).outcome).toBe("refused");
		expect(vi.mocked(fillLoginForm)).not.toHaveBeenCalled();
	});

	it("a pick that is not one of the candidates fills nothing", async () => {
		answer = async () => ({ kind: "approved", choice: "9" });
		expect(await fills.request(session)).toEqual({ outcome: "refused", text: "No saved login was picked." });
		expect(vi.mocked(fillLoginForm)).not.toHaveBeenCalled();
	});

	it("is refused, without a card, while the vault is off or locked", async () => {
		unlocked = false;
		expect((await fills.request(session)).outcome).toBe("locked");
		on = false;
		expect((await fills.request(session)).outcome).toBe("refused");
		expect(fills.unavailable(session)).toMatch(/vault is off/);
		expect(asked).toEqual([]);
	});

	it("is on for web pages (an http page gets a card that says so) and off for anything else", () => {
		on = true;
		expect(fills.unavailable(session)).toBeUndefined();
		expect(fills.unavailable({ origin: () => "http://grafana.lan" })).toBeUndefined();
		expect(fills.unavailable({ origin: () => "about:blank" })).toMatch(/web pages/);
	});

	it("an http page: the card clearly says it is not encrypted, and the approval of that card is what lets the fill type into it", async () => {
		vi.mocked(locateLoginForm).mockImplementation(async () => form("http://grafana.lan:3000"));
		const result = await fills.request({ ...session, origin: () => "http://grafana.lan:3000" } as unknown as OwnerFillSession);
		expect(result.outcome).toBe("filled");
		expect(asked[0]!.vault?.text).toMatch(/grafana\.lan:3000 is NOT ENCRYPTED \(plain http\)/);
		expect(vi.mocked(fillLoginForm).mock.calls[0]![1]).toMatchObject({ approvedPlainHttp: "http://grafana.lan:3000" });
		// an https page's card carries no such warning
		asked.length = 0;
		now += 60_000;
		vi.mocked(locateLoginForm).mockImplementation(async () => form("https://app.example.com"));
		await fills.request(session);
		expect(asked[0]!.vault?.text).not.toMatch(/ENCRYPTED/);
	});

	it("a page that asks only for the code, within two minutes of the approval, is filled without a second card", async () => {
		answer = async () => ({ kind: "approved", choice: "0" });
		await fills.request(session);
		expect(asked).toHaveLength(1);
		vi.mocked(locateLoginForm).mockImplementation(async (o) => (o.codeOnly ? form("https://app.example.com", true) : Promise.reject(new BrowserRefusal("no password field found on the page"))));
		vi.mocked(fillLoginForm).mockImplementation(async () => ({ text: "x", origin: "https://app.example.com", filled: ["one-time code"] }));
		now += 60_000;
		expect(await fills.request(session)).toEqual({ outcome: "filled", text: "Filled code for app.example.com." });
		expect(asked).toHaveLength(1);
		expect(vi.mocked(fillLoginForm).mock.calls.at(-1)![1]).toMatchObject({ item: "b" });
		// the approval is used up: the next code page asks again
		await fills.request(session);
		expect(asked).toHaveLength(2);
	});

	it("the continuation expires after two minutes, and never carries to another site", async () => {
		await fills.request(session);
		vi.mocked(locateLoginForm).mockImplementation(async (o) => (o.codeOnly ? form("https://app.example.com", true) : Promise.reject(new BrowserRefusal("no password field"))));
		now += 121_000;
		await fills.request(session);
		expect(asked).toHaveLength(2);
		await fills.request(session);
		expect(asked).toHaveLength(2 + 1);
	});

	it("a code-only page offers only logins that have a TOTP", async () => {
		vi.mocked(locateLoginForm).mockImplementation(async (o) => (o.codeOnly ? form("https://app.example.com", true) : Promise.reject(new BrowserRefusal("no password field"))));
		await fills.request(session);
		expect(asked[0]!.vault?.items).toEqual(["Exact@mail"]);
		expect(asked[0]!.browser).toMatchObject({ action: "fill_totp" });
	});

	it("tells the agent once, without values or item names, what the owner did", async () => {
		await fills.request(session);
		const notices = fills.takeNotices("7");
		expect(notices).toEqual(["The owner filled username + password into app.example.com from the vault; the values are not shown to you."]);
		expect(fills.takeNotices("7")).toEqual([]);
		const everything = JSON.stringify({ notices, asked, calls: vi.mocked(fillLoginForm).mock.calls.map((c) => c[1].item) });
		for (const secret of [PASSWORD, TOTP_SECRET]) expect(everything).not.toContain(secret);
		expect(notices.join(" ")).not.toMatch(/Parent|Exact|@mail/);
	});

	it("never echoes a protocol error: a form that cannot be found says so in fixed words", async () => {
		// The agent's text tells it to "pass the password field's ref from a fresh snapshot": the owner hears it in their own words.
		vi.mocked(locateLoginForm).mockImplementation(async () => Promise.reject(new BrowserRefusal("no password field found on the page (pass the password field's ref from a fresh snapshot)")));
		expect(await fills.request(session)).toEqual({ outcome: "refused", text: "No login form found on this page. Click into the sign-in form, then try again." });
		vi.mocked(locateLoginForm).mockImplementation(async () => Promise.reject(new Error(`CDP said the password is ${PASSWORD}`)));
		const result = await fills.request(session);
		expect(result.text).toBe("Could not fill the saved login safely.");
	});

	it("names the site a form is framed in when it is not the page's own", async () => {
		vi.mocked(locateLoginForm).mockImplementation(async () => form("https://accounts.google.com"));
		await fills.request(session);
		expect(asked[0]!.vault?.text).toContain("into accounts.google.com, inside app.example.com");
	});

	it("ending the browser withdraws a pending card", async () => {
		let signal: AbortSignal | undefined;
		vi.mocked(locateLoginForm).mockImplementation(async () => form("https://app.example.com"));
		const prompts = { ask: (_spec: LivePromptSpec, s?: AbortSignal) => new Promise<LiveAnswer>((resolve) => ((signal = s), s?.addEventListener("abort", () => resolve({ kind: "withdrawn" })))) };
		const own = new OwnerFills({ deps: () => ({ vault: { unlocked: true, loginCandidates: async () => candidates, login: async () => Promise.reject(new Error("unused")), mask: { add: () => undefined } }, prompts }) as never, onChange: () => undefined });
		const pending = own.request(session);
		await vi.waitFor(() => expect(own.state("7")).toBe("approval"));
		own.end("7");
		expect(signal?.aborted).toBe(true);
		expect((await pending).outcome).toBe("refused");
	});
});

describe("the vault fence of a fill", () => {
	const keeper = () => {
		const paused: string[] = [];
		const fence = new FenceKeeper({ onChange: () => undefined });
		fence.onPause(() => paused.push("pause"));
		return { fence, paused };
	};
	const URL1 = "https://a.test/login";

	it("an agent's fill pauses the live view; the owner's own fill does not, but still fences the agent", () => {
		const a = keeper();
		a.fence.arm("T", "L", URL1, false);
		expect(a.paused).toEqual(["pause"]);
		expect(a.fence.paused).toBe(true);
		const o = keeper();
		o.fence.arm("T", "L", URL1, true);
		expect(o.paused).toEqual([]);
		expect(o.fence.paused).toBe(false);
		expect(o.fence.covers("T", "L")).toBe(true);
		o.fence.close();
		a.fence.close();
	});

	it("the agent then filling the same document ends the owner's view; navigating ends the fence", () => {
		const { fence, paused } = keeper();
		fence.arm("T", "L", URL1, true);
		fence.arm("T", "L", URL1, false);
		expect(paused).toEqual(["pause"]);
		expect(fence.paused).toBe(true);
		fence.navigated("T", "L2", URL1);
		expect(fence.current).toBeUndefined();
		expect(fence.paused).toBe(false);
		fence.close();
	});

	it("is kept per tab: filling tab B does not drop tab A's fence, and closing B leaves A", () => {
		const { fence } = keeper();
		fence.arm("A", "LA", URL1, true);
		fence.arm("B", "LB", "https://b.test/", true);
		expect(fence.covers("A", "LA")).toBe(true);
		expect(fence.covers("B", "LB")).toBe(true);
		fence.closed("B");
		expect(fence.covers("A", "LA")).toBe(true);
		expect(fence.covers("B", "LB")).toBe(false);
		fence.close();
	});

	it("stands until a top-level navigation or a URL change (nothing else ends it), and an unknown document counts as covered", () => {
		const { fence } = keeper();
		fence.arm("T", "L", URL1, false);
		// same document, same URL (e.g. page script emptied the inputs): still fenced
		fence.navigated("T", "L", URL1);
		expect(fence.covers("T", "L")).toBe(true);
		expect(fence.covers("T", undefined)).toBe(true);
		expect(fence.covers("T", "other")).toBe(false);
		fence.navigated("T", "L", "https://a.test/app");
		expect(fence.covers("T", "L")).toBe(false);
		fence.close();
	});
});
