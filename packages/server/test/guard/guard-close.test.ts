import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createGuard } from "../../src/guard/index.ts";
import type { AuditRecord } from "../../src/guard/types.ts";

describe("Guard.close", () => {
	it("a record written right before shutdown is on disk when close() resolves", async () => {
		const dir = mkdtempSync(join(tmpdir(), "guard-close-"));
		const guard = createGuard({ auditDir: join(dir, "audit") });
		const at = Date.UTC(2026, 11, 7, 12);
		guard.audit({ kind: "outcome", at, callId: "last", conversationId: "c", isError: false, durationMs: 1 } as AuditRecord);
		await guard.close?.();
		expect(readFileSync(join(dir, "audit", "audit-2026-12-07.jsonl"), "utf8")).toContain('"callId":"last"');
	});
});
