import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnPty } from "../src/terminal/pty.ts";
import { endSession, sessionOfStat } from "../src/terminal/session.ts";
import { removeDir, tempDir } from "./helpers.ts";

const dirs: string[] = [];
afterEach(async () => {
	for (const d of dirs.splice(0)) await removeDir(d);
});

describe("spawnPty without perl", () => {
	it("reports the failed spawn as an exit instead of an uncaught 'error' event, and ignores input afterwards", async () => {
		const dataDir = await tempDir("jeffi-pty-");
		dirs.push(dataDir);
		const pty = await spawnPty({ dataDir, cols: 80, rows: 24, env: { PATH: "/nonexistent-dir" } });
		const code = await new Promise<number>((resolve) => pty.onExit(resolve));
		expect(code).toBe(127);
		pty.write("ls\n");
		pty.resize(100, 30);
		pty.kill();
		await new Promise((r) => setTimeout(r, 20));
	});
});

describe("sessionOfStat", () => {
	it("reads the session id after the command name, whatever the name holds", () => {
		expect(sessionOfStat("4242 (sleep) S 4200 4242 4100 34816 4242 4194304 1 0")).toBe(4100);
		expect(sessionOfStat("77 (a) b (c) d) S 1 77 55 0 -1")).toBe(55);
		expect(sessionOfStat("garbage")).toBeUndefined();
	});
});

describe("endSession guards", () => {
	it("signals nothing for a bad id, init's session or the daemon's own session", async () => {
		const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
		try {
			const own = sessionOfStat(await readFile("/proc/self/stat", "utf8"));
			for (const sid of [Number.NaN, 1.5, -4, 0, 1, own as number]) await endSession(sid);
			expect(kill).not.toHaveBeenCalled();
		} finally {
			kill.mockRestore();
		}
	});
});
