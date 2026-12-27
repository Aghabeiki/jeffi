import type { AppletSummary, RemovedApplet } from "@jeffi/shared/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ControllerContext } from "../../hooks.ts";
import { MockApplets } from "../../mock/applets.ts";
import { reduceApplets } from "../../state/applets-state.ts";
import { Controller } from "../../state/controller.ts";
import { RemovedList, removedText } from "./RemovedList.tsx";

const NOW = Date.parse("2026-12-26T12:00:00Z");
const removed: RemovedApplet = { id: 4, name: "Bin day", removedAt: NOW - 3_600_000, removedBy: "Alex", how: "deleted", daysLeft: 30 };

function render(list: RemovedApplet[] | undefined) {
	const controller = new Controller({ createSocket: () => { throw new Error("no socket in this test"); } });
	if (list) controller.store.dispatch({ type: "applets", action: { type: "removed", list } });
	return renderToStaticMarkup(createElement(ControllerContext.Provider, { value: controller }, createElement(RemovedList)));
}

describe("Recently removed", () => {
	it("is not there while nothing was removed", () => {
		expect(render(undefined)).toBe("");
		expect(render([])).toBe("");
	});

	it("shows the name, who, how and the days left, with Restore and Delete now", () => {
		const html = render([removed]);
		for (const text of ["Recently removed", "Bin day", "Deleted by Alex", "30 days left", "Restore", "Delete now"]) expect(html).toContain(text);
	});

	it("words how it was removed and how long it stays", () => {
		expect(removedText({ ...removed, how: "rejected", daysLeft: 1 }, NOW, "UTC")).toBe("Rejected by Alex · Today 11:00 · 1 day left");
		expect(removedText({ ...removed, daysLeft: 0 }, NOW, "UTC")).toBe("Deleted by Alex · Today 11:00 · goes soon");
	});

	it("drops a row once it was restored or deleted", () => {
		const state = reduceApplets({ removed: { list: [removed, { ...removed, id: 5 }] } }, { type: "removed_gone", id: 4 });
		expect(state.removed?.list?.map((a) => a.id)).toEqual([5]);
	});
});

describe("the mock's removed applets", () => {
	const ADMIN = 1;
	const list = (mock: MockApplets) => mock.handle({ type: "applet_removed_list" }, ADMIN)!.data as unknown as RemovedApplet[];
	const names = (mock: MockApplets) => (mock.handle({ type: "applet_list" }, ADMIN)!.data as unknown as AppletSummary[]).map((a) => a.id);

	it("keeps a deleted one, brings it back off and purges", () => {
		const mock = new MockApplets();
		mock.handle({ type: "applet_delete", id: 2 }, ADMIN);
		expect(names(mock)).not.toContain(2);
		expect(list(mock)).toMatchObject([{ id: 2, how: "deleted" }]);
		mock.handle({ type: "applet_undelete", id: 2 }, ADMIN);
		expect(names(mock)).toContain(2);
		mock.handle({ type: "applet_delete", id: 2 }, ADMIN);
		mock.handle({ type: "applet_purge", id: 2 }, ADMIN);
		expect(list(mock)).toEqual([]);
	});
});
