import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAuditWriter } from "../../src/guard/audit.ts";
import type { AuditRecord } from "../../src/guard/types.ts";

const record = (n: number, extra = ""): AuditRecord => ({ kind: "outcome", at: Date.UTC(2026, 11, 7, 12), callId: `k${n}`, conversationId: "c", isError: false, durationMs: n, ...(extra ? { note: extra } : {}) }) as AuditRecord;

describe("the audit writer", () => {
	it("appends asynchronously, in the order the records came, and flush() waits for all of them", async () => {
		const dir = join(mkdtempSync(join(tmpdir(), "audit-")), "a", "b");
		const write = createAuditWriter(dir);
		for (let n = 0; n < 300; n++) write(record(n));
		await write.flush();
		const lines = readFileSync(join(dir, "audit-2026-12-07.jsonl"), "utf8").trim().split("\n");
		expect(lines.map((l) => (JSON.parse(l) as { durationMs: number }).durationMs)).toEqual(Array.from({ length: 300 }, (_, n) => n));
	});

	it("does not block the caller on the disk", async () => {
		const dir = mkdtempSync(join(tmpdir(), "audit-"));
		const write = createAuditWriter(dir);
		write(record(1));
		expect(readdirSync(dir)).toEqual([]); // nothing written yet: the append is queued
		await write.flush();
		expect(readdirSync(dir)).toEqual(["audit-2026-12-07.jsonl"]);
	});

	it("redacts when the record is handed over, not when it is written", async () => {
		const dir = mkdtempSync(join(tmpdir(), "audit-"));
		const write = createAuditWriter(dir);
		const r = record(1, "token=supersecret123");
		write(r);
		(r as { note?: string }).note = "changed afterwards";
		await write.flush();
		const text = readFileSync(join(dir, "audit-2026-12-07.jsonl"), "utf8");
		expect(text).not.toContain("supersecret123");
		expect(text).not.toContain("changed afterwards");
	});

	it("reports a failed write once per record, keeps going, and never throws", async () => {
		const errors: string[] = [];
		const write = createAuditWriter("/proc/definitely/not/writable", (m) => errors.push(m));
		expect(() => {
			write(record(1));
			write(record(2));
		}).not.toThrow();
		await write.flush();
		expect(errors).toHaveLength(2);
		expect(errors[0]).toMatch(/audit write failed/);
		const throwing = createAuditWriter("/proc/definitely/not/writable", () => {
			throw new Error("stderr is gone");
		});
		throwing(record(3));
		await expect(throwing.flush()).resolves.toBeUndefined();
	});
});
