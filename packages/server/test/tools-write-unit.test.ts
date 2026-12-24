/** `write` diffs a file only when both sides are under the diff cap, and never downloads an old file above it. */
import { describe, expect, it } from "vitest";
import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi, ToolExecutionResult } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { HostManager } from "../src/hosts/manager.ts";
import { createHostTools } from "../src/tools/index.ts";

const CAP = 200_000;

function rig(existing: string | undefined) {
	const calls: string[] = [];
	const written: string[] = [];
	const ok = <T>(value: T) => ({ ok: true as const, value });
	const missing = { ok: false as const, error: { code: "not_found" } };
	const env = {
		id: "fake",
		absolutePath: async (path: string) => ok(`/srv/${path}`),
		canonicalPath: async () => ({ ok: false as const, error: { code: "not_supported" } }),
		fileInfo: async () => {
			calls.push("fileInfo");
			return existing === undefined ? missing : ok({ name: "f", path: "/srv/f", kind: "file", size: existing.length, mtimeMs: 0 });
		},
		readTextFile: async () => {
			calls.push("readTextFile");
			return existing === undefined ? missing : ok(existing);
		},
		writeFile: async (_path: string, content: string) => {
			written.push(content);
			return ok(undefined);
		},
	} as unknown as ExecutionEnv;
	const hosts = { env: async () => env, reportOk: () => undefined, reportError: () => undefined } as unknown as HostManager;
	const write = createHostTools(hosts).find((tool) => tool.name === "write")!;
	const run = async (content: string): Promise<{ diff: string; created: boolean }> => {
		const result = (await write.execute({ host: "lab", path: "f", content } as never, {} as ToolExecutionApi, {} as Context)) as ToolExecutionResult;
		return result.details as unknown as { diff: string; created: boolean };
	};
	return { calls, written, run };
}

describe("write diff", () => {
	it("diffs a small file against its old content", async () => {
		const { run, calls } = rig("a\n");
		const details = await run("b\n");
		expect(details.diff).toContain("-a");
		expect(details.diff).toContain("+b");
		expect(details.created).toBe(false);
		expect(calls).toEqual(["fileInfo", "readTextFile"]);
	});

	it("does not download an old file above the cap, and shows no diff", async () => {
		const { run, calls, written } = rig("x".repeat(CAP + 1));
		const details = await run("small\n");
		expect(calls).toEqual(["fileInfo"]);
		expect(details.diff).toContain("diff not shown");
		expect(details.created).toBe(false);
		expect(written).toEqual(["small\n"]);
	});

	it("does not read the old file when the new content is above the cap", async () => {
		const { run, calls } = rig("old\n");
		const details = await run("y".repeat(CAP + 1));
		expect(calls).toEqual(["fileInfo"]);
		expect(details.diff).toContain("diff not shown");
		expect(details.created).toBe(false);
	});

	it("shows a new file as created", async () => {
		const { run, calls } = rig(undefined);
		const details = await run("a\n");
		expect(details.created).toBe(true);
		expect(details.diff).toContain("+a");
		expect(calls).toEqual(["fileInfo"]);
	});
});
