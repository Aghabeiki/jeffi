import type { ConversationSummary, UserItem } from "@jeffi/shared/protocol";
import { describe, expect, it, vi } from "vitest";
import { Controller } from "../state/controller.ts";
import { convRowMenu, copyBlocked, mayRewind, privateCopyHint, rewindFailed } from "./settings/prompt-lib.ts";

const chat = (more: Partial<ConversationSummary> = {}): ConversationSummary => ({ id: "7", kind: "chat", title: "Evening lights", status: "idle", updatedAt: 1, ownerUserId: 2, ...more });
const typed: UserItem = { type: "user", id: "40", at: 1, text: "turn off the kitchen", source: "owner" };

describe("Fork in the row menu", () => {
	const fork = (c: ConversationSummary, role = "member", pinned = false) => convRowMenu(c, "1", { role, userId: 2 }, pinned).fork;

	it("is offered on every chat a person may open: their own, a household one, Main and Home, an archived one", () => {
		expect(fork(chat())).toBe(true);
		expect(fork(chat({ ownerUserId: 1, visibility: "household" }))).toBe(true);
		expect(fork(chat({ isPrimary: true }), "member", true)).toBe(true);
		expect(fork(chat({ id: "1" }), "admin")).toBe(true);
		expect(fork(chat({ archived: true }), "restricted")).toBe(true);
	});

	it("is not offered for a voice or a sub-agent chat", () => {
		expect(fork(chat({ voice: true }), "admin")).toBe(false);
		expect(fork(chat({ kind: "subagent", parentId: "1" }), "admin")).toBe(false);
	});

	it("continues only a household chat in private, and says before it what changes", () => {
		const goPrivate = (c: ConversationSummary, role = "member") => convRowMenu(c, "1", { role, userId: 2 }).goPrivate;
		expect(goPrivate(chat({ ownerUserId: 1, visibility: "household" }))).toBe(true);
		expect(goPrivate(chat())).toBe(false);
		expect(goPrivate(chat({ id: "1" }), "admin")).toBe(false);
		expect(privateCopyHint("admin")).toContain("admin tools");
		expect(privateCopyHint("member")).toContain("MCP servers shared with the household don't work");
	});

	it("waits, with its reason, while the chat runs or waits for an approval", () => {
		expect(copyBlocked("running")).toBe("This chat is still running. Stop it or let it finish.");
		expect(copyBlocked("waiting_approval")).toBe("This chat waits for an approval. Answer it first.");
		expect(copyBlocked("idle")).toBeUndefined();
		expect(copyBlocked("failed")).toBeUndefined();
	});
});

describe("Rewind on a message", () => {
	it("is offered on one's own typed messages of a private chat, and on an unowned one", () => {
		expect(mayRewind(chat(), typed, 2)).toBe(true);
		expect(mayRewind(chat({ ownerUserId: undefined }), typed, 1)).toBe(true);
		// An admin looking into a member's private chat.
		expect(mayRewind(chat(), typed, 1)).toBe(false);
	});

	it("goes by the author in a household chat, whoever owns it", () => {
		const household = chat({ visibility: "household" });
		expect(mayRewind(household, { ...typed, author: { userId: 1, name: "admin" } }, 1)).toBe(true);
		expect(mayRewind(household, { ...typed, author: { userId: 1, name: "admin" } }, 2)).toBe(false);
	});

	it("is not offered on what was not typed, or in a chat that can't be copied", () => {
		expect(mayRewind(chat(), { ...typed, source: "assist" }, 2)).toBe(false);
		expect(mayRewind(chat({ voice: true }), typed, 2)).toBe(false);
		expect(mayRewind(chat({ kind: "subagent" }), typed, 2)).toBe(false);
	});

	it("says what failed with the server's reason last", () => {
		expect(rewindFailed("This chat is busy.")).toBe("Nothing was changed. Could not make the new chat: This chat is busy.");
	});
});

describe("Controller.conversationCopy", () => {
	const answering = (answer: { ok: true; data: { conversationId: string; text?: string; attachments?: object[] } } | { ok: false; error: string }) => {
		const ctl = new Controller({ createSocket: () => { throw new Error("no socket in this test"); } });
		ctl.store.dispatch({ type: "select", conversationId: "7" });
		vi.spyOn(ctl.client, "subscribe").mockImplementation(() => undefined);
		const request = vi.spyOn(ctl.client, "request").mockResolvedValue(answer as never);
		return { ctl, request };
	};

	it("forks, and opens the copy with an empty input", async () => {
		const { ctl, request } = answering({ ok: true, data: { conversationId: "9" } });
		await ctl.conversationCopy("7");
		expect(request).toHaveBeenCalledWith({ type: "conversation_fork", conversationId: "7" }, 60_000);
		expect(ctl.state.currentId).toBe("9");
		expect(ctl.state.applets.prefill).toBeUndefined();
	});

	it("asks for the private copy", async () => {
		const { ctl, request } = answering({ ok: true, data: { conversationId: "9" } });
		await ctl.conversationCopy("7", { private: true });
		expect(request).toHaveBeenCalledWith({ type: "conversation_fork", conversationId: "7", private: true }, 60_000);
	});

	it("rewinds, and puts the message into the copy's input", async () => {
		const { ctl, request } = answering({ ok: true, data: { conversationId: "9", text: "turn off the kitchen" } });
		await ctl.conversationCopy("7", { entryId: "40" });
		expect(request).toHaveBeenCalledWith({ type: "conversation_rewind", conversationId: "7", entryId: "40" }, 60_000);
		expect(ctl.state.currentId).toBe("9");
		expect(ctl.state.applets.prefill).toEqual({ conversationId: "9", text: "turn off the kitchen" });
	});

	it("rewinds a message with files: they wait with its text, a picture previewed from where it was sent", async () => {
		const picture = { id: "u1", kind: "image", name: "p.png", size: 1 };
		const notes = { id: "u2", kind: "text", name: "n.txt", size: 1 };
		const { ctl } = answering({ ok: true, data: { conversationId: "9", text: "look", attachments: [picture, notes] } });
		await ctl.conversationCopy("7", { entryId: "40" });
		expect(ctl.state.applets.prefill?.attachments).toEqual([{ ...picture, preview: "/api/attachments/7/40/0" }, notes]);
	});

	it("stays where it is when the server refuses", async () => {
		const { ctl } = answering({ ok: false, error: "no" });
		expect(await ctl.conversationCopy("7", { entryId: "40" })).toEqual({ ok: false, error: "no" });
		expect(ctl.state.currentId).toBe("7");
	});
});
