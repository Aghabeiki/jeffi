/** Attached files in the web app: what is refused before an upload, what a sent message shows, and what a submit carries. */
import { type Attachment, MAX_TEXT_FILE_BYTES, PHOTO_SIDE, UNSUPPORTED_FILE, type UserItem } from "@jeffi/shared/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ControllerContext } from "../../hooks.ts";
import { Controller } from "../../state/controller.ts";
import { Composer } from "../Composer.tsx";
import { ComposerQueue } from "../ComposerQueue.tsx";
import { RowView } from "../TranscriptRows.tsx";
import { AttachButton, AttachChips } from "./AttachControls.tsx";
import { fileSize } from "./files.ts";
import { shownSize } from "./SentFiles.tsx";
import { prepare, shrunkSize } from "./upload.ts";
import { type Chip, holdsSend, pastedFiles } from "./useAttachments.ts";

const picture: Attachment = { kind: "image", name: "p.png", size: 2048, width: 1568, height: 784 };

describe("before an upload", () => {
	it("shrinks a photo to the longest side models use, and never enlarges one", () => {
		expect(shrunkSize(4000, 3000)).toEqual({ width: PHOTO_SIDE, height: 1176 });
		expect(shrunkSize(1000, 4000)).toEqual({ width: 392, height: PHOTO_SIDE });
		expect(shrunkSize(30, 20)).toEqual({ width: 30, height: 20 });
	});

	it("refuses what is not supported, and a text file that is too large", async () => {
		await expect(prepare(new File(["x"], "report.pdf", { type: "application/pdf" }))).rejects.toThrow(UNSUPPORTED_FILE);
		await expect(prepare(new File(["x"], "a.docx"))).rejects.toThrow(UNSUPPORTED_FILE);
		await expect(prepare(new File(["a".repeat(MAX_TEXT_FILE_BYTES + 1)], "a.log"))).rejects.toThrow(/at most 256 KB/);
		const notes = new File(["a"], "a.md");
		expect(await prepare(notes)).toBe(notes);
	});
});

describe("in the composer", () => {
	const chip = (over: Partial<Chip>): Chip => ({ key: 1, conversationId: "1", name: "a.txt", size: 10, isImage: false, ...over });
	const chips = (list: Chip[], blind = false) => renderToStaticMarkup(createElement(AttachChips, { chips: list, blind, onRemove: () => undefined }));

	it("shows each file's state, with a labelled remove button", () => {
		expect(chips([chip({})])).toContain("uploading…");
		expect(chips([chip({ uploaded: { id: "u", kind: "text", name: "a.txt", size: 10 } })])).toContain("10 B");
		const failed = chips([chip({ error: "Nope." })]);
		expect(failed).toContain('role="alert">Nope.');
		expect(failed).toContain('aria-label="Remove a.txt"');
		expect(chips([])).toBe("");
	});

	it("says before sending that the model cannot see a picture", () => {
		expect(chips([chip({ isImage: true })], true)).toContain("This model cannot see pictures.");
		expect(chips([chip({})], true)).not.toContain("cannot see");
	});

	it("holds the message back while any file cannot go with it", () => {
		const done = chip({ uploaded: { id: "u", kind: "text", name: "a.txt", size: 10 } });
		const photo = chip({ isImage: true, uploaded: { id: "p", ...picture } });
		expect(holdsSend([], true)).toBe(false);
		expect(holdsSend([done, photo], true)).toBe(false);
		expect(holdsSend([done, chip({})], true)).toBe(true);
		expect(holdsSend([{ ...done, error: "Nope." }], true)).toBe(true);
		expect(holdsSend([photo], false)).toBe(true);
		expect(holdsSend([done], false)).toBe(false);
	});

	it("takes a pasted file, but not the picture that copied text brings along", () => {
		const file = new File(["x"], "a.png", { type: "image/png" });
		expect(pastedFiles({ files: [file], types: ["Files"] })).toEqual([file]);
		expect(pastedFiles({ files: [file], types: ["text/plain", "text/html", "Files"] })).toEqual([]);
	});

	it("has a button that opens the file picker for pictures and text", () => {
		const html = renderToStaticMarkup(createElement(AttachButton, { onFiles: () => undefined, disabled: false }));
		expect(html).toContain('aria-label="Attach photos or text files"');
		expect(html).toContain('accept="image/png,image/jpeg,image/webp,image/gif,text/*');
		expect(fileSize(3 * 1024 * 1024)).toBe("3.0 MB");
	});

	it("names the files of a queued message", () => {
		const html = renderToStaticMarkup(createElement(ComposerQueue, { queue: [{ id: "1", text: "", mode: "follow_up", attachments: [picture] }], canWithdraw: true, onWithdraw: () => undefined }));
		expect(html).toContain("p.png");
		expect(html).toContain('aria-label="Withdraw queued message: p.png"');
	});
});

