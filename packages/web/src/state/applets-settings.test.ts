import type { AppletDetail } from "@jeffi/shared/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppletSecretsScreen } from "../components/settings/AppletSecretsScreen.tsx";
import { ControllerContext } from "../hooks.ts";
import { MockServer, parseMockOptions } from "../mock/server.ts";
import { Controller } from "./controller.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function connected(search = "") {
	const server = new MockServer(parseMockOptions(search));
	const ctl = new Controller({ createSocket: () => server.connect() });
	ctl.start();
	await vi.advanceTimersByTimeAsync(500);
	const step = async <T>(asked: Promise<T>): Promise<T> => {
		await vi.advanceTimersByTimeAsync(600);
		return asked;
	};
	const open = async (id: number) => {
		ctl.applets.show({ kind: "applet", id, tab: "settings" });
		await vi.advanceTimersByTimeAsync(600);
	};
	const detail = () => ctl.state.applets.open?.detail as AppletDetail;
	return { server, ctl, step, open, detail };
}

const SECRET = "hunter2-very-secret";

describe("applet secrets in the app", () => {
	it("keeps a value nowhere in the state, saved, refused or after the screen closes", async () => {
		const { ctl, step } = await connected();
		// Every action and every state on the way, not only the last one.
		const dispatched: string[] = [];
		const dispatch = ctl.store.dispatch.bind(ctl.store);
		vi.spyOn(ctl.store, "dispatch").mockImplementation((action) => {
			dispatched.push(JSON.stringify(action));
			dispatch(action);
			dispatched.push(JSON.stringify(ctl.state));
		});
		ctl.settingsOpen("applet_secrets");
		await step(Promise.resolve());
		expect(ctl.state.applets.secrets?.list?.find((s) => s.name === "energy_key")?.set).toBe(false);
		expect((await step(ctl.applets.setSecret("energy_key", SECRET)))?.ok).toBe(true);
		expect(ctl.state.applets.secrets?.list?.find((s) => s.name === "energy_key")?.set).toBe(true);
		const refused = await step(ctl.applets.setSecret("Bad Name", SECRET));
		expect(refused).toMatchObject({ ok: false, error: expect.stringContaining("lower-case") });
		ctl.settingsClose();
		expect(dispatched.length).toBeGreaterThan(0);
		expect(JSON.stringify([refused, ...dispatched])).not.toContain(SECRET);
		ctl.stop();
	});

	it("sends one thing at a time for a name", async () => {
		const { ctl, step } = await connected();
		const first = ctl.applets.setSecret("energy_key", SECRET);
		expect(await ctl.applets.deleteSecret("energy_key")).toBeUndefined();
		await step(first);
		expect((await step(ctl.applets.deleteSecret("energy_key")))?.ok).toBe(true);
		ctl.stop();
	});

	it("opens on the name that is not set, with the value field empty and not autofilled", async () => {
		const { ctl, step } = await connected();
		ctl.settingsOpen("applet_secrets", "energy_key");
		await step(Promise.resolve());
		const markup = renderToStaticMarkup(createElement(ControllerContext.Provider, { value: ctl }, createElement(AppletSecretsScreen)));
		expect(markup).toContain("Add energy_key");
		expect(markup).toContain('type="password" autoComplete="new-password"');
		ctl.stop();
	});
});

describe("what an admin changes on the Settings tab", () => {
	it("clears the store, and says why not while a run goes", async () => {
		const idle = await connected();
		await idle.open(5);
		expect(idle.detail().store).toHaveLength(1);
		expect((await idle.step(idle.ctl.applets.clearStore(5)))?.ok).toBe(true);
		expect(idle.detail().store).toEqual([]);
		idle.ctl.stop();
		const running = await connected("?applets=running");
		await running.open(5);
		const r = await running.step(running.ctl.applets.clearStore(5));
		expect(r).toMatchObject({ ok: false, error: "the applet is running: wait for the run to finish, then clear what it stored" });
		// The dialog shows it: no second copy in the header.
		expect(running.ctl.state.applets.open?.notice).toBeUndefined();
		running.ctl.stop();
	});

	it("saves the limit, the effort alone, a pin and a restore", async () => {
		const { ctl, step, open, detail } = await connected();
		await open(5);
		await step(ctl.applets.setLimit(5, 1_500_000));
		expect(detail().dailyAiTokens).toBe(1_500_000);
		await step(ctl.applets.setModel(5, { thinking: "high" }));
		expect([detail().ownModel, detail().ownThinking]).toEqual([undefined, "high"]);
		await step(ctl.applets.pin(5, 1, true));
		expect(detail().versions.find((v) => v.version === 1)?.pinned).toBe(true);
		const restored = await step(ctl.applets.restore(5, 1));
		expect(restored).toMatchObject({ ok: true, data: { version: 3 } });
		expect(detail().draftVersion).toBe(3);
		ctl.stop();
	});
});

describe("unpinning in the mock", () => {
	it("drops a version that only its pin kept, as the server does, and no newer one", async () => {
		const { ctl, step, open, detail } = await connected("applets=oldpin");
		await open(5);
		const kept = () => detail().versions.map((v) => v.version);
		await step(ctl.applets.pin(5, 3, true));
		await step(ctl.applets.pin(5, 3, false));
		expect(kept()).toEqual([4, 3, 2, 1]);
		await step(ctl.applets.pin(5, 1, false));
		expect(kept()).toEqual([4, 3, 2]);
		ctl.stop();
	});
});
