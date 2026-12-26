import type { ConversationSummary, InstructionsValues, PromptSectionView, SettingsView } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { applyFrame, initialState, reduce } from "../../state/store.ts";
import { MockServer } from "../../mock/server.ts";
import { Controller } from "../../state/controller.ts";
import type { InstructionsSettings } from "./prompt-lib.ts";
import { changedRoles, conversationActions, convRowMenu, counter, deleteSummary, instructionsDirty, normalizeInstructions, openByDefault, splitConversations, variantLabel } from "./prompt-lib.ts";

const conv = (id: string, extra: Partial<ConversationSummary> = {}): ConversationSummary => ({ id, kind: "chat", title: id, status: "idle", updatedAt: 0, ...extra });

async function until(check: () => boolean, ms = 3000): Promise<void> {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 10));
	}
}

const VIEW: InstructionsSettings = {
	section: "instructions",
	revision: 1,
	values: { text: "Be brief.", roles: {} },
	meta: {
		max: 8000,
		roles: [
			{ name: "investigator", source: "builtin", enabled: true, defaultEnabled: true },
			{ name: "browser", source: "builtin", enabled: false, defaultEnabled: false },
		],
	},
};

describe("your instructions", () => {
	it("counts characters against the cap", () => {
		expect(counter(12, 8000)).toEqual({ text: "12 / 8,000", over: false, near: false });
		expect(counter(7300, 8000).near).toBe(true);
		expect(counter(8001, 8000)).toMatchObject({ over: true, near: false });
	});

	it("is dirty only when the normalised text or a role switch changed", () => {
		expect(normalizeInstructions("a\r\nb  \n\n")).toBe("a\nb");
		expect(instructionsDirty(VIEW, "Be brief.\n", {})).toBe(false);
		expect(instructionsDirty(VIEW, "Be briefer.", {})).toBe(true);
		expect(instructionsDirty(VIEW, "Be brief.", { browser: false })).toBe(false);
		expect(instructionsDirty(VIEW, "Be brief.", { browser: true })).toBe(true);
		expect(changedRoles(VIEW.meta?.roles, { browser: true, investigator: true })).toEqual({ browser: true });
	});

	it("labels variants and opens short and owner sections", () => {
		expect(variantLabel({ id: "role:dba", label: "dba", kind: "subagent", source: "custom" })).toBe("dba (custom)");
		expect(variantLabel({ id: "main", label: "Main agent", kind: "main" })).toBe("Main agent");
		const s = (origin: PromptSectionView["origin"], len: number): PromptSectionView => ({ key: "k", label: "k", origin, text: "x".repeat(len) });
		expect(openByDefault(s("builtin", 100))).toBe(true);
		expect(openByDefault(s("live", 5000))).toBe(false);
		expect(openByDefault(s("owner", 5000))).toBe(true);
	});

	it("stores settings_view frames and the screen flag", () => {
		let state = applyFrame(initialState(), { type: "settings_view", view: VIEW as unknown as SettingsView<InstructionsValues> });
		expect(state.settingsViews.instructions).toEqual(VIEW);
		state = reduce(state, { type: "settings_open", section: "prompt" });
		expect(state.settings?.section).toBe("prompt");
		expect(reduce(state, { type: "settings_open", section: "prompt" })).toBe(state);
	});

	it("the mock renders the owner section like Jeffi (not for browser by default) and refuses over the cap", async () => {
		const server = new MockServer({});
		const ctl = new Controller({ createSocket: () => server.connect() });
		ctl.start();
		ctl.settingsOpen("prompt"); // the section is loaded when its screen opens
		await until(() => ctl.state.settingsViews.instructions !== undefined);
		const rev = (): number => ctl.state.settingsViews.instructions?.revision ?? 0;
		expect(await ctl.saveSettings("instructions", rev(), { values: { text: "MARK", roles: {} } })).toMatchObject({ ok: true });
		const prompt = async (variant: string): Promise<string> => {
			const r = await ctl.promptGet(variant);
			return r.ok ? r.view.text : "";
		};
		expect(await prompt("main")).toContain("MARK");
		expect(await prompt("role:investigator")).toContain("MARK");
		expect(await prompt("role:browser")).not.toContain("MARK");
		expect(await ctl.saveSettings("instructions", rev(), { values: { text: "x".repeat(8001), roles: {} } })).toMatchObject({ ok: false, error: expect.stringContaining("8000") });
		ctl.stop();
	}, 20_000);
});

