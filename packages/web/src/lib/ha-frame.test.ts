import { describe, expect, it } from "vitest";
import { createHaFrame, HA_FULL_SCREEN_STORAGE_KEY } from "./ha-frame.ts";

type Message = { type: string; [key: string]: unknown };

/** A stand-in frame: `say` delivers what Home Assistant (or `source`) posts, `posted` is what the app sent up. */
function frame(stored?: string, framed = true) {
	const posted: Message[] = [];
	const style = new Map<string, string>();
	const storage = new Map<string, string>(stored === undefined ? [] : [[HA_FULL_SCREEN_STORAGE_KEY, stored]]);
	const handlers = new Set<(e: MessageEvent) => void>();
	const parent = { postMessage: (m: Message) => void posted.push(m) };
	const win = {
		parent: parent as unknown,
		addEventListener: (_type: string, fn: unknown) => void handlers.add(fn as (e: MessageEvent) => void),
		removeEventListener: (_type: string, fn: unknown) => void handlers.delete(fn as (e: MessageEvent) => void),
	};
	if (!framed) win.parent = win;
	const ha = createHaFrame({
		win: win as never,
		root: { style: { setProperty: (k: string, v: string | null) => void style.set(k, v ?? ""), removeProperty: (k: string) => (style.delete(k), "") } },
		storage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => void storage.set(k, v) },
	});
	const chats: string[] = [];
	const attach = () => ha.attach((id) => chats.push(id));
	const say = (data: unknown, source: unknown = parent) => {
		for (const fn of handlers) fn({ data, source } as MessageEvent);
	};
	const properties = (over: Record<string, unknown> = {}) => say({ type: "home-assistant/properties", narrow: false, route: { prefix: "/ab_jeffi", path: "" }, safeAreaInsets: {}, ...over });
	const sent = () => posted.splice(0).map((m) => (m.type === "home-assistant/subscribe-properties" ? `subscribe kiosk=${String(m.kioskMode)}` : m.type.replace("home-assistant/", "")));
	return { ha, posted, style, storage, chats, attach, say, properties, sent, handlers };
}

describe("Home Assistant's app panel", () => {
	it("is inside only after the parent frame answered", () => {
		const f = frame();
		f.attach();
		expect(f.posted[0]).toEqual({ type: "home-assistant/subscribe-properties", kioskMode: true, handleSafeArea: true });
		expect(f.ha.inside()).toBe(false);
		f.say({ type: "home-assistant/properties" }, {});
		f.say("home-assistant/properties");
		f.say(null);
		expect(f.ha.inside()).toBe(false);
		f.properties();
		expect(f.ha.inside()).toBe(true);
	});

	it("does nothing when the app is not framed", () => {
		const f = frame(undefined, false);
		f.attach();
		expect(f.posted).toEqual([]);
		expect(f.handlers.size).toBe(0);
	});

	it("gives full screen back when the chat screen goes", () => {
		const f = frame();
		const detach = f.attach();
		f.properties({ safeAreaInsets: { bottom: "20px" } });
		f.sent();
		detach();
		expect(f.sent()).toEqual(["unsubscribe-properties"]);
		expect(f.ha.inside()).toBe(false);
		expect(f.style.size).toBe(0);
		expect(f.handlers.size).toBe(0);
	});

	it("leaves full screen by unsubscribing first, and keeps the choice on the device", () => {
		const f = frame();
		f.attach();
		f.sent();
		f.ha.setFullScreen(false);
		expect(f.sent()).toEqual(["unsubscribe-properties", "subscribe kiosk=false"]);
		expect(f.storage.get(HA_FULL_SCREEN_STORAGE_KEY)).toBe("off");
		f.ha.setFullScreen(true);
		expect(f.sent()).toEqual(["unsubscribe-properties", "subscribe kiosk=true"]);
		const again = frame("off");
		again.attach();
		expect(again.sent()).toEqual(["subscribe kiosk=false"]);
	});

	it("applies only plain lengths as insets", () => {
		const f = frame();
		f.attach();
		f.properties({ safeAreaInsets: { top: "47px", right: "url(x)", bottom: "1.5rem", left: "" } });
		expect(Object.fromEntries(f.style)).toEqual({ "--safe-top": "47px", "--safe-bottom": "1.5rem" });
		f.properties({ safeAreaInsets: { top: 47, bottom: "0; color: red" } });
		expect(f.style.size).toBe(0);
	});

	it("takes an Android inset with all its decimals", () => {
		const f = frame();
		f.attach();
		f.properties({ safeAreaInsets: { top: "48.761906px" } });
		expect(f.style.get("--safe-top")).toBe("48.761906px");
	});

	it("releases a full screen left on, only when framed", () => {
		const f = frame();
		f.ha.release();
		expect(f.sent()).toEqual(["unsubscribe-properties"]);
		const alone = frame(undefined, false);
		alone.ha.release();
		expect(alone.posted).toEqual([]);
	});

	it("leaves the top to Home Assistant's header when it shows one (narrow, no full screen)", () => {
		const f = frame();
		f.attach();
		f.properties({ narrow: true, safeAreaInsets: { top: "47px" } });
		expect(f.style.get("--safe-top")).toBe("47px");
		f.ha.setFullScreen(false);
		expect(f.style.get("--safe-top")).toBe("0px");
		f.properties({ narrow: false, safeAreaInsets: { top: "47px" } });
		expect(f.style.get("--safe-top")).toBe("47px");
	});

	it("opens the chat the address names once, puts the address back, and opens it again on the next visit", () => {
		const f = frame();
		f.attach();
		f.sent();
		const at = (path: string) => f.properties({ route: { prefix: "/ab_jeffi", path } });
		at("/chat/12");
		expect(f.chats).toEqual(["12"]);
		expect(f.posted).toEqual([{ type: "home-assistant/navigate", path: "/ab_jeffi", options: { replace: true } }]);
		at("/chat/12"); // a resize before Home Assistant moved: no loop
		expect(f.chats).toEqual(["12"]);
		expect(f.posted).toHaveLength(1);
		at("");
		at("/chat/12");
		expect(f.chats).toEqual(["12", "12"]);
	});

	it("ignores any other path, and never navigates to another site", () => {
		const f = frame();
		f.attach();
		f.sent();
		for (const path of ["/chat/", "/chat/1/2", "/chat/<img>", "/settings", 12]) f.properties({ route: { prefix: "/a", path } });
		expect(f.chats).toEqual([]);
		f.properties({ route: { prefix: "//evil.example", path: "/chat/3" } });
		expect(f.chats).toEqual(["3"]);
		expect(f.posted).toEqual([]);
	});

	it("asks Home Assistant for its menu", () => {
		const f = frame();
		f.attach();
		f.sent();
		f.ha.toggleMenu();
		expect(f.sent()).toEqual(["toggle-menu"]);
	});
});
