import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { errorFields, identifier, providerError } from "../src/diagnostics/events.ts";
import { Diagnostics } from "../src/diagnostics/index.ts";
import { LogFiles } from "../src/diagnostics/files.ts";
import { removeDir, tempDir } from "./helpers.ts";

const MARKER = "zzMARKERzz";

describe("the safe fields of an error", () => {
	it("keeps class, code, status, network code and frames, never the message", () => {
		const cause = Object.assign(new Error(`${MARKER} refused`), { code: "ECONNREFUSED" });
		const error = Object.assign(new TypeError(`fetch failed for ${MARKER}`, { cause }), { code: "E_FETCH", status: 502 });
		const fields = errorFields(error);
		expect(fields).toMatchObject({ errorClass: "TypeError", errorCode: "E_FETCH", errorStatus: 502, errorNetCode: "ECONNREFUSED" });
		expect(fields.errorStack).toMatch(/packages\/server\/test\/diagnostics-unit\.test\.ts:\d+/);
		expect(JSON.stringify(fields)).not.toContain(MARKER);
	});

	it("reads frames only after the header: a message line that looks like a frame is not one", () => {
		const own = import.meta.filename;
		const error = new Error(`boom\n    at ${MARKER} (${own}:1:1)\n    at ${MARKER} (node:internal/x:1:1)`);
		const fields = errorFields(error);
		expect(fields.errorStack).toContain("diagnostics-unit.test.ts");
		expect(JSON.stringify(fields)).not.toContain(MARKER);
		// The message changed after the stack was taken: where the header ends is unknown, so no frame is kept.
		error.message = "something else";
		expect(errorFields(error).errorStack).toBeUndefined();
	});

	it("leaves out a code or a class name that is a sentence", () => {
		const error = Object.assign(new Error("x"), { code: `the prompt was ${MARKER}`, name: `a ${MARKER}` });
		expect(JSON.stringify(errorFields(error))).not.toContain(MARKER);
		expect(errorFields(`thrown text ${MARKER}`)).toEqual({ errorClass: "string" });
		expect(identifier(-32601)).toBe("-32601");
	});

	it("takes a provider error's status and its own type and code, nothing else", () => {
		const body = JSON.stringify({ type: "error", error: { type: "invalid_request_error", code: "context_length", message: `echo ${MARKER}` } });
		expect(providerError(`400 ${body}`)).toEqual({ errorStatus: 400, errorType: "invalid_request_error", errorCode: "context_length" });
		expect(providerError(body)).toEqual({ errorType: "invalid_request_error", errorCode: "context_length" });
		expect(providerError(`429 slow down ${MARKER}`)).toEqual({ errorStatus: 429 });
		expect(providerError(`400 ${JSON.stringify({ error: { type: `bad ${MARKER}`, code: `also ${MARKER}` } })}`)).toEqual({ errorStatus: 400 });
		expect(providerError(MARKER)).toEqual({});
	});
});

describe("the daily log files", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await tempDir();
	});
	afterEach(() => removeDir(dir));

	const names = async () => (await readdir(join(dir, "logs"))).sort();
	const DAY = 86_400_000;
	const start = Date.parse("2026-12-01T12:00:00Z");

	it("writes one file per day and keeps 7 days", async () => {
		const files = new LogFiles(dir);
		for (let day = 0; day < 10; day++) files.append(start + day * DAY, `{"day":${day}}`);
		await files.flush();
		expect(await names()).toEqual(["04", "05", "06", "07", "08", "09", "10"].map((d) => `diagnostics-2026-12-${d}-0001.jsonl`));
		expect(await readFile(join(dir, "logs", "diagnostics-2026-12-10-0001.jsonl"), "utf8")).toBe('{"day":9}\n');
	});

	it("never holds more than the total size, removing the oldest first, and goes on after a restart", async () => {
		const limits = { maxBytes: 400, partBytes: 100 };
		const line = (n: number) => `${n}`.padStart(39, "0");
		const first = new LogFiles(dir, limits);
		for (let n = 0; n < 20; n++) first.append(start, line(n));
		await first.flush();
		const again = new LogFiles(dir, limits);
		for (let n = 20; n < 23; n++) again.append(start, line(n));
		await again.flush();
		let total = 0;
		let text = "";
		for (const name of await names()) {
			total += (await stat(join(dir, "logs", name))).size;
			text += await readFile(join(dir, "logs", name), "utf8");
		}
		expect(total).toBeLessThanOrEqual(400);
		const kept = text.trim().split("\n").map(Number);
		expect(kept).toEqual(Array.from({ length: kept.length }, (_, i) => 23 - kept.length + i));
	});
});

describe("the events the owners report", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await tempDir();
	});
	afterEach(() => removeDir(dir));

	const written = async (diagnostics: Diagnostics) => {
		await diagnostics.flush();
		const [name] = await readdir(join(dir, "logs"));
		return (await readFile(join(dir, "logs", name!), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
	};

	it("give a connection its level by the new status, with or without an error", async () => {
		const diagnostics = new Diagnostics(dir);
		const statuses = ["off", "unknown", "connecting", "connected", "rejected", "disconnected", "reconnecting"];
		for (const to of statuses) diagnostics.connection({ kind: "mcp", from: "connected", to });
		expect((await written(diagnostics)).map((e) => e.level)).toEqual(["info", "info", "info", "info", "warn", "warn", "warn"]);
	});

	it("keep the call id of an MCP failure whose id has two parts", async () => {
		const diagnostics = new Diagnostics(dir);
		diagnostics.mcpFailure({ chatId: 1, toolCallId: "call_a|fc_b", server: "notes", tool: "search" });
		expect((await written(diagnostics))[0]).toMatchObject({ toolCallId: "call_a" });
	});
});