describe("delete in the sidebar", () => {
	it("words the outcome of a bulk delete, naming what was left alone", () => {
		expect(deleteSummary({ deleted: ["2", "3"], skipped: [] })).toBe("Deleted 2 conversations.");
		expect(deleteSummary({ deleted: ["2"], skipped: [{ title: "Busy", reason: "Stop the run first: this chat is still running." }] })).toContain("“Busy” (Stop the run first");
		expect(deleteSummary(undefined)).toBe("Deleted 0 conversations.");
	});
});

describe("archive and rename in the sidebar", () => {
	it("splits archived conversations (with their sub-agents) from the main list, newest archive first", () => {
		const list = [conv("1"), conv("2", { archived: true, archivedAt: 5 }), conv("3", { kind: "subagent", parentId: "2", archived: true, archivedAt: 5 }), conv("4", { kind: "chat", archived: true, archivedAt: 9 }), conv("5", { kind: "subagent", parentId: "1" })];
		const { active, archived } = splitConversations(list);
		expect(active.map((c) => c.id)).toEqual(["1", "5"]);
		expect(archived.map((c) => c.id)).toEqual(["4", "2", "3"]);
	});

	it("offers Archive for chats and runs, Restore when archived, nothing but Rename for sub-agents and every primary chat", () => {
		expect(conversationActions(conv("7"), "1")).toEqual({ rename: true, archive: true, restore: false, remove: true });
		expect(conversationActions(conv("1"), "1")).toEqual({ rename: true, archive: false, restore: false, remove: false });
		// A member's Home row (`isPrimary: true`) in an admin's list (`rootId = "1"`) also forbids archive and delete.
		const memberHome = conv("12", { isPrimary: true, ownerUserId: 2, visibility: "private" });
		expect(conversationActions(memberHome, "1")).toEqual({ rename: true, archive: false, restore: false, remove: false });
		expect(convRowMenu(memberHome, "1", { role: "admin", userId: 1 }, false)).toEqual({
			rename: true,
			fork: true,
			goPrivate: false,
			archive: false,
			restore: false,
			remove: false,
			mayShare: false,
			lock: false,
		});
		expect(convRowMenu(memberHome, "12", { role: "member", userId: 2 }, true)).toEqual({
			rename: false,
			fork: true,
			goPrivate: false,
			archive: false,
			restore: false,
			remove: false,
			mayShare: false,
			lock: false,
		});
		// An ordinary side chat still permits archive, delete and share.
		expect(convRowMenu(conv("14", { ownerUserId: 2, visibility: "private" }), "1", { role: "admin", userId: 1 }, false)).toEqual({
			rename: true,
			fork: true,
			goPrivate: false,
			archive: true,
			restore: false,
			remove: true,
			mayShare: true,
			lock: false,
		});
		// Lock: only the chat's own person, never a primary chat or a sub-agent, and a locked chat has no Delete (for anyone).
		const mine = conv("15", { ownerUserId: 2, visibility: "private" });
		const locked = conv("16", { ownerUserId: 2, visibility: "private", locked: true });
		expect(convRowMenu(mine, "1", { role: "member", userId: 2 }).lock).toBe(true);
		expect(convRowMenu(mine, "1", { role: "member", userId: 3 }).lock).toBe(false);
		expect(convRowMenu(mine, "1", { role: "admin", userId: 1 })).toMatchObject({ lock: false, remove: true });
		expect(convRowMenu(locked, "1", { role: "member", userId: 2 })).toMatchObject({ lock: true, remove: false, archive: true, rename: true });
		expect(convRowMenu(locked, "1", { role: "admin", userId: 1 })).toMatchObject({ lock: false, remove: false });
		expect(convRowMenu(conv("17", { kind: "subagent", parentId: "15", ownerUserId: 2 }), "1", { role: "member", userId: 2 }).lock).toBe(false);
		expect(convRowMenu(conv("18", { isPrimary: true, ownerUserId: 2 }), "1", { role: "member", userId: 2 }, true).lock).toBe(false);
		expect(conversationActions(conv("8", { kind: "chat", archived: true }), "1")).toEqual({ rename: true, archive: false, restore: true, remove: true });
		expect(conversationActions(conv("9", { kind: "subagent", parentId: "7" }), "1")).toEqual({ rename: true, archive: false, restore: false, remove: false });
	});
});
