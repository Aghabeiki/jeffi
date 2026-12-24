import type { BrowserCaps, BrowserValues, GeneralValues, NotifyValues } from "@jeffi/shared/protocol";
import type { ServerFrame } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { initialState, reduce } from "../../state/store.ts";
import {
	browserDirty, browserDraft, browserProblems, browserValues, capsNote, generalDirty, generalDraft, generalProblems, generalValues, notifyDirty, notifyDraft, notifyProblems, notifyValues, wholeNumber,
} from "./owner-lib.ts";

const general: GeneralValues = { name: "jeffi", maxTurns: 60, approvalTimeoutMinutes: 30, subagentsMaxConcurrent: 3, compactIdle: false, compactIdlePercent: 50, compactIdleMinutes: 90 };
const browser: BrowserValues = { enabled: false, maxSessions: 2, idleMinutes: 10, maxLifetimeMinutes: 120, allowUnattended: false, viewport: { width: 1280, height: 800 }, downloadMaxMB: 50, mode: "local", remote: { host: "", port: 2224, user: "gatekeeper", hostKey: "" } };
const caps: BrowserCaps = { maxSessions: 2, maxLifetimeMinutes: 120, source: "gatekeeper-defaults" };
const notify: NotifyValues = { outboundFormat: "json", heartbeatIntervalSeconds: 60 };

describe("General", () => {
	it("round-trips and finds problems field by field", () => {
		const d = generalDraft(general);
		expect(generalProblems(d)).toEqual({});
		expect(generalDirty(general, d)).toBe(false);
		expect(generalValues({ ...d, name: "  lab  ", maxTurns: "25" })).toEqual({ ...general, name: "lab", maxTurns: 25 });
		expect(generalDirty(general, { ...d, maxTurns: "25" })).toBe(true);
		expect(Object.keys(generalProblems({ ...d, name: " ", maxTurns: "0", approvalTimeoutMinutes: "x", subagentsMaxConcurrent: "33" })).sort()).toEqual(["approvalTimeoutMinutes", "maxTurns", "name", "subagentsMaxConcurrent"]);
		expect(wholeNumber("12")).toBe(12);
		expect(wholeNumber("1.5")).toBeUndefined();
		expect(wholeNumber("")).toBeUndefined();
	});

	it("edits idle compaction: on or off, from how full and after how long", () => {
		const d = generalDraft(general);
		const changed = { ...d, compactIdle: true, compactIdlePercent: "10", compactIdleMinutes: "10080" };
		expect(generalValues(changed)).toEqual({ ...general, compactIdle: true, compactIdlePercent: 10, compactIdleMinutes: 10_080 });
		expect(generalDirty(general, { ...d, compactIdle: !d.compactIdle })).toBe(true);
		expect(generalDirty(general, { ...d, compactIdleMinutes: "91" })).toBe(true);
		expect(generalProblems({ ...d, compactIdlePercent: "90", compactIdleMinutes: "5" })).toEqual({});
		expect(generalProblems({ ...d, compactIdlePercent: "9", compactIdleMinutes: "4" })).toEqual({
			compactIdlePercent: "At least % full: a whole number from 10 to 90",
			compactIdleMinutes: "Minutes idle: a whole number from 5 to 10080",
		});
		expect(Object.keys(generalProblems({ ...d, compactIdlePercent: "91", compactIdleMinutes: "10081" }))).toEqual(["compactIdlePercent", "compactIdleMinutes"]);
	});
});

