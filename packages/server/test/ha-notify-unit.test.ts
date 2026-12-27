/** `ha_control` sends a phone notification: what goes out, what is refused before asking and when it runs, and the card. */
import { describe, expect, it } from "vitest";
import { homeCard } from "../src/ha/approval-line.ts";
import { boundChanges } from "../src/approvals/card-changes.ts";
import { redactText } from "../src/guard/redact.ts";
import { ACTORS, setup, TEST_KEY } from "./ha-tools-rig.ts";

const PHONES = { notify: { mobile_app_pixel_8: {}, mobile_app_tablet: {}, send_message: {}, everyone: {} } };
const rig = (options: Parameters<typeof setup>[1] = {}) => setup((mock) => void (mock.services = structuredClone(PHONES)), options);
type Rig = Awaited<ReturnType<typeof rig>>;
const note = (over: Record<string, unknown> = {}) => ({ service: "notify.mobile_app_pixel_8", data: { message: "Test from Jeffi", title: "Test" }, ...over });
const calls = (r: Rig) => r.mock.commands.filter((c) => c.type === "call_service");
const card = (r: Rig, args: Record<string, unknown>) =>
	homeCard(r.ha, { tool: "ha_control", args, verdict: { action: "ask", class: "destructive", rule: "actor.notify", reason: "r" }, run: { entry: 1, userId: 1 } }, redactText, (id) => ACTORS.get(id), TEST_KEY);

const REFUSED: [string, Record<string, unknown>, string][] = [
	["nested data", note({ data: { message: "hi", data: { actions: [] } } }), "`data.data` is not possible: only `message` and `title` are possible here"],
	["a target", note({ data: { message: "hi", target: "x" } }), "`data.target` is not possible: only `message` and `title`"],
	["a command", note({ data: { message: " command_dnd " } }), "could take this message as a command"],
	["a location request", note({ data: { message: "request_location_update" } }), "as a command"],
	["speech", note({ data: { message: "tTs" } }), "as a command"],
	["no data", note({ data: undefined }), "`data.message` must be a text of 1 to 1000 characters"],
	["an empty message", note({ data: { message: "" } }), "1 to 1000"],
	["a message of blanks", note({ data: { message: " \n " } }), "`data.message` is empty"],
	["a number", note({ data: { message: 5 } }), "1 to 1000"],
	["a long message", note({ data: { message: "a".repeat(1001) } }), "1 to 1000"],
	["a long title", note({ data: { message: "hi", title: "a".repeat(101) } }), "`data.title` must be a text of at most 100"],
	["a secret in the message", note({ data: { message: "token ghp_abcdefghijklmnopqrstuvwxyz0123456789" } }), "`data.message` holds something that reads as a secret"],
	["a secret in the title", note({ data: { message: "hi", title: "ghp_abcdefghijklmnopqrstuvwxyz0123456789" } }), "`data.title` holds something that reads as a secret"],
	["an entity", note({ entity_id: "light.kitchen" }), "takes no entity_id and no area_id"],
	["an area", note({ area_id: "kitchen" }), "takes no entity_id and no area_id"],
	["another notify service", note({ service: "notify.everyone" }), "`notify.everyone` is not available here"],
	["another notify service with an entity", note({ service: "notify.everyone", entity_id: "light.kitchen" }), "`notify.everyone` is not available here"],
	["two domains", note({ domain: "light" }), "differ"],
];

