import { describe, expect, it } from "vitest";
import { MockServer } from "../../mock/server.ts";
import { Controller } from "../../state/controller.ts";
import { initialState, reduce, type SettingsSectionId } from "../../state/store.ts";
import { isSectionId, SETTINGS_GROUPS, sectionLabel } from "./SettingsDialog.tsx";

const ALL: SettingsSectionId[] = ["general", "models", "prompt", "memory", "agents", "runbooks", "packages", "terminal", "hosts", "mcp", "vault", "policy", "search", "browser", "notify", "observability", "ha", "household", "account", "appearance", "applet_secrets"];

describe("Settings dialog sections", () => {
	it("every section is in exactly one group, in the agreed groups", () => {
		expect(SETTINGS_GROUPS.map((g) => g.label)).toEqual(["Home", "Agent", "Safety", "Homelab", "You"]);
		const ids = SETTINGS_GROUPS.flatMap((g) => g.sections.map((s) => s.id));
		expect([...ids].sort()).toEqual([...ALL].sort());
		expect(sectionLabel("agents")).toBe("Sub-agents");
		expect(isSectionId("policy")).toBe(true);
		expect(isSectionId("nope")).toBe(false);
	});

	it("the reducer keeps one open section; null is the menu; closing forgets the host focus", () => {
		let s = reduce(initialState(), { type: "settings_open", section: null });
		expect(s.settings).toEqual({ section: null });
		s = reduce(s, { type: "settings_open", section: "hosts", focus: "web-1" });
		expect(s).toMatchObject({ settings: { section: "hosts" }, hostsFocus: "web-1" });
		s = reduce(s, { type: "settings_open", section: "policy", focus: "web-1" });
		expect(s.hostsFocus).toBeUndefined();
		expect(reduce(s, { type: "settings_close" }).settings).toBeUndefined();
	});

	it("settingsOpen lands on every section, and settingsClose closes it", () => {
		const ctl = new Controller({ createSocket: () => new MockServer({}).connect() });
		const openers: [() => void, SettingsSectionId][] = [
			[() => ctl.settingsOpen("models"), "models"],
			[() => ctl.settingsOpen("mcp"), "mcp"],
			[() => ctl.settingsOpen("vault"), "vault"],
			[() => ctl.settingsOpen("prompt"), "prompt"],
			[() => ctl.settingsOpen("agents"), "agents"],
			[() => ctl.settingsOpen("runbooks"), "runbooks"],
			[() => ctl.settingsOpen("hosts"), "hosts"],
			[() => ctl.settingsOpen("account"), "account"],
			[() => ctl.settingsOpen("policy"), "policy"],
			[() => ctl.settingsOpen("search"), "search"],
			[() => ctl.settingsOpen("browser"), "browser"],
			[() => ctl.settingsOpen("notify"), "notify"],
			[() => ctl.settingsOpen("general"), "general"],
			[() => ctl.settingsOpen("appearance"), "appearance"],
		];
		for (const [open, section] of openers) {
			open();
			expect(ctl.state.settings?.section).toBe(section);
		}
		ctl.settingsClose();
		expect(ctl.state.settings).toBeUndefined();
		ctl.settingsOpen("hosts", "web-1");
		expect(ctl.state.hostsFocus).toBe("web-1");
		ctl.settingsClose();
		expect(ctl.state.settings).toBeUndefined();
	});
});
