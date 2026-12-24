import type { MemoryEntryView } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { toolLabel, toolSummary } from "../../lib/tools.ts";
import { ago, emptyFilter, emptyMemoryForm, entryMeta, fieldsOf, formOf, listFrame, memorySummary, parseSubjects, reviewHeading, validateMemoryForm } from "./memory-lib.ts";

const LIMITS = { titleMax: 120, bodyMaxBytes: 4096, subjectsMax: 10, subjectMax: 200, maxEntries: 2000 };

describe("Settings → Memory helpers", () => {
	it("builds the list request from the filter (current = the server's default)", () => {
		expect(listFrame(emptyFilter())).toEqual({ type: "memory_list", limit: 200 });
		expect(listFrame({ query: "  nginx  ", kind: "fact", subject: " nas ", status: "archived" }, 50)).toEqual({ type: "memory_list", query: "nginx", kind: "fact", subject: "nas", status: "archived", limit: 50 });
		expect(listFrame({ ...emptyFilter(), status: "all" })).toMatchObject({ status: "all" });
	});

	it("parses subjects: comma or newline separated, trimmed, unique", () => {
		expect(parseSubjects("nas, db-1,\n nas ,, root@10.0.0.5:2222")).toEqual(["nas", "db-1", "root@10.0.0.5:2222"]);
		expect(parseSubjects("   ")).toEqual([]);
	});

	it("validates the form like the server (except the secret check, which only the server makes)", () => {
		expect(validateMemoryForm(emptyMemoryForm(), LIMITS)).toEqual({ title: "a short title is needed", body: "say what to remember" });
		const ok = { kind: "feedback" as const, title: "Ask before restarts", body: "Always ask first.", subjects: "db-1" };
		expect(validateMemoryForm(ok, LIMITS)).toEqual({});
		expect(validateMemoryForm({ ...ok, title: "x".repeat(121) }, LIMITS).title).toMatch(/at most 120/);
		expect(validateMemoryForm({ ...ok, body: "é".repeat(2049) }, LIMITS).body).toMatch(/at most 4096 bytes \(4098 now\)/);
		expect(validateMemoryForm({ ...ok, subjects: Array.from({ length: 11 }, (_, i) => `h${i}`).join(",") }, LIMITS).subjects).toMatch(/at most 10/);
		expect(fieldsOf({ ...ok, title: "  Ask   before\nrestarts ", subjects: "a, b, a" })).toEqual({ kind: "feedback", title: "Ask before restarts", body: "Always ask first.", subjects: ["a", "b"] });
	});

	it("round-trips an entry through the form, and describes it in one line", () => {
		const e: MemoryEntryView = { id: "m-1", kind: "reference", title: "Grafana", body: "https://grafana.lan", subjects: ["nas", "db-1"], source: "unattended", status: "unverified", createdAt: 0, updatedAt: 1_000_000 };
		expect(formOf(e)).toEqual({ kind: "reference", title: "Grafana", body: "https://grafana.lan", subjects: "nas, db-1" });
		expect(entryMeta(e, 1_000_000 + 3 * 3_600_000)).toBe("Reference · nas, db-1 · by an unattended run · 3 h ago");
		expect(ago(0, 30_000)).toBe("just now");
		expect(ago(0, 90 * 86_400_000)).toBe("1970-01-01");
	});

	it("menu summary, review heading and tool labels", () => {
		expect(memorySummary(undefined)).toEqual({ text: "…" });
		expect(memorySummary({ active: 4, unverified: 0 })).toEqual({ text: "4" });
		expect(memorySummary({ active: 4, unverified: 2 })).toEqual({ text: "4 · 2 to review", tone: "amber" });
		expect(reviewHeading({ kind: "memory", title: "Backups (fact)" })).toEqual({ label: "Memory", title: "Backups (fact)" });
		expect(reviewHeading({ kind: "incident", title: "disk full" })).toEqual({ label: "Incident", title: "disk full" });
		expect(reviewHeading({ kind: "note", title: "n" }).label).toBe("Note");
		expect(toolLabel("memory_save")).toBe("Remember");
		expect(toolSummary("memory_search", { query: "nginx", subject: "web-1" })).toBe("nginx subject=web-1");
		expect(toolSummary("memory_search", {})).toBe("all");
		expect(toolSummary("memory_save", { id: "m-1", title: "x" })).toBe("m-1 x");
		expect(toolSummary("memory_forget", { id: "m-1", reason: "wrong" })).toBe("m-1 — wrong");
	});
});