describe("sending a notification", () => {
	it("makes one call with exactly the message and title, and claims no arrival", async () => {
		const r = await rig();
		const out = await r.call("ha_control", { domain: "Notify", service: " Mobile_App_Pixel_8 ", data: { message: "Test from Jeffi", title: "Test" } });
		expect(out.text).toBe("Home Assistant accepted the notification for notify.mobile_app_pixel_8. Whether it arrived is not known.");
		expect(out.details?.info?.ha).toEqual({ kind: "control" });
		expect(calls(r)).toHaveLength(1);
		const { id: _id, ...sent } = calls(r)[0]!;
		expect(sent).toEqual({ type: "call_service", domain: "notify", service: "mobile_app_pixel_8", service_data: { message: "Test from Jeffi", title: "Test" } });
	});

	it("takes 1,000 characters of message and 100 of title", async () => {
		const r = await rig();
		const data = { message: "é".repeat(999) + "😀", title: "t".repeat(100) };
		expect((await r.call("ha_control", note({ data }))).isError).toBeUndefined();
		expect(calls(r)[0]!.service_data).toEqual(data);
	});

	it.each(REFUSED)("sends nothing with %s", async (_what, args, why) => {
		const r = await rig();
		const out = await r.call("ha_control", args);
		expect(out.isError).toBe(true);
		expect(out.text).toContain(why);
		expect(calls(r)).toEqual([]);
	});

	it.each<[string, number | null, Record<string, unknown>, Record<string, unknown>]>([
		["a member", 2, {}, {}],
		["no person", null, {}, {}],
		["a household chat", 1, {}, { visibility: "household" }],
		["voice", null, { satelliteAreaId: "kitchen" }, {}],
		["an unattended run", 1, {}, { origin: "unattended" }],
		["a sub-agent", 1, {}, { kind: "subagent" }],
	])("is refused by the tool itself for %s", async (_who, userId, run, meta) => {
		const r = await rig();
		Object.assign(r.meta, meta);
		const out = await r.call("ha_control", note(), userId, run);
		expect(out.text).toBe("Failed: only an admin's own chat can send a notification");
		expect(calls(r)).toEqual([]);
	});

	it("says after a timeout that it may have been sent", async () => {
		const r = await rig({ serviceTimeoutMs: 20 });
		r.mock.notifyFails = "silent";
		const out = await r.call("ha_control", note());
		expect(out.isError).toBe(true);
		expect(out.text).toBe("Home Assistant did not confirm the notification for notify.mobile_app_pixel_8. It may have been sent. Do not send it again.");
	});

	it("says it plainly when Home Assistant refuses", async () => {
		const r = await rig();
		r.mock.notifyFails = "refused";
		const out = await r.call("ha_control", note());
		expect(out.text).toContain("Home Assistant refused the request");
		expect(out.text).not.toContain("may have been sent");
	});
});

describe("the card of a notification", () => {
	it("names the phone and shows the title and the whole message", async () => {
		const r = await rig();
		const message = `Line one\n${"long ".repeat(190)}end`;
		const made = await card(r, note({ data: { message, title: "Test" } }));
		expect(made).toEqual({
			home: { line: "Send a notification to the phone “pixel 8” (notify.mobile_app_pixel_8)", always: "message" },
			changes: [{ where: "Title", after: "Test" }, { where: "Message", after: message }],
			whole: true,
		});
		expect(boundChanges(made.changes!, redactText)).toEqual({ changes: made.changes });
	});

	it("marks an invisible character", async () => {
		const r = await rig();
		const made = await card(r, note({ data: { message: "pay\u202Ethis" } }));
		expect(boundChanges(made.changes!, redactText).changes).toEqual([{ where: "Message", after: "pay⟨U+202E⟩this" }]);
	});

	it.each(REFUSED)("refuses before asking: %s", async (_what, args, why) => {
		const r = await rig();
		const made = await card(r, args);
		expect(made.refuse).toContain(why);
		expect(made.changes).toBeUndefined();
	});

	it("finds a phone added after the connection, in the card and in the tool", async () => {
		const r = await rig();
		r.mock.services.notify!.mobile_app_new = {};
		expect((await card(r, note({ service: "notify.mobile_app_new" }))).refuse).toBeUndefined();
		r.mock.services.notify!.mobile_app_newer = {};
		expect((await r.call("ha_control", note({ service: "notify.mobile_app_newer" }))).isError).toBeUndefined();
	});

	it("refuses an unknown phone, naming the ones there are inside the fence", async () => {
		const r = await rig();
		const refuse = (await card(r, note({ service: "notify.mobile_app_gone" }))).refuse!;
		expect(refuse).toContain("Home Assistant has no service `notify.mobile_app_gone`.");
		expect(refuse).toMatch(/<untrusted[^]*notify\.mobile_app_pixel_8\nnotify\.mobile_app_tablet[^]*<\/untrusted/);
		expect((await r.call("ha_control", note({ service: "notify.mobile_app_gone" }))).isError).toBe(true);
		expect(calls(r)).toEqual([]);
	});

	it("refuses while Home Assistant is away, though its services are still known", async () => {
		const r = await rig();
		for (const socket of r.mock.sockets) socket.terminate();
		await new Promise((resolve) => setImmediate(resolve));
		expect(r.ha.notifyServices()).toContain("mobile_app_pixel_8");
		expect((await card(r, note())).refuse).toContain("Home Assistant is not connected");
	});
});
