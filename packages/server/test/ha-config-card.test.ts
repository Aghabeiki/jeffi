/** The approval card of a configuration change: what it shows changes, when it refuses before asking, and its bounds. */
import type { GuardVerdict } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { boundChanges } from "../src/approvals/card-changes.ts";
import { homeCard } from "../src/ha/approval-line.ts";
import { previewConfigChange } from "../src/ha/config-tool.ts";
import { redactText } from "../src/guard/redact.ts";
import { Refusal } from "../src/ha/tool-support.ts";
import { ACTORS, setup, TEST_KEY } from "./ha-tools-rig.ts";

const verdict: GuardVerdict = { action: "ask", class: "write", rule: "r", reason: "r" };
const DASHBOARD = { views: [{ title: "Kitchen", cards: [{ type: "tile", name: "Lamp", password: "hunter2secret" }] }] };

async function rig() {
	const made = await setup((mock) => {
		mock.dashboards.set("default", structuredClone(DASHBOARD));
		mock.registry.push({ entity_id: "script.from_yaml", unique_id: "from_yaml", platform: "script" });
	});
	const card = (args: Record<string, unknown>) => homeCard(made.ha, { tool: "ha_config", args, verdict, run: { entry: 1 } }, redactText, (id) => ACTORS.get(id), TEST_KEY);
	const cardFor = (userId: number, args: Record<string, unknown>) => homeCard(made.ha, { tool: "ha_config", args, verdict, run: { entry: 1, userId } }, redactText, (id) => ACTORS.get(id), TEST_KEY);
	const revision = async (target_id: string) => /revision: (\w+)/.exec((await made.call("ha_config", { action: "get", target_id })).text)![1]!;
	return { ...made, card, cardFor, revision };
}

describe("approval card of a configuration change", () => {
	it("lists an edit's places with their names, before and after, without the hidden value", async () => {
		const { card, revision } = await rig();
		const shown = await card({ action: "edit", target_id: "default", revision: await revision("default"), edits: [{ op: "replace", path: "/views/0/cards/0/name", value: "Desk" }, { op: "replace", path: "/views/0/cards/0/password", value: "n3wsecret", replace_hidden: true }] });
		expect(shown.home).toEqual({ line: "Change the default dashboard (changes below)" });
		expect(shown.changes).toEqual([
			{ where: "/views/0/cards/0/name — Kitchen › Lamp", before: "Lamp", after: "Desk" },
			{ where: "/views/0/cards/0/password — Kitchen › Desk", before: "[REDACTED]", after: "[REDACTED]" },
		]);
	});

	it("shows what a whole replacement changes", async () => {
		const { card, call } = await rig();
		const text = (await call("ha_config", { action: "get", target_id: "automation.hallway" })).text;
		const shown = await card({ action: "automation_set", target_id: "hallway", config: { alias: "Hall", trigger: [], action: [{ service: "light.turn_on" }, { service: "light.turn_off" }] }, revision: /revision: (\w+)/.exec(text)![1], seen: /seen: (\w+)/.exec(text)![1] });
		expect(shown.changes).toEqual([
			{ where: "/alias", before: "Hallway", after: "Hall" },
			{ where: "/action/1", after: '{\n  "service": "light.turn_off"\n}' },
		]);
	});

	it.each<[string, Record<string, unknown>]>([
		["a stale revision", { action: "edit", target_id: "default", revision: "old", edits: [{ op: "add", path: "/a", value: 1 }] }],
		["a missing seen", { action: "dashboard_set", target_id: "default", config: { views: [] } }],
		["a YAML item", { action: "script_delete", target_id: "from_yaml" }],
	])("refuses before asking: %s", async (_what, args) => {
		const { card } = await rig();
		expect((await card(args)).refuse).toMatch(/^Failed: /);
	});

	it("shows an account the tool refuses nothing of the item, not even why", async () => {
		const { cardFor, revision } = await rig();
		const current = await revision("default");
		const calls: Record<string, unknown>[] = [
			{ action: "edit", target_id: "default", revision: current, edits: [{ op: "replace", path: "/views/0/title", value: "Q" }] },
			{ action: "edit", target_id: "default", revision: "old", edits: [] },
			{ action: "dashboard_set", target_id: "default", config: { views: [] } },
			{ action: "script_delete", target_id: "from_yaml" },
			{ action: "automation_set", target_id: "hallway", config: { alias: "Hall" } },
		];
		// A member limited to a room, and an account that is gone.
		for (const userId of [4, 99]) {
			for (const args of calls) {
				const shown = await cardFor(userId, args);
				expect([shown.changes, shown.refuse], `${userId} ${String(args.action)}`).toEqual([undefined, undefined]);
			}
		}
		// A member with no such limit may not touch a dashboard, and is asked about an automation as the tool would answer.
		expect(await cardFor(6, calls[0]!)).not.toHaveProperty("changes");
		expect((await cardFor(6, calls[4]!)).refuse).toMatch(/^Failed: /);
	});

	it("shows and says nothing when the account may not use the item itself", async () => {
		const { ha } = await rig();
		const may = () => {
			throw new Refusal("not available to this account");
		};
		expect(await previewConfigChange(ha, { action: "automation_set", target_id: "hallway", config: { alias: "Hall" } }, { actor: ACTORS.get(1), may, redact: redactText, key: TEST_KEY })).toEqual({});
	});

	it("keeps the joiners that spell Persian and Indic words", () => {
		// Persian with U+200C (after a letter and after a vowel mark), Devanagari and Malayalam with U+200D after a virama, Bengali with U+200C.
		for (const word of ["می\u200Cروم", "کتاب\u200Cها و خانهٔ\u200Cما", "نمی\u200Cدانَم", "क्\u200Dष", "ന്\u200D", "ক্\u200Cষ"]) {
			const text = word.endsWith("\u200D") ? `${word}റ` : word;
			expect(boundChanges([{ where: text, after: text }], (t) => t).changes[0]).toEqual({ where: text, after: text });
		}
	});

	it.each([
		["in Latin text", "pay\u200Cpal", "pay⟨U+200C⟩pal"],
		["a joiner in Latin text", "a\u200Db", "a⟨U+200D⟩b"],
		["at the end of a Persian word", "می\u200C ", "می⟨U+200C⟩ "],
		["at its start", " \u200Cروم", " ⟨U+200C⟩روم"],
		["twice", "می\u200C\u200Cروم", "می⟨U+200C⟩⟨U+200C⟩روم"],
		["between Persian and Latin", "می\u200Cx", "می⟨U+200C⟩x"],
		["between two scripts", "می\u200Cक", "می⟨U+200C⟩क"],
		["next to Persian digits", "۱۰\u200Cتا", "۱۰⟨U+200C⟩تا"],
		["a zero-width space in Persian", "می\u200Bروم", "می⟨U+200B⟩روم"],
	])("marks a hidden character %s", (_where, text, shown) => {
		expect(boundChanges([{ where: "/a", after: text }], (t) => t).changes[0]!.after).toBe(shown);
	});

	it("makes what is invisible visible, and leaves line breaks, tabs and emoji alone", () => {
		const same = (text: string) => text;
		const hidden = boundChanges([{ where: "/a\u202e", before: "o\u200bk\u200f\u2066\ufeff\u001b\u00ad\rx", after: "a\u200db \u{E0041} \u{1F3F4}\u{E0041}\u{E007F}" }], same).changes[0]!;
		expect(hidden).toEqual({
			where: "/a⟨U+202E⟩",
			before: "o⟨U+200B⟩k⟨U+200F⟩⟨U+2066⟩⟨U+FEFF⟩⟨U+001B⟩⟨U+00AD⟩⟨U+000D⟩x",
			after: "a⟨U+200D⟩b ⟨U+E0041⟩ \u{1F3F4}⟨U+E0041⟩⟨U+E007F⟩",
		});
		// Family, technician with a skin tone, rainbow flag, heart, keycap, the flag of Scotland, an ideograph variant.
		const plain = "\u{1F468}\u200d\u{1F469}\u200d\u{1F467} \u{1F9D1}\u{1F3FD}\u200d\u{1F527} \u{1F3F3}\ufe0f\u200d\u{1F308} \u2764\ufe0f 1\ufe0f\u20e3 \u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F} \u845b\u{E0100}\r\n\tnext";
		expect(boundChanges([{ where: plain, after: plain }], same).changes[0]).toEqual({ where: plain, after: plain });
	});

	it("is bounded, and says when something was shortened", () => {
		const same = (text: string) => text;
		expect(boundChanges([{ where: "/a", after: "x".repeat(16 * 1024) }], same)).not.toHaveProperty("changesCut");
		const long = boundChanges([{ where: "/a", after: "x".repeat(16 * 1024 + 1) }], same);
		expect([long.changes[0]!.after!.length, long.changesCut]).toEqual([16 * 1024 + 1, true]);
		const heavy = boundChanges(Array.from({ length: 9 }, () => ({ where: "/a", after: "z".repeat(10_000) })), same);
		expect(heavy.changes.reduce((n, c) => n + c.after!.length, 0)).toBeLessThan(64 * 1024 + 20);
		expect(boundChanges([{ where: "/a", after: "token=abcdefgh12345678" }], redactText).changes[0]!.after).toContain("[REDACTED]");
	});
});