const idleController = () => new Controller({ createSocket: () => { throw new Error("no socket in this test"); } });

describe("a model that cannot see pictures", () => {
	it("says that the ones earlier in the chat are left out", () => {
		const notice = (image: boolean) => {
			const ctl = idleController();
			const model = { provider: "p", providerName: "P", id: "m", name: "M", image };
			ctl.store.dispatch({ type: "frame", frame: { type: "conversations", conversations: [{ id: "7", kind: "chat", title: "t", status: "idle", updatedAt: 1 }] } });
			ctl.store.dispatch({ type: "select", conversationId: "7" });
			ctl.store.dispatch({ type: "frame", frame: { type: "chat_models", chatModels: { default: model, catalog: [model] } } as never });
			const item: UserItem = { type: "user", id: "40", at: 1, text: "look", source: "owner", attachments: [picture] };
			ctl.store.dispatch({ type: "frame", frame: { type: "snapshot", conversationId: "7", items: [item], live: { status: "idle" }, hasEarlier: false } as never });
			return renderToStaticMarkup(createElement(ControllerContext.Provider, { value: ctl }, createElement(Composer, { actions: {} as never, inputRef: { current: null } })));
		};
		expect(notice(false)).toContain("The ones earlier in this chat are left out.");
		expect(notice(true)).not.toContain("left out");
	});
});

describe("discarding a message that was not sent", () => {
	it("puts the typed text back into the input when its files may be gone", () => {
		const ctl = idleController();
		const file = { id: "u", kind: "text" as const, name: "a.txt", size: 1 };
		const plain = ctl.client.submit("7", "just text");
		ctl.discard(plain.requestId);
		expect(ctl.state.applets.prefill).toBeUndefined();
		const withFile = ctl.client.submit("7", "what is this?", "follow_up", [file]);
		ctl.discard(withFile.requestId);
		expect(ctl.state.applets.prefill).toEqual({ conversationId: "7", text: "what is this?" });
		expect(ctl.state.outbox).toEqual([]);
	});
});

describe("in the transcript", () => {
	it("keeps each picture's box before it loads, small enough for the row and large enough to tap", () => {
		expect(shownSize(picture)).toEqual({ width: 240, height: 120 });
		expect(shownSize({ ...picture, width: 2, height: 2 })).toEqual({ width: 44, height: 44 });
	});

	it("shows a lazy picture and a download link, both by relative path", () => {
		const ctl = new Controller({ createSocket: () => { throw new Error("no socket in this test"); } });
		ctl.store.dispatch({ type: "frame", frame: { type: "conversations", conversations: [{ id: "7", kind: "chat", title: "t", status: "idle", updatedAt: 1 }] } });
		ctl.store.dispatch({ type: "select", conversationId: "7" });
		const item: UserItem = { type: "user", id: "40", at: 1, text: "look", source: "owner", attachments: [picture, { kind: "text", name: "n.txt", size: 3 }] };
		const html = renderToStaticMarkup(createElement(ControllerContext.Provider, { value: ctl }, createElement(RowView, { row: { kind: "user", item } as never, onRewind: () => undefined })));
		expect(html).toMatch(/<img src="\/api\/attachments\/7\/40\/0" alt="p.png" width="240" height="120" loading="lazy"/);
		expect(html).toContain('href="/api/attachments/7/40/1" download="n.txt"');
	});
});
