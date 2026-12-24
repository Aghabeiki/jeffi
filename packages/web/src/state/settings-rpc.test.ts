import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MockServer } from "../mock/server.ts";
import { Controller } from "./controller.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("opening Observability asks the server for both of its sections, every time", async () => {
	const server = new MockServer();
	const ctl = new Controller({ createSocket: () => server.connect() });
	ctl.start();
	await vi.advanceTimersByTimeAsync(500);
	const request = vi.spyOn(ctl.client, "request");
	for (let opened = 0; opened < 2; opened += 1) {
		request.mockClear();
		ctl.settingsOpen("observability");
		await vi.advanceTimersByTimeAsync(600);
		const asked = request.mock.calls.flatMap(([frame]) => (frame.type === "settings_get" ? [frame.section] : []));
		expect(asked).toEqual(["observability", "diagnostics"]);
		ctl.settingsClose();
	}
	ctl.stop();
});
