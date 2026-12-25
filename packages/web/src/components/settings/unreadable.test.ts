import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ControllerContext } from "../../hooks.ts";
import { MockServer } from "../../mock/server.ts";
import { Controller } from "../../state/controller.ts";
import { applyFrame, initialState, unreadableSettings } from "../../state/store.ts";
import { UnreadableNotice } from "./Unreadable.tsx";
import { banners, lossText, pageOf, savable } from "./unreadable-lib.ts";

/** The notices of one page, with what the server sent: the list, and a section's view. */
function notices(page: "observability" | "policy", sections: string[], views: { section: "observability" | "diagnostics" | "policy"; secrets?: Record<string, { set: boolean }> }[]): string {
	const ctl = new Controller({ createSocket: () => new MockServer({}).connect() });
	const meta = { unreadable: sections.map((section) => ({ section, reason: "bad" })) };
	ctl.store.dispatch({ type: "frame", frame: { type: "settings_view", view: { section: "general", revision: 0, values: { name: "Jeffi" }, meta } } });
	for (const view of views) ctl.store.dispatch({ type: "frame", frame: { type: "settings_view", view: { revision: 3, values: {}, ...view } } });
	return renderToStaticMarkup(createElement(ControllerContext.Provider, { value: ctl }, createElement(UnreadableNotice, { page })));
}

describe("settings that cannot be read", () => {
	it("lead to the page that can replace them", () => {
		expect(["policy", "instructions", "roles", "diagnostics", "access", "mcp"].map(pageOf)).toEqual(["policy", "prompt", "agents", "observability", "account", "mcp"]);
		expect([savable("policy"), savable("mcp"), savable("models"), savable("access")]).toEqual(["policy", undefined, undefined, undefined]);
	});

	it("are read from the general view, and a new connection forgets them", () => {
		const meta = { unreadable: [{ section: "policy", reason: "bad" }] };
		const listed = applyFrame(initialState(), { type: "settings_view", view: { section: "general", revision: 0, values: { name: "Jeffi" }, meta } });
		expect(unreadableSettings(listed)).toEqual(meta.unreadable);
		const again = applyFrame(listed, { type: "hello", agent: { name: "Jeffi", version: "1", protocol: 1, modelReady: true, vault: "absent" }, hosts: [], conversations: [], rootConversationId: "1", serverTime: 0 });
		expect(unreadableSettings(again)).toEqual([]);
	});

	it("have one banner for the safety rules and one for all others, each page named once", () => {
		const list = (...sections: string[]) => sections.map((section) => ({ section, reason: "" }));
		expect(banners(list("diagnostics", "notify", "policy", "observability", "roles"))).toEqual([
			{ id: "policy", page: "policy", text: "Your safety rules can't be read, so Jeffi asks before every change." },
			{ id: "others", page: "agents", text: "Your saved Sub-agents, Observability and Notifications settings can't be read. Jeffi uses the defaults." },
		]);
		expect(banners(list("notify"))).toEqual([{ id: "others", page: "notify", text: "Your saved Notifications settings can't be read. Jeffi uses the defaults." }]);
		expect(banners([])).toEqual([]);
	});

	it("speak of stored passwords only where saving deletes some", () => {
		const stored = { "vm.token": { set: true } };
		expect(lossText("observability", stored)).toContain("stored passwords and tokens");
		expect(lossText("diagnostics", stored)).toContain("stored passwords and tokens");
		expect(lossText("diagnostics", { token: { set: false } })).toBe("Saving replaces the old values for good.");
		// A search key or an access token stays stored when the defaults are saved.
		expect(lossText("search", { brave: { set: true } })).toBe("Saving replaces the old values for good.");
	});

	it("name their section, say what is lost, and offer a replace that asks first", () => {
		const both = notices("observability", ["observability", "diagnostics"], [{ section: "observability", secrets: { "vm.token": { set: true } } }, { section: "diagnostics" }]);
		expect(both).toContain("The saved Observability settings can&#x27;t be read.</b> Replacing them deletes the old values, and the stored passwords and tokens they used, for good.");
		expect(both).toContain("The saved Diagnostic logs settings can&#x27;t be read.</b> Saving replaces the old values for good.");
		expect(both.match(/Replace with the defaults/g)).toHaveLength(2);
		expect(both).toContain('data-testid="unreadable-replace-diagnostics"');
		expect(notices("policy", ["policy"], [{ section: "policy" }])).toContain("Replace with the rules used now");
	});
});
