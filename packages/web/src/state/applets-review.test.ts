import type { AppletDetail, ClientFrame, UserRole } from "@jeffi/shared/protocol";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewSheet } from "../components/applets/ReviewSheet.tsx";
import { ToolCallView } from "../components/ToolCallView.tsx";
import { ControllerContext } from "../hooks.ts";
import type { ToolRow } from "../lib/transcript.ts";
import { MockServer, parseMockOptions } from "../mock/server.ts";
import { DRAFT_CHANGED } from "./applets-state.ts";
import { AuthContext, useAuth } from "./auth.ts";
import { Controller } from "./controller.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const BIN = 2;
const PLANTS = 6;

async function connected(knob = "needs") {
	const server = new MockServer(parseMockOptions(`?mock&drafts=${knob}`));
	const ctl = new Controller({ createSocket: () => server.connect() });
	ctl.start();
	await vi.advanceTimersByTimeAsync(500);
	const settle = () => vi.advanceTimersByTimeAsync(900);
	const step = async <T>(asked: Promise<T>): Promise<T> => {
		await settle();
		return asked;
	};
	const request = vi.spyOn(ctl.client, "request");
	const sent = (type: ClientFrame["type"]) => request.mock.calls.map(([frame]) => frame as ClientFrame).filter((f) => f.type === type);
	const review = () => ctl.state.applets.review;
	const open = async (id: number) => {
		ctl.applets.openReview(id);
		await settle();
	};
	/** The agent saves the draft again, and the server says that something changed. */
	const redraft = async () => {
		const detail = ctl.state.applets.watched![BIN]!.detail!;
		const next = detail.versions.map((v) => (v.approvedAt === undefined ? { ...v, revision: v.revision + 10, hash: "again" } : v));
		server.applets.redraft(BIN, next);
		server.broadcast({ type: "applets_changed" });
		await settle();
	};
	return { server, ctl, step, settle, sent, review, open, redraft };
}

const render = (ctl: Controller, element: ReactElement, role: UserRole = "admin") => {
	const Auth = () => createElement(AuthContext.Provider, { value: { ...fallback, role } }, element);
	return renderToStaticMarkup(createElement(ControllerContext.Provider, { value: ctl }, createElement(Auth)));
};
let fallback: ReturnType<typeof useAuth>;
renderToStaticMarkup(
	createElement(function Read() {
		fallback = useAuth();
		return null;
	}),
);

