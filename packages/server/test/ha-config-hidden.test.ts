/**
 * What the whole of an item hides is hidden in every view of a part of it: `get` with a path, the outline, the card's
 * changes and the diff of a change. And a text that was not shown is only written over on purpose.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GuardVerdict } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { redactText } from "../src/guard/redact.ts";
import { homeCard } from "../src/ha/approval-line.ts";
import { loadOrCreateItemKey } from "../src/ha/config-tool.ts";
import { applyEdits, pointerOf, revisionOf, seenOf } from "../src/ha/document.ts";
import { SettingsStore } from "../src/store/settings.ts";
import { ACTORS, type MockHa, setup, TEST_KEY } from "./ha-tools-rig.ts";

type Call = Awaited<ReturnType<typeof setup>>["call"];

const VAULT = "tulip-orchard-9";
const redact = (text: string) => redactText(text).replaceAll(VAULT, "***");
const verdict: GuardVerdict = { action: "ask", class: "write", rule: "r", reason: "r" };

/** Every one of these is hidden in the whole item; no view may show one. */
const SECRETS = [
	"zq-password", "zq-apikey", "zq-header", "zq-list-a", "zq-list-b", "zq-nested", "zq-object", "zq-deep", "zq-pair-after", "zq-pair-before", "zq-pair-apart", "zq-pair-object", "zq-pair-list",
	"zq-urlpass", "zq-inline", "zq-markdown", "zq-slash", "zq-pem-body", "zq-netrc", VAULT,
	// Numbers only the text of the whole takes, with the list they stand in.
	"zq-token", "83920174", "zq-login", "72615343", "zq-patch",
];

const document = () => ({
	title: "Home",
	views: [{
		title: "A",
		cards: [
			{ type: "custom:cam", password: "zq-password", api_key: "zq-apikey", headers: { Authorization: "Basic zq-header" } },
			{ type: "x", opts: { secrets: ["zq-list-a", "zq-list-b", ["zq-nested"]] } },
			{ type: "x", secrets: { first: "zq-object", more: [{ note: "zq-deep" }] } },
		],
	}],
	env: [
		{ name: "DB_PASSWORD", value: "zq-pair-after" },
		{ value: "zq-pair-before", name: "API_KEY" },
		{ Name: "SMTP_PASS", note: "between", Value: "zq-pair-apart" },
		{ name: "WIFI_PSK", value: { current: "zq-pair-object" } },
		{ name: "MYSQL_PWD", value: ["zq-pair-list"] },
	],
	url: "http://admin:zq-urlpass@cam.local/x",
	message: "password=zq-inline now",
	markdown: { content: "# Wifi\npassword: zq-markdown\n" },
	"a/b~c": { token: "zq-slash" },
	lines: ["-----BEGIN PRIVATE KEY-----", "zq-pem-body", "-----END PRIVATE KEY-----"],
	netrc: "machine cam.local login me password zq-netrc",
	note: VAULT,
	mixed: { tokens: ["zq-token", 83920174], credentials: ["zq-login", 72615343], counts: { dailyAiTokens: 4096 } },
	// An object shaped like a patch operation: its whole value is taken, so there is nothing at the paths under it.
	patch: { op: "replace", path: "/config/value", value: { label: "zq-patch" } },
});

function pointers(value: unknown, tokens: string[] = []): string[][] {
	const children = value !== null && typeof value === "object" ? Object.entries(value) : [];
	return [tokens, ...children.flatMap(([key, child]) => pointers(child, [...tokens, key]))];
}

const shownSecrets = (text: string) => SECRETS.filter((secret) => text.includes(secret));
const rig = (board: unknown) => setup((mock) => void mock.dashboards.set("default", board), { redact });
const get = async (call: Call, path: string) => (await call("ha_config", { action: "get", target_id: "default", path })).text;
const revisionIn = (text: string) => /revision: (\w+)/.exec(text)![1]!;
const cardOf = (ha: Awaited<ReturnType<typeof setup>>["ha"], args: Record<string, unknown>) =>
	homeCard(ha, { tool: "ha_config", args, verdict, run: { entry: 1, userId: 1 } }, redact, (id) => ACTORS.get(id), TEST_KEY);
const boardOf = (mock: MockHa) => mock.dashboards.get("default") as ReturnType<typeof document>;

