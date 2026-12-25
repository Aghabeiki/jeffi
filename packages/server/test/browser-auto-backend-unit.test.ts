/** AutoBackend answers "gatekeeper or direct" from a cached probe: no file access on a call, refreshed in the background. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fsPromises from "node:fs/promises";
import { AutoBackend, type DirectBackend, type GatekeeperBackend } from "../src/browser/backend.ts";

vi.mock("node:fs/promises", async (original) => {
	const real = await original<typeof import("node:fs/promises")>();
	return { ...real, stat: vi.fn(real.stat) };
});

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function rig(present: boolean) {
	const root = mkdtempSync(join(tmpdir(), "auto-backend-"));
	roots.push(root);
	const socket = join(root, "gk.sock");
	if (present) writeFileSync(socket, "");
	let clock = 0;
	const backend = new AutoBackend({
		socket,
		direct: () => ({ kind: "direct", unavailable: async () => "no docker" }) as unknown as DirectBackend,
		gatekeeper: () => ({ kind: "gatekeeper", unavailable: async () => undefined }) as unknown as GatekeeperBackend,
		now: () => clock,
	});
	return { backend, socket, advance: (ms: number) => (clock += ms) };
}

describe("AutoBackend", () => {
	it("answers from the cache within the TTL: a socket that appears is not looked for on every call", () => {
		const { backend, socket } = rig(false);
		expect(backend.kind).toBe("direct");
		writeFileSync(socket, "");
		expect(backend.kind).toBe("direct");
	});

	it("notices a gatekeeper that starts once the TTL has passed, by an async probe", async () => {
		const { backend, socket, advance } = rig(false);
		writeFileSync(socket, "");
		advance(2_000);
		expect(backend.kind).toBe("direct"); // this call starts the probe and still answers from the cache
		await vi.waitFor(() => expect(backend.kind).toBe("gatekeeper"));
	});

	it("looks again before a start, so the first request after the gatekeeper came up works", async () => {
		const { backend, socket } = rig(false);
		expect(await backend.unavailable()).toBe("no docker");
		writeFileSync(socket, "");
		expect(await backend.unavailable()).toBeUndefined();
	});

	it("notices a gatekeeper that goes away", async () => {
		const { backend, socket, advance } = rig(true);
		expect(backend.kind).toBe("gatekeeper");
		rmSync(socket);
		expect(backend.kind).toBe("gatekeeper");
		advance(2_000);
		backend.kind;
		await vi.waitFor(() => expect(backend.kind).toBe("direct"));
	});

	it("runs one probe at a time and counts the TTL from when it ends", async () => {
		const { backend, advance } = rig(true);
		const stat = vi.mocked(fsPromises.stat);
		stat.mockClear();
		// The probe is a promise the test holds, so nothing depends on how fast the disk answers.
		let finishProbe!: () => void;
		stat.mockImplementationOnce(() => new Promise((resolve) => (finishProbe = () => resolve({} as never))));
		advance(2_000);
		backend.kind;
		advance(2_000);
		backend.kind; // the first probe is still in flight: no second one
		expect(stat).toHaveBeenCalledTimes(1);
		finishProbe();
		// The probe's `then` and `finally` are microtasks: a macrotask turn runs all of them.
		await new Promise((resolve) => setImmediate(resolve));
		backend.kind; // the probe ended at clock 4000, so the answer is fresh
		expect(stat).toHaveBeenCalledTimes(1);
		advance(2_000);
		backend.kind;
		expect(stat).toHaveBeenCalledTimes(2);
	});
});
