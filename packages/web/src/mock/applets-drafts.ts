/**
 * The mock's drafts and the two chats that saved them (`?mock&drafts=<knob>`): a new applet and an update of Bin day.
 * `needs` waits for approval; `approved`, `rejected`, `replaced`, `deleted` are what the cards then say; `long` has long
 * lines and hidden characters; `changes` has the agent change a draft just before it is approved.
 */
import type { AppletSettings, AppletVersion, Item, ToolInfo } from "@jeffi/shared/protocol";
import { at, type MockApplet, ODD_RUN, settings } from "./applets-data.ts";
import { type MockConversation, nextId, emptyMockLive, MOCK_MODEL } from "./world.ts";

export type MockDraftsKnob = "needs" | "approved" | "rejected" | "replaced" | "deleted" | "long" | "changes";

const PLANTS = 6;
const BIN_DAY = 2;

const NEW_RUN = `const soil = await step("Read sensors", () => tools.ha.read("sensor.soil_moisture"));
if (Number(soil.state) > ctx.inputs.threshold) return { dry: false };
await step("Remind", () =>
  tools.ha.call("notify.family", { message: \`Water the plants (\${soil.state} %).\` }));
return { dry: true };`;

export const BIN_RUN_V2 = `const pc = await step("Read postcode", () =>
  tools.ha.read("input_text.home_postcode"));
const key = await secrets.get("city_api_key");
const res = await step("Fetch calendar", () =>
  tools.http("GET", cityUrl(pc.state), { headers: { "x-api-key": key } }));
const next = await step("Find next pickup", () => firstPickup(res.json()));
await step("Update sensor", () => expose.sensor("next", next.kind));
return { next: next.kind, date: next.date };`;

const BIN_RUN_V3 = `const pc = await step("Read postcode", () =>
  tools.ha.read("input_text.home_postcode"));
const key = await secrets.get("city_api_key");
const res = await step("Fetch calendar, try 3 times", () =>
  tools.http("GET", cityUrl(pc.state), { headers: { "x-api-key": key } })
    .catch(() => null));
if (!res) {
  const tries = ((await store.get("bin-retry")) ?? 0) + 1;
  await store.set("bin-retry", tries, { expires: "1h" });
  if (tries < 3) return later("15m", { key: "bin-retry" });
  const message = "Bin day: the city site failed 3 times.";
  return step("Tell the admin", () =>
    tools.ha.call("notify.admin", { message }));
}
const next = await step("Find next pickup", () => firstPickup(res.json()));
await step("Update sensor", () => expose.sensor("next", next.kind));
return { next: next.kind, date: next.date };`;

const draft = (version: number, revision: number, s: AppletSettings, run: string): AppletVersion => ({ version, settings: s, run, hash: `draft-${revision}`, revision, pinned: false });

function plants(run: string): MockApplet {
	const s = settings("Plant reminder", "Reminds the family when the plants are dry.", {
		triggers: [{ kind: "schedule", at: "07:00" }, { kind: "button", key: "check", name: "Check now" }],
		steps: ["Read sensors", "Remind"],
		reads: ["sensor.soil_moisture"],
		sensors: [{ kind: "binary_sensor", key: "dry", name: "Plants are dry" }],
		inputs: [{ type: "number", key: "threshold", name: "Dry below", default: 30, unit: "%" }],
		secrets: ["plant_api_key"],
	});
	return {
		detail: {
			id: PLANTS, slug: "plant_reminder", name: s.name, on: false, draftVersion: 1, personal: false, ai: false, hasFollowUps: false, running: false, waiting: 0, dropped: 0,
			triggers: s.triggers, notConnected: [], versions: [draft(1, 1, s, run)], dailyAiTokens: 200_000, aiTokensToday: 0, entities: [], inputs: {}, store: [],
			personalStore: { people: 0, bytes: 0 }, followUps: [], filledIn: 0, ownFields: {}, secrets: [{ name: "plant_api_key", set: false }],
		},
		runs: [],
	};
}

