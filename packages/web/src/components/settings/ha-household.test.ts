import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockServer } from "../../mock/server.ts";
import { Controller } from "../../state/controller.ts";
import type { HouseholdUserRecord } from "@jeffi/shared/protocol";
import { ASSIST_TOKEN_MIN, generateAssistToken, haDirty, haDraft, haProblem, haSecrets, haValues, type HaView, householdDirty, householdDraft, householdProblem, householdValues, type HouseholdView, isSoleAdmin, patchUserDraft, roomsHint, userOf } from "./ha-household-lib.ts";

async function settle<T>(p: Promise<T>): Promise<T> {
	await vi.advanceTimersByTimeAsync(200);
	return p;
}

describe("Home Assistant and Household against the in-browser mock", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	async function open() {
		const ctl = new Controller({ createSocket: () => new MockServer({}).connect() });
		ctl.start();
		ctl.settingsOpen("ha");
		await settle(Promise.resolve());
		await settle(ctl.loadSettings("household"));
		return ctl;
	}

	it("seeds a connected home and saves mode, Assist and secrets", async () => {
		const ctl = await open();
		const ha = () => ctl.state.settingsViews.ha as HaView | undefined as HaView;
		expect(ha().meta).toMatchObject({ connected: true, source: "supervisor", haVersion: "2026.12.1", locationName: "Maple Home", entityCount: 148, areaCount: 6 });
		expect(ha().meta!.areas).toHaveLength(6);
		const d = haDraft(ha());
		expect(haDirty(ha(), d)).toBe(false);
		d.assistEnabled = true;
		d.assistToken = generateAssistToken();
		expect(d.assistToken).toMatch(/^[0-9a-f]{64}$/);
		expect(haDirty(ha(), d)).toBe(true);
		expect(await settle(ctl.saveSettings("ha", ha().revision, { values: haValues(d), secrets: haSecrets(d) }))).toMatchObject({ ok: true });
		expect(ha().values.assistEnabled).toBe(true);
		expect(ha().meta!.hasAssistToken).toBe(true);
		const ext = { ...haDraft(ha()), mode: "external" as const, url: "http://ha.local:8123" };
		expect(haProblem(ha(), ext)).toMatch(/token/);
		expect(await settle(ctl.saveSettings("ha", ha().revision, { values: haValues(ext) }))).toMatchObject({ ok: false });
		ext.token = "long-lived-token";
		expect(haProblem(ha(), ext)).toBeUndefined();
		expect(await settle(ctl.saveSettings("ha", ha().revision, { values: haValues(ext), secrets: haSecrets(ext) }))).toMatchObject({ ok: true });
		expect(ha().meta).toMatchObject({ source: "external", hasToken: true });
		const off = { ...haDraft(ha()), mode: "off" as const };
		await settle(ctl.saveSettings("ha", ha().revision, { values: haValues(off) }));
		expect(ha().meta).toMatchObject({ connected: false, source: "none" });
		ctl.stop();
	});

	it("edits people, keeps one active admin and saves the default rooms", async () => {
		const ctl = await open();
		const hh = () => ctl.state.settingsViews.household as HouseholdView | undefined as HouseholdView;
		expect(hh().meta!.users.map((u) => u.role)).toEqual(["admin", "member", "restricted"]);
		const d = householdDraft(hh());
		expect(isSoleAdmin(hh(), d, 1)).toBe(true);
		expect(isSoleAdmin(hh(), d, 2)).toBe(false);
		d.users[1]!.disabled = true;
		expect(householdProblem(hh(), d)).toMatch(/admin/);
		expect(await settle(ctl.saveSettings("household", hh().revision, { values: householdValues(hh(), d) }))).toMatchObject({ ok: false });
		d.users[1]!.disabled = false;
		d.users[2]!.canLocks = true;
		d.users[2]!.allowedAreas = ["bedroom"];
		d.users[2]!.allowedDomains = ["light", "climate"];
		d.users[3]!.notifyTarget = "mobile_app_robin_iphone";
		d.defaultMemberAreas = ["garden"];
		expect(householdDirty(hh(), d)).toBe(true);
		expect(householdValues(hh(), d).users).toHaveLength(2);
		expect(await settle(ctl.saveSettings("household", hh().revision, { values: householdValues(hh(), d) }))).toMatchObject({ ok: true });
		expect(hh().values.defaultMemberAreas).toEqual(["garden"]);
		expect(hh().meta!.users[1]).toMatchObject({ canLocks: true, allowedAreas: ["bedroom"], allowedDomains: ["light", "climate"] });
		expect(householdDirty(hh(), householdDraft(hh()))).toBe(false);
		ctl.stop();
	});

	it("a failed settings load resolves with the refusal (never rejects), and concurrent loads share one request", async () => {
		const ctl = new Controller({ createSocket: () => new MockServer({}).connect() });
		ctl.start();
		await settle(Promise.resolve());
		const request = vi.spyOn(ctl.client, "request");
		const [a, b] = [ctl.loadSettings("household"), ctl.loadSettings("household")];
		expect(a).toBe(b);
		await settle(a);
		expect(request).toHaveBeenCalledTimes(1);
		request.mockRejectedValueOnce(new Error("socket closed"));
		expect(await settle(ctl.loadSettings("household"))).toEqual({ ok: false, error: "socket closed" });
		request.mockResolvedValueOnce({ ok: false, error: "not allowed" });
		expect(await settle(ctl.loadSettings("ha"))).toEqual({ ok: false, error: "not allowed" });
		ctl.stop();
	});
});

