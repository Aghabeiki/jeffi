// Guard safety net for the clean-up batches: every row of the four command corpora goes through the whole guard
// (chat and unattended, lab and prod) and the verdict must equal the recorded one, byte for byte.
// Regenerate on purpose only: UPDATE_GUARD_SNAPSHOT=1 npx vitest run --project unit verdict-snapshot
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { GuardVerdict, HostTier } from "@jeffi/shared/protocol";
import { createGuard } from "../../src/guard/index.ts";
import { loadJsonl } from "./helpers.ts";

const CORPORA = ["ops-commands.jsonl", "everyday-commands.jsonl", "labelled-commands.jsonl", "adversarial-commands.jsonl"] as const;
const SNAPSHOT = new URL("./data/verdict-snapshot.json", import.meta.url);
const CELLS = [
	["chat", "lab", "interactive"],
	["chat", "prod", "interactive"],
	["unattended", "lab", "unattended"],
	["unattended", "prod", "unattended"],
] as const;

const guard = createGuard({ auditDir: join(mkdtempSync(join(tmpdir(), "guard-snap-")), "audit"), dataDir: "/var/lib/jeffi" });

function verdicts(command: string): Record<string, Pick<GuardVerdict, "action" | "class" | "rule" | "reason" | "hint">> {
	const out: Record<string, Pick<GuardVerdict, "action" | "class" | "rule" | "reason" | "hint">> = {};
	for (const [label, tier, origin] of CELLS) {
		const v = guard.evaluate({ tool: "bash", arguments: { command }, host: { name: `${tier}-1`, tier: tier as HostTier, tags: [] }, origin, conversationId: "c1", callId: "k1" });
		out[`${label}/${tier}`] = { action: v.action, class: v.class, rule: v.rule, reason: v.reason, ...(v.hint === undefined ? {} : { hint: v.hint }) };
	}
	return out;
}

const commandsOf = (file: string): string[] => [...new Set(loadJsonl<{ command: string }>(file).map((r) => r.command))];
const update = process.env.UPDATE_GUARD_SNAPSHOT === "1";
const recorded: Record<string, Record<string, unknown>> = update ? {} : JSON.parse(readFileSync(SNAPSHOT, "utf8"));

describe("guard verdict snapshot", () => {
	for (const file of CORPORA) {
		it(`${file}: every verdict equals the recorded one`, () => {
			const live: Record<string, unknown> = {};
			for (const command of commandsOf(file)) live[command] = verdicts(command);
			if (update) {
				recorded[file] = live;
				if (file === CORPORA[CORPORA.length - 1]) writeFileSync(SNAPSHOT, `${JSON.stringify(recorded, null, "\t")}\n`);
				return;
			}
			expect(Object.keys(live).length).toBeGreaterThan(50);
			expect(live).toEqual(recorded[file]);
		});
	}
});