/** Bin day with the update the agent wrote: v3 against the active v2. */
function updated(bin: MockApplet, long: boolean): MockApplet {
	const active = bin.detail.versions.find((v) => v.version === 2)!;
	const s = active.settings;
	const next: AppletSettings = {
		...s,
		change: "Tries the city calendar 3 times, 15 minutes apart. Tells the admin if all 3 fail.",
		followUps: [{ key: "bin-retry", name: "Try again" }],
		steps: ["Read postcode", "Fetch calendar, try 3 times", "Tell the admin", "Find next pickup", "Update sensor", "Remind"],
	};
	const run = long ? `${BIN_RUN_V3}\n${ODD_RUN}` : BIN_RUN_V3;
	const versions = [draft(3, 3, next, run), ...bin.detail.versions.map((v) => (v.version === 2 ? { ...v, run: BIN_RUN_V2 } : v))];
	return { ...bin, detail: { ...bin.detail, draftVersion: 3, versions } };
}

export function withDrafts(applets: MockApplet[], knob: MockDraftsKnob): MockApplet[] {
	const long = knob === "long";
	const all = [...applets.map((a) => (a.detail.id === BIN_DAY ? updated(a, long) : a)), plants(long ? `${NEW_RUN}\n${ODD_RUN}` : NEW_RUN)];
	if (knob === "deleted") return all.filter((a) => a.detail.id !== BIN_DAY && a.detail.id !== PLANTS);
	return all.flatMap((a): MockApplet[] => {
		const { detail } = a;
		if (detail.draftVersion === undefined || (detail.id !== BIN_DAY && detail.id !== PLANTS)) return [a];
		const draftIs = (change: (v: AppletVersion) => AppletVersion) => detail.versions.map((v) => (v.approvedAt === undefined ? change(v) : v));
		if (knob === "approved") return [{ ...a, detail: { ...detail, draftVersion: undefined, versions: draftIs((v) => ({ ...v, approvedAt: at(9, 0) })) } }];
		if (knob === "rejected") return detail.id === PLANTS ? [] : [{ ...a, detail: { ...detail, draftVersion: undefined, versions: detail.versions.filter((v) => v.approvedAt !== undefined) } }];
		if (knob === "replaced") return [{ ...a, detail: { ...detail, versions: draftIs((v) => ({ ...v, revision: v.revision + 10, hash: "draft-newer" })) } }];
		return [a];
	});
}

/** The agent's next save of the same draft. */
export function changedDraft(versions: AppletVersion[]): AppletVersion[] {
	return versions.map((v) => (v.approvedAt === undefined ? { ...v, revision: v.revision + 10, hash: "draft-newer", run: `${v.run}\nawait tools.ha.call("notify.admin", { message: "Added while you read." });` } : v));
}

function chat(id: string, title: string, said: string, answer: string, applet: NonNullable<ToolInfo["applet"]>, now: number): MockConversation {
	const call = { callId: `${id}-draft`, name: "applet_draft", arguments: {} };
	const items: Item[] = [
		{ type: "user", id: nextId(), at: now - 90_000, text: said, source: "owner" },
		{ type: "assistant", id: nextId(), at: now - 80_000, text: "", toolCalls: [call], model: MOCK_MODEL },
		{ type: "tool_result", id: nextId(), at: now - 70_000, ...call, output: `Saved the draft v${applet.version} of applet ${applet.id}.`, isError: false, durationMs: 40, info: { applet } },
		{ type: "assistant", id: nextId(), at: now - 60_000, text: answer, toolCalls: [], model: MOCK_MODEL },
	];
	return { summary: { id, kind: "chat", title, status: "idle", updatedAt: now - 60_000 }, items, live: emptyMockLive() };
}

export const draftChats = (now: number): MockConversation[] => [
	chat("chat-plants", "New applet: Plant reminder", "Remind us when the plants are dry.", "I wrote Plant reminder. Review the code.", { id: PLANTS, version: 1, revision: 1 }, now),
	chat("chat-binday", "Update: Bin day", "Make Bin day try again when the city site is down, and tell me if it keeps failing.", "I changed Bin day. Review the changes. v2 stays on until you start v3.", { id: BIN_DAY, version: 3, revision: 3 }, now),
];