describe("approving a draft", () => {
	it("is off on a sheet that has just opened", async () => {
		const { ctl, open } = await connected();
		await open(BIN);
		expect(render(ctl, createElement(ReviewSheet))).toMatch(/review-approve" aria-disabled="true"/);
	});

	it("sends nothing when what was read is not what is there now", async () => {
		const { ctl, step, sent, review, open, redraft } = await connected();
		await open(BIN);
		const read = review()!.shown!.version.revision;
		await redraft();
		await step(ctl.applets.approve(read));
		expect(sent("applet_approve")).toEqual([]);
	});

	it("sends the revision and hash of what was read, and closes the sheet", async () => {
		const { ctl, step, sent, review, open } = await connected();
		await open(BIN);
		const read = review()!.shown!.version;
		expect(review()!.shown!.base?.version).toBe(2);
		await step(ctl.applets.approve(review()!.shown!.version.revision));
		expect(sent("applet_approve")).toEqual([{ type: "applet_approve", id: BIN, revision: read.revision, hash: read.hash }]);
		expect(review()).toBeUndefined();
		ctl.stop();
	});

	it("shows a draft that changed meanwhile under the bar, and approves the new one only", async () => {
		const { ctl, step, sent, review, open, redraft } = await connected();
		await open(BIN);
		expect(review()).toMatchObject({ top: 0 });
		expect(review()!.bar).toBeUndefined();
		await redraft();
		expect(review()).toMatchObject({ bar: DRAFT_CHANGED, top: 1, shown: { version: { hash: "again" } } });
		expect(sent("applet_approve")).toEqual([]);
		await step(ctl.applets.approve(review()!.shown!.version.revision));
		expect(sent("applet_approve")).toMatchObject([{ revision: 13, hash: "again" }]);
		ctl.stop();
	});

	it("needs a second press when the server says the draft changed", async () => {
		const { ctl, step, sent, review, open } = await connected("changes");
		await open(BIN);
		const read = review()!.shown!.version;
		await step(ctl.applets.approve(review()!.shown!.version.revision));
		expect(review()).toMatchObject({ bar: DRAFT_CHANGED, top: 1, error: undefined });
		const shown = review()!.shown!.version;
		expect(shown.revision).not.toBe(read.revision);
		expect(shown.run).toContain("Added while you read.");
		expect(sent("applet_approve")).toHaveLength(1);
		await step(ctl.applets.approve(review()!.shown!.version.revision));
		expect(sent("applet_approve")[1]).toMatchObject({ revision: shown.revision, hash: shown.hash });
		expect(review()).toBeUndefined();
		ctl.stop();
	});

	it("is sent once for a double tap", async () => {
		const { ctl, step, sent, review, open } = await connected();
		await open(BIN);
		const first = ctl.applets.approve(review()!.shown!.version.revision);
		await ctl.applets.approve(review()!.shown!.version.revision);
		await step(first);
		expect(sent("applet_approve")).toHaveLength(1);
		ctl.stop();
	});

	it("is not offered once there is no draft to approve", async () => {
		const { ctl, step, settle, sent, review, open, server } = await connected();
		await open(BIN);
		server.applets.redraft(BIN, ctl.state.applets.watched![BIN]!.detail!.versions.filter((v) => v.approvedAt !== undefined));
		server.broadcast({ type: "applets_changed" });
		await settle();
		expect(review()!.over).toBe("decided");
		await step(ctl.applets.approve(review()!.shown!.version.revision));
		expect(sent("applet_approve")).toEqual([]);
		expect(render(ctl, createElement(ReviewSheet))).not.toContain("Approve<");
		ctl.stop();
	});
});

describe("rejecting", () => {
	it("an applet that has only a draft takes it away, and its card says so", async () => {
		const { ctl, step, review, open } = await connected();
		await open(PLANTS);
		expect(render(ctl, createElement(ReviewSheet))).toContain("(new)");
		await step(ctl.applets.reject(PLANTS));
		expect(review()).toBeUndefined();
		expect(ctl.state.applets.list?.map((a) => a.id)).not.toContain(PLANTS);
		ctl.stop();
	});
});

const row: ToolRow = { kind: "tool", key: "k", call: { callId: "c", name: "applet_draft", arguments: {} }, phase: "done", depth: 0, result: { type: "tool_result", id: "r", at: 0, callId: "c", name: "applet_draft", arguments: {}, output: "Saved the draft.", isError: false, info: { applet: { id: BIN, version: 3, revision: 3 } } } };

describe("the card and the sheet on screen", () => {
	it("mark what would not show in the agent's texts", async () => {
		const { server, ctl, settle, open } = await connected();
		await open(BIN);
		const versions = ctl.state.applets.watched![BIN]!.detail!.versions.map((v) =>
			v.approvedAt === undefined ? { ...v, hash: "odd", settings: { ...v.settings, name: "Bin \u202eday", change: "Now\u2066 too", triggers: [{ kind: "event" as const, event: "zha", data: { command: "o\u200bn" } }] } } : v,
		);
		server.applets.redraft(BIN, versions);
		server.broadcast({ type: "applets_changed" });
		await settle();
		const card = render(ctl, createElement(ToolCallView, { row }));
		const sheet = render(ctl, createElement(ReviewSheet));
		for (const html of [card, sheet]) for (const mark of ["U+202E", "U+2066", "U+200B"]) expect(html).toContain(`⟨${mark}⟩`);
		for (const html of [card, sheet]) expect(html).not.toMatch(/[\u202e\u2066\u200b]/);
	});

	it("are an admin's: anyone else has the tool's result alone", async () => {
		const { ctl, open } = await connected();
		await open(BIN);
		const admin = render(ctl, createElement(ToolCallView, { row }));
		const edited: ToolRow = { ...row, call: { ...row.call, name: "applet_edit" }, result: { ...row.result!, name: "applet_edit" } };
		expect(render(ctl, createElement(ToolCallView, { row: edited }))).toContain("draft-card");
		expect(admin).toContain("draft-card");
		expect(admin).toContain("v2 › v3");
		expect(admin).toContain("v2 stays on until you start v3.");
		for (const role of ["member", "restricted"] as const) {
			const markup = render(ctl, createElement(ToolCallView, { row }), role);
			expect(markup).toContain("Saved the draft.");
			expect(markup).not.toContain("draft-card");
			expect(markup).not.toContain("Review");
			expect(render(ctl, createElement(ReviewSheet), role)).toBe("");
		}
		ctl.stop();
	});

	it("open the sheet with the focus on itself, never on Approve", async () => {
		const { ctl, open } = await connected();
		await open(BIN);
		const markup = render(ctl, createElement(ReviewSheet));
		expect(markup).toContain('role="dialog" aria-modal="true" aria-label="Review update" tabindex="-1"');
		expect(markup).not.toContain("autofocus");
		expect(markup).toContain("Declared by the agent. The code can do more.");
		expect(markup).toContain("removed: ");
		const detail = ctl.state.applets.watched![BIN]!.detail as AppletDetail;
		expect(markup).toContain(detail.versions[0]!.settings.change);
		ctl.stop();
	});
});