const person = (userId: number, role: HouseholdUserRecord["role"], extra: Partial<HouseholdUserRecord> = {}): HouseholdUserRecord =>
	({ userId, username: `u${userId}`, displayName: `U${userId}`, role, allowedAreas: [], allowedDomains: [], canLocks: false, canAutomations: false, disabled: false, ...extra }) as HouseholdUserRecord;
const household = (users: HouseholdUserRecord[]): HouseholdView => ({ revision: 1, values: { defaultMemberAreas: [] }, meta: { users, areas: [] } }) as unknown as HouseholdView;

describe("Household draft with people who appear while it is dirty", () => {
	it("patches a newly signed-in person from their saved record instead of storing a partial row", () => {
		const before = household([person(1, "admin"), person(2, "member")]);
		const d = patchUserDraft(before, householdDraft(before), 2, { canLocks: true });
		expect(householdDirty(before, d)).toBe(true);
		// A third person signs in for the first time while the edit above is unsaved.
		const after = household([...before.meta!.users, person(3, "restricted", { allowedAreas: ["hall"] })]);
		expect(d.users[3]).toBeUndefined();
		expect(userOf(after, d, 3)).toMatchObject({ role: "restricted", allowedAreas: ["hall"], allowedDomains: [], disabled: false });
		const next = patchUserDraft(after, d, 3, { allowedAreas: ["hall", "kitchen"] });
		expect(next.users[3]).toEqual({ role: "restricted", allowedAreas: ["hall", "kitchen"], allowedDomains: [], canLocks: false, canAutomations: false, notifyTarget: "", disabled: false });
		expect(next.users[2]!.canLocks).toBe(true);
		expect(() => householdDirty(after, next)).not.toThrow();
		expect(householdValues(after, next).users?.map((u) => u.userId)).toEqual([2, 3]);
		expect(patchUserDraft(after, next, 99, { canLocks: true })).toBe(next);
	});

	it("judges the last-admin rule on people missing from the draft by their saved role", () => {
		const before = household([person(1, "admin")]);
		const d = householdDraft(before);
		const after = household([person(1, "admin"), person(2, "admin")]);
		const demoted = patchUserDraft(after, d, 1, { role: "member" });
		expect(householdProblem(after, demoted)).toBeUndefined();
		expect(isSoleAdmin(after, demoted, 2)).toBe(true);
		expect(householdProblem(after, patchUserDraft(after, demoted, 2, { disabled: true }))).toMatch(/admin/);
	});

	it("compares room and domain lists null-safely", () => {
		const v = household([person(1, "admin"), person(2, "member", { allowedAreas: ["hall"] })]);
		const d = householdDraft(v);
		const holey = { ...d, users: { ...d.users, 2: { ...d.users[2]!, allowedAreas: undefined as unknown as string[], allowedDomains: undefined as unknown as string[] } } };
		expect(() => householdDirty(v, holey)).not.toThrow();
		expect(householdDirty(v, holey)).toBe(true);
	});

	it("explains an empty room list the way the Guard reads it", () => {
		expect(roomsHint("restricted")).toMatch(/empty means no rooms/);
		expect(roomsHint("member")).toMatch(/all rooms/);
	});
});

describe("Integration token check", () => {
	const ha = (hasAssistToken: boolean, mode: "auto" | "off" = "auto"): HaView => ({ revision: 1, values: { mode, url: "", assistEnabled: false, satelliteMode: "room" }, meta: { hasAssistToken } }) as unknown as HaView;
	it("needs a saved or typed token of at least 24 characters when Assist is on", () => {
		const off = haDraft(ha(false));
		expect(haProblem(ha(false), off)).toBeUndefined();
		const on = { ...off, assistEnabled: true };
		expect(haProblem(ha(false), on)).toMatch(/Assist needs the integration token/);
		expect(haProblem(ha(true), on)).toBeUndefined();
		expect(haProblem(ha(true), { ...on, assistToken: "short" })).toMatch(new RegExp(`${ASSIST_TOKEN_MIN} characters`));
		expect(haProblem(ha(false), { ...on, assistToken: "x".repeat(ASSIST_TOKEN_MIN) })).toBeUndefined();
		expect(haProblem(ha(false), { ...on, assistToken: generateAssistToken() })).toBeUndefined();
	});

	it("is checked and sent with Assist off, because the integration uses it too; with Home Assistant off it is neither", () => {
		const view = ha(false);
		const draft = haDraft(view);
		expect(haProblem(view, { ...draft, assistToken: "short" })).toMatch(new RegExp(`${ASSIST_TOKEN_MIN} characters`));
		const typed = generateAssistToken();
		expect(haProblem(view, { ...draft, assistToken: typed })).toBeUndefined();
		expect(haSecrets({ ...draft, assistToken: typed })).toEqual({ assistToken: typed });
		const off = { ...draft, mode: "off" as const, assistToken: "short" };
		expect(haProblem(ha(false, "off"), off)).toBeUndefined();
		expect(haSecrets(off)).toEqual({});
	});
});
