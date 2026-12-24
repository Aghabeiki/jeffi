import type { ToolResultItem } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { MockServer } from "../mock/server.ts";
import { Controller } from "./controller.ts";

const until = async (cond: () => boolean, ms = 15_000) => {
	for (let t = 0; t < ms && !cond(); t += 25) await new Promise((r) => setTimeout(r, 25));
	if (!cond()) throw new Error("timed out");
};

describe("the browser against the in-browser mock", () => {
	it("browse: status frame, approvals with origin, fill per use, screenshot/download info, stop", async () => {
		const server = new MockServer({});
		const ctl = new Controller({ createSocket: () => server.connect() });
		ctl.start();
		await until(() => ctl.state.browser !== undefined && ctl.state.conv?.loaded === true);
		expect(ctl.state.browser?.sessions).toEqual([]);
		const results = () => (ctl.state.conv?.items ?? []).filter((i): i is ToolResultItem => i.type === "tool_result" && i.name === "browser");
		ctl.submit("browse");
		const pending = () => ctl.state.conv?.live.approvals ?? [];
		await until(() => pending().some((a) => a.tool === "browser"));
		const fill = pending().find((a) => a.tool === "browser")!;
		expect(fill.vault).toMatchObject({ action: "fill", perUse: true });
		expect(fill.browser).toMatchObject({ action: "fill_login", origin: "https://grafana.lab.example" });
		expect(fill.grant).toBeUndefined();
		await ctl.approve(fill.id, "allow_once");
		await until(() => ctl.state.vault?.waiting.length !== 0 || results().length >= 2);
		if (results().length < 2) await ctl.unlockVault("pw");
		await until(() => pending().some((a) => a.browser?.action === "click"));
		const click = pending().find((a) => a.browser?.action === "click")!;
		expect(click.grant).toBeDefined();
		await ctl.approve(click.id, "allow_conversation");
		await until(() => results().some((r) => r.info?.browser?.action === "download"));
		const snap = results().find((r) => r.info?.browser?.action === "snapshot");
		expect(snap?.info?.browser?.elements).toBe(4);
		expect(results().find((r) => r.info?.browser?.action === "screenshot")?.info?.browser?.screenshot).toMatch(/^data:image\/jpeg/);
		expect(results().find((r) => r.info?.browser?.action === "download")?.info?.browser?.download).toEqual({ name: "latency.csv", bytes: 18342 });
		const conv = ctl.state.currentId!;
		expect(ctl.state.browser?.sessions.map((s) => s.conversationId)).toEqual([conv]);
		expect(ctl.state.browser?.sessions[0]?.screen).toBe(true);
		expect(await ctl.browserStop(conv)).toMatchObject({ ok: true });
		await until(() => ctl.state.browser?.sessions.length === 0);
		expect(await ctl.browserStop(conv)).toMatchObject({ ok: false });
		ctl.stop();
	}, 40_000);

	it("fill: the owner's Fill from vault waits for the card, then says what it filled; the card offers the logins to pick", async () => {
		const server = new MockServer({});
		const ctl = new Controller({ createSocket: () => server.connect() });
		ctl.start();
		await until(() => ctl.state.browser !== undefined && ctl.state.conv?.loaded === true);
		ctl.submit("fillcard");
		const pending = () => ctl.state.conv?.live.approvals ?? [];
		await until(() => pending().some((a) => a.vault?.action === "login"));
		const card = pending().find((a) => a.vault?.action === "login")!;
		expect(card.vault).toMatchObject({ perUse: true, choices: [{ id: "0" }, { id: "1" }] });
		expect(card.grant).toBeUndefined();
		const conv = ctl.state.currentId!;
		const session = () => ctl.state.browser?.sessions.find((s) => s.conversationId === conv);
		expect(session()?.fillUnavailable).toBeUndefined();
		const answer = ctl.browserFill(conv);
		await until(() => session()?.fill === "approval");
		expect(await answer).toMatchObject({ ok: true, data: { outcome: "asked" } });
		await until(() => session()?.fillResult !== undefined);
		expect(session()?.fillResult).toEqual({ outcome: "filled", text: "Filled username + password for gitlab.com." });
		expect(session()?.fill).toBeUndefined();
		await ctl.approve(card.id, "allow_once", undefined, "1");
		ctl.stop();
	}, 20_000);
});
