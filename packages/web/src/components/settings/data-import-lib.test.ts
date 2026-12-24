import { afterEach, describe, expect, it, vi } from "vitest";
import { importData, type ImportStep, PART_BYTES } from "./data-import-lib.ts";

afterEach(() => vi.unstubAllGlobals());

const answer = (status: number, body: object) => new Response(JSON.stringify(body), { status });

describe("an import from the browser", () => {
	const file = new Blob([new Uint8Array(PART_BYTES + 10)]);

	it("sends the file in parts, in order, then the code, and reports each step", async () => {
		const fetched = vi.fn(async (_url: string, _init?: RequestInit) => answer(200, { id: "u1" }));
		vi.stubGlobal("fetch", fetched);
		const steps: ImportStep[] = [];
		expect(await importData(file, " the-code\n", (step) => steps.push(step))).toEqual({ ok: true });
		expect(fetched.mock.calls.map(([url]) => url)).toEqual(["/api/data-import/part?offset=0", `/api/data-import/part?offset=${PART_BYTES}&id=u1`, "/api/data-import/finish"]);
		expect((fetched.mock.calls[1]![1]!.body as Blob).size).toBe(10);
		expect(fetched.mock.calls[2]![1]!.body).toBe('{"id":"u1","code":"the-code"}');
		expect(steps).toEqual([{ at: "sending", percent: 0 }, { at: "sending", percent: 99 }, { at: "checking" }]);
	});

	it("keeps the upload for another code, so the file is not sent twice, and drops it when the server has lost it", async () => {
		const fetched = vi.fn(async (_url: string, _init?: RequestInit) => answer(400, { error: "The code is wrong" }));
		vi.stubGlobal("fetch", fetched);
		expect(await importData(file, "x", () => undefined, "u1")).toEqual({ ok: false, error: "The code is wrong", id: "u1" });
		expect(fetched).toHaveBeenCalledTimes(1);
		fetched.mockImplementation(async () => answer(409, { error: "Start the import again." }));
		expect(await importData(file, "x", () => undefined, "u1")).toEqual({ ok: false, error: "Start the import again." });
		expect(await importData(file, "x", () => undefined)).toEqual({ ok: false, error: "Start the import again." });
	});
});