describe("a bounded card", () => {
	const places = (count: number, side: "before" | "after") => Array.from({ length: count }, (_, i) => ({ where: `/${side}${i}`, [side]: "x" }));

	it("lists removals first", () => {
		const bounded = boundChanges([...places(3, "after"), ...places(2, "before")], (t) => t);
		expect(bounded.changes.slice(0, 3).map((c) => c.where)).toEqual(["/before0", "/before1", "/after0"]);
	});

	it("has a place for every change, or is not asked about", () => {
		for (const side of ["before", "after"] as const) {
			const full = boundChanges(places(50, side), (t) => t);
			expect([full.changes.length, full.unfit, full.changesCut]).toEqual([50, undefined, undefined]);
			expect(boundChanges(places(51, side), (t) => t).unfit).toContain("make smaller edits");
		}
		expect(boundChanges([...places(40, "after"), ...places(11, "before")], (t) => t).unfit).toContain("more changes than fit");
	});

	it("gives the short sides their room first, and refuses a card on which a side gets none", () => {
		const long = (side: "before" | "after", n: number) => Array.from({ length: n }, (_, i) => ({ where: `/l${i}`, [side]: "x".repeat(13_500) }));
		const short = { where: "/service", before: "light.toggle", after: "lock.unlock" };
		const fits = boundChanges([...long("before", 4), short], (t) => t);
		expect(fits.changes.at(-1)).toEqual(short);
		expect(fits).not.toHaveProperty("unfit");
		for (const changes of [[...long("before", 6), short], [...long("after", 6), short]]) {
			const bounded = boundChanges(changes, (t) => t);
			expect(bounded.changes.at(-1)).toEqual(short);
			expect(bounded.unfit).toContain("make smaller edits");
		}
	});
});