describe("a part of an item", () => {
	it("shows nothing the whole hides, at any pointer", async () => {
		const { call } = await rig(document());
		const whole = await get(call, "");
		expect(whole).not.toContain("Too long");
		expect(shownSecrets(whole)).toEqual([]);
		for (const tokens of pointers(document())) {
			const path = pointerOf(tokens);
			const text = await get(call, path);
			expect(text, path).toContain("revision:");
			expect(shownSecrets(text), path).toEqual([]);
		}
	});

	it("shows a count, hides a number the whole takes, and writes over it only on purpose", async () => {
		const { call } = await rig(document());
		expect(await get(call, "/mixed/counts/dailyAiTokens")).toContain("4096");
		const part = await get(call, "/mixed/tokens/1");
		expect(part).not.toMatch(/^seen:/m);
		expect(part).toContain("replace_hidden");
		const edit = { op: "replace" as const, path: "/mixed/tokens/1", value: 5 };
		expect(() => applyEdits(document(), [edit], redact, TEST_KEY)).toThrow("was not shown to you");
		expect(applyEdits(document(), [{ ...edit, replace_hidden: true }], redact, TEST_KEY).changes).toHaveLength(1);
	});

	it("treats what is missing in the shown item as hidden, on the card too", async () => {
		const { call, ha } = await rig(document());
		expect(await get(call, "/patch/value/label")).toContain("[REDACTED]");
		const args = { action: "edit", target_id: "default", revision: revisionIn(await get(call, "/title")), edits: [{ op: "replace", path: "/patch/value/label", value: "Lamp", replace_hidden: true }] };
		const card = await cardOf(ha, args);
		expect(card.refuse).toBeUndefined();
		expect(card.changes![0]!.before).toBe("[REDACTED]");
	});

	it("tells nothing of a hidden value by the revision, and keeps the key of an install", async () => {
		const item = { password: "4711" };
		expect(revisionOf(TEST_KEY, item)).not.toBe(revisionOf("another-install", item));
		const dir = await mkdtemp(join(tmpdir(), "jeffi-item-key-"));
		const open = () => SettingsStore.open(dir);
		const first = open();
		const key = loadOrCreateItemKey(first);
		expect(key.length).toBeGreaterThanOrEqual(32);
		first.close();
		const again = open();
		expect(loadOrCreateItemKey(again)).toBe(key);
		again.close();
		await rm(dir, { recursive: true, force: true });
	});

	it("gives no seen for a part with something hidden, and one for a part without", async () => {
		const { call } = await rig(document());
		for (const path of ["/env/0/value", "/env/1", "/views/0/cards/1/opts/secrets/0", "/lines/1", "/url"]) expect(await get(call, path), path).not.toMatch(/^seen:/m);
		expect(await get(call, "/views/0/title")).toMatch(/^seen:/m);
		expect(await get(call, "/env/0/name")).toMatch(/^seen:/m);
	});

	it("is not shown more of in the outline of a long item", async () => {
		const board = { env: [{ name: "PIN_PASSWORD", value: 918273645 }], secrets: [12345678901, "zq-list-a"], auth: [{ title: "zq-object" }], filler: "x".repeat(20_000) };
		const { call } = await rig(board);
		for (const path of ["", "/env/0", "/secrets", "/auth"]) {
			const text = await get(call, path);
			expect(shownSecrets(text), path).toEqual([]);
			expect(text, path).not.toContain("918273645");
			expect(text, path).not.toContain("12345678901");
		}
	});

	it("is not shown more of on the card, on either side, nor in the answer's diff", async () => {
		const { call, ha } = await rig(document());
		const revision = revisionIn(await get(call, ""));
		const edits = [
			{ op: "replace", path: "/env/0/value", value: "zq-new-1", replace_hidden: true },
			{ op: "replace", path: "/env/1/value", value: "zq-new-2", replace_hidden: true },
			{ op: "replace", path: "/views/0/cards/1/opts/secrets/0", value: "zq-new-3", replace_hidden: true },
			{ op: "add", path: "/env/-", value: { name: "DB_PASSWORD", value: "zq-new-4" } },
			{ op: "add", path: "/views/0/cards/1/opts/secrets/-", value: "zq-new-5" },
		];
		const args = { action: "edit", target_id: "default", revision, edits };
		const card = JSON.stringify((await cardOf(ha, args)).changes);
		expect(card).toContain("/env/0/value");
		expect(shownSecrets(card)).toEqual([]);
		expect(card).not.toContain("zq-new");
		const answer = await call("ha_config", args);
		expect(answer.isError).toBeUndefined();
		expect(shownSecrets(answer.text)).toEqual([]);
		expect(shownSecrets(JSON.stringify(answer.details))).toEqual([]);
	});

	it("keeps a secret out of the lines around a change in the diff", async () => {
		const { call } = await rig({ secrets: ["zq-list-a", "zq-list-b", "zq-nested", "zq-object", "zq-deep"], title: "a" });
		const revision = revisionIn(await get(call, ""));
		const answer = await call("ha_config", { action: "edit", target_id: "default", revision, edits: [{ op: "add", path: "/secrets/3", value: 1 }] });
		expect(answer.text).toContain("Diff:");
		expect(shownSecrets(answer.text)).toEqual([]);
	});

	it("names a place on the card without a hidden name", async () => {
		const { call, ha } = await rig({ secrets: [{ name: "zq-object", on: true }] });
		const revision = revisionIn(await get(call, ""));
		const shown = await cardOf(ha, { action: "edit", target_id: "default", revision, edits: [{ op: "replace", path: "/secrets/0/on", value: false }] });
		expect(shown.changes).toEqual([{ where: "/secrets/0/on — [REDACTED]", before: "true", after: "false" }]);
	});
});

