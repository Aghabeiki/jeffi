/** A command a host cannot run is refused before any card (src/approvals/prepare-call.ts). */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { HookApi, ToolHookCall } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import type { GateOptions } from "../src/approvals/gate.ts";
import { prepareCall } from "../src/approvals/prepare-call.ts";

const options = (refusal: string | undefined) =>
	({
		hosts: { resolve: () => ({ kind: "host", config: { name: "ap" } }), status: () => "connected", refusal: () => refusal },
	}) as unknown as GateOptions;
const api = { snapshot: async () => ({ origin: "interactive" }) } as unknown as HookApi;
const call = { name: "bash", arguments: { host: "ap", command: "((x))" } } as unknown as ToolHookCall;

describe("prepareCall on a host that takes plain sh only", () => {
	it("stops with the host's reason, and goes on without one", async () => {
		expect(await prepareCall(options("Not run: basic /bin/sh"), call, api, BACKGROUND_CONTEXT)).toEqual({ kind: "stop", outcome: { block: "Not run: basic /bin/sh" } });
		expect((await prepareCall(options(undefined), call, api, BACKGROUND_CONTEXT)).kind).toBe("ok");
	});
});
