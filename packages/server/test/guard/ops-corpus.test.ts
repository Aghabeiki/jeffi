// The ops corpus: labelled commands across docker, systemd, kubernetes, packages, files, networking,
// databases, git, wrappers and evasions. Each row must classify to exactly its label.
import { describe, expect, it } from "vitest";
import { classifyCommand } from "../../src/guard/classify.ts";
import { loadJsonl, type OpsRow } from "./helpers.ts";

const rows = loadJsonl<OpsRow>("ops-commands.jsonl");

describe("ops corpus", () => {
	it("has at least 150 labelled commands and no duplicates", () => {
		expect(rows.length).toBeGreaterThanOrEqual(150);
		expect(new Set(rows.map((r) => r.command)).size).toBe(rows.length);
	});

	for (const row of rows) {
		it(`[${row.category}] ${row.class}: ${row.command}`, () => {
			const r = classifyCommand(row.command);
			expect({ class: r.class, rule: r.rule }).toMatchObject({ class: row.class });
			expect(r.rule).toMatch(/^[a-z][\w.-]*$/);
			expect(r.reason.length).toBeGreaterThan(10);
			if (r.class !== "read") expect(r.hint, `hint for ${row.command}`).toBeTruthy();
		});
	}
});