describe("Browser", () => {
	it("keeps values within the caps and builds the values", () => {
		const d = browserDraft(browser);
		expect(browserProblems(d, caps)).toEqual({});
		expect(browserDirty(browser, d)).toBe(false);
		expect(Object.keys(browserProblems({ ...d, maxSessions: "3", maxLifetimeMinutes: "121", idleMinutes: "0", width: "10", height: "99999", downloadMaxMB: "0" }, caps)).sort()).toEqual(["downloadMaxMB", "height", "idleMinutes", "maxLifetimeMinutes", "maxSessions", "width"]);
		expect(browserValues({ ...d, enabled: true, width: "800", height: "600" })).toEqual({ ...browser, enabled: true, viewport: { width: 800, height: 600 } });
		expect(browserDirty(browser, { ...d, enabled: true })).toBe(true);
	});
	it("says where the limits come from", () => {
		expect(capsNote({ caps, backend: "gatekeeper" })).toMatch(/gatekeeper is running.*2 browsers.*120 minutes/);
		expect(capsNote({ caps, backend: "direct" })).toMatch(/No gatekeeper is running/);
		expect(capsNote({ caps, backend: "remote" })).toMatch(/remote gatekeeper over SSH/);
	});
	it("checks the remote gatekeeper only in remote mode and drops the host key comment", () => {
		const d = browserDraft(browser);
		expect(browserProblems({ ...d, remotePort: "0", remoteHostKey: "nope" }, caps)).toEqual({});
		const remote = { ...d, mode: "remote" as const };
		expect(browserProblems(remote, caps)).toEqual({});
		expect(Object.keys(browserProblems({ ...remote, enabled: true }, caps)).sort()).toEqual(["remoteHost", "remoteHostKey"]);
		expect(Object.keys(browserProblems({ ...remote, remoteHost: "-oProxy", remotePort: "70000", remoteUser: "9x", remoteHostKey: "ssh-dss AAAA" }, caps)).sort()).toEqual(["remoteHost", "remoteHostKey", "remotePort", "remoteUser"]);
		const filled = { ...remote, enabled: true, remoteHost: " browser-host.local ", remotePort: "2224", remoteHostKey: "ssh-ed25519 AAAAC3Nza+/= root@gk" };
		expect(browserProblems(filled, caps)).toEqual({});
		const values = browserValues(filled);
		expect(values).toMatchObject({ mode: "remote", remote: { host: "browser-host.local", port: 2224, user: "gatekeeper", hostKey: "ssh-ed25519 AAAAC3Nza+/=" } });
		expect(browserDirty(values, browserDraft(values))).toBe(false);
		expect(browserDirty(values, filled)).toBe(false);
		expect(browserDirty(browser, remote)).toBe(true);
	});
});

describe("Notifications", () => {
	it("checks the URLs, the interval and the token, and never keeps the token in the saved values", () => {
		const d = notifyDraft(notify);
		expect(notifyProblems(d)).toEqual({});
		expect(notifyDirty(notify, d)).toBe(false);
		expect(Object.keys(notifyProblems({ ...d, outboundUrl: "ftp://x", heartbeatUrl: "nope", heartbeatIntervalSeconds: "1", token: "short" })).sort()).toEqual(["heartbeatIntervalSeconds", "heartbeatUrl", "outboundUrl", "token"]);
		expect(notifyProblems({ ...d, token: "token-0123456789" }).outboundUrl).toMatch(/URL/);
		expect(notifyValues({ ...d, outboundUrl: " https://ntfy.sh/t ", outboundFormat: "ntfy", token: "secret-token-1" })).toEqual({ outboundFormat: "ntfy", heartbeatIntervalSeconds: 60, outboundUrl: "https://ntfy.sh/t" });
		expect(notifyDirty(notify, { ...d, token: "secret-token-1" })).toBe(true);
		expect(notifyDirty(notify, { ...d, clearToken: true })).toBe(true);
	});
});

describe("store", () => {
	it("adopts each view and drops an older one arriving late; one screen is open at a time", () => {
		let s = initialState();
		s = reduce(s, { type: "frame", frame: { type: "settings_view", view: { section: "general", revision: 2, values: general, defaults: general } } as unknown as ServerFrame });
		s = reduce(s, { type: "frame", frame: { type: "settings_view", view: { section: "general", revision: 1, values: { ...general, name: "old" }, defaults: general } } as unknown as ServerFrame });
		expect(s.settingsViews.general?.values).toEqual(general);
		s = reduce(s, { type: "settings_open", section: "search" });
		expect(s.settings?.section).toBe("search");
		s = reduce(s, { type: "settings_open", section: null });
		expect(s.settings).toEqual({ section: null });
		s = reduce(s, { type: "settings_close" });
		expect(s.settings).toBeUndefined();
	});
});