describe("writing over what was not shown", () => {
	const partly = () => ({ link: "http://admin:zq-urlpass@cam.local/x", password: "zq-password", pin_password: 4321 });
	const edit = async (call: Call, edits: unknown[]) => call("ha_config", { action: "edit", target_id: "default", revision: revisionIn(await get(call, "")), edits });

	it.each<[string, Record<string, unknown>]>([
		["replacing a partly hidden short text", { op: "replace", path: "/link", value: "http://cam.local/y" }],
		["removing it", { op: "remove", path: "/link" }],
		["adding over a hidden value", { op: "add", path: "/password", value: "n3w" }],
		["replacing a hidden number", { op: "replace", path: "/pin_password", value: 1 }],
	])("is refused, with how to do it on purpose: %s", async (_what, change) => {
		const { call, mock } = await rig(partly());
		const answer = await edit(call, [change]);
		expect(answer.isError).toBe(true);
		expect(answer.text).toContain("replace_hidden: true");
		expect(boardOf(mock)).toEqual(partly());
	});

	it("sets a new password on purpose", async () => {
		const { call, mock } = await rig(partly());
		expect(await get(call, "/password")).toContain("replace_hidden: true");
		expect((await edit(call, [{ op: "replace", path: "/password", value: "n3w-password", replace_hidden: true }])).isError).toBeUndefined();
		expect(boardOf(mock)).toMatchObject({ password: "n3w-password" });
	});

	it("still needs the seen of a long text, which replace_hidden does not stand for", async () => {
		const { call } = await rig(document());
		const answer = await edit(call, [{ op: "replace", path: "/markdown/content", value: "x", replace_hidden: true }]);
		expect(answer.isError).toBe(true);
		expect(await get(call, "/markdown/content")).toContain("cannot be replaced or removed here");
	});
});

describe("a change", () => {
	it("that replaces an item with the same is refused, before asking too", async () => {
		const board = { views: [{ title: "Old" }] };
		const { call, ha } = await rig(board);
		const whole = await get(call, "");
		const args = { action: "dashboard_set", target_id: "default", config: board, revision: revisionIn(whole), seen: /seen: (\w+)/.exec(whole)![1] };
		expect((await cardOf(ha, args)).refuse).toContain("changes nothing");
		expect((await call("ha_config", args)).text).toContain("changes nothing");
	});

	it("is not asked about when the item cannot be read for the card", async () => {
		const { ha } = await rig({ views: [] });
		ha.readDashboard = async () => {
			throw new Error("did not answer in time");
		};
		const args = { action: "edit", target_id: "default", revision: "r", edits: [{ op: "add", path: "/a", value: 1 }] };
		expect((await cardOf(ha, args)).refuse).toContain("could not be read from Home Assistant");
		ha.status = () => ({ connected: false }) as ReturnType<typeof ha.status>;
		expect((await cardOf(ha, args)).refuse).toContain("not connected");
		// An account the tool refuses is told nothing here.
		const other = await homeCard(ha, { tool: "ha_config", args, verdict, run: { entry: 1, userId: 4 } }, redact, (id) => ACTORS.get(id), TEST_KEY);
		expect(other.refuse).toBeUndefined();
	});

	it("keeps each edit's own value on the card when a later edit changes inside it", () => {
		const item = { l: [{ a: 1 }] };
		const value = { l: [{ a: 5 }] };
		const { changes } = applyEdits(item, [{ op: "replace", path: "", value, seen: seenOf(TEST_KEY, "", item) }, { op: "replace", path: "/l/0/a", value: 9 }], redactText, TEST_KEY);
		expect(changes[0]!.after).toEqual({ l: [{ a: 5 }] });
		expect(value).toEqual({ l: [{ a: 5 }] });
	});
});
