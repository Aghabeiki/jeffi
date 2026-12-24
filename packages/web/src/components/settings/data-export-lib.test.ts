import { afterEach, describe, expect, it, vi } from "vitest";
import { downloadExport } from "./data-export-lib.ts";

afterEach(() => vi.unstubAllGlobals());

describe("a click on Download", () => {
	it("asks with HEAD from the first click on, and saves nothing once the file is gone", async () => {
		const fetched = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: false }));
		vi.stubGlobal("fetch", fetched);
		const click = { preventDefault: vi.fn() };
		const save = vi.fn();
		expect(await downloadExport(click, false, "old", save)).toBe(false);
		expect(click.preventDefault).toHaveBeenCalledOnce();
		expect(fetched.mock.calls[0]![0]).toContain("/api/data-export/file?id=old");
		expect(fetched.mock.calls[0]![1]).toMatchObject({ method: "HEAD" });
		expect(save).not.toHaveBeenCalled();

		fetched.mockResolvedValue({ ok: true });
		expect(await downloadExport(click, false, "new", save)).toBe(true);
		expect(save).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("?id=new"));
	});
});
