/** The "similar entry" hint: only for titles that really overlap. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MemoryStore } from "../src/memory/memory-store.ts";

const similar = (held: string, title: string): boolean => {
	const memory = new MemoryStore({ dataDir: mkdtempSync(join(tmpdir(), "similar-")) });
	memory.create({ kind: "fact", title: held, body: "b", subjects: [] }, { source: "agent", status: "active" });
	const found = memory.similar({ title }).length === 1;
	memory.close();
	return found;
};

describe("MemoryStore.similar", () => {
	it.each([
		["Prefers journalctl over log files", "Prefers journalctl for logs"],
		["Nightly backup of the NAS", "NAS backup runs nightly"],
		["Backup", "Backup of the router"],
		["Always ask before restarting postgres", "Restarts of postgres: asked first"],
		["Restart the router", "Router"],
		["یادداشت پشتیبان شبانه", "پشتیبان شبانه روتر"],
	])("reports %j for %j", (held, title) => {
		expect(similar(held, title)).toBe(true);
	});

	it.each([
		// One word of three in common.
		["Server incident: backup rule", "Budget rule: groceries"],
		// Only common words in common.
		["What the owner does after work", "Where does the dog go after that"],
		// Two words, but less than half of the shorter title.
		["Kitchen light schedule for summer holiday weeks", "Kitchen light sensor battery warranty store"],
		["Router", "Printer"],
		// One word is half of a two-word title, and still only one.
		["Budget rule", "Backup rule"],
		["The one for all", "All of the above"],
	])("does not report %j for %j", (held, title) => {
		expect(similar(held, title)).toBe(false);
	});
});
