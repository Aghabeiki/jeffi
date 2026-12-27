/**
 * The mock's applets as an admin reads them: the five of the approved frames, with their versions and runs. The knobs
 * (`?applets=<knob>`) put Morning brief into one header state each, or add what the run pages have to hold.
 */
import type { AppletCall, AppletDetail, AppletRunView, AppletSettings, AppletStep, AppletVersion, Json } from "@jeffi/shared/protocol";

export type MockAppletsKnob =
	/** A home's applets (`seed=home`): no server alert triage, and no failed run. */
	| "home"
	| "empty"
	| "long"
	/** Two recently removed applets. */
	| "removed"
	| "noresult"
	/** Header states, on Morning brief. */
	| "draft"
	| "never"
	| "v3"
	| "stopped3"
	| "running"
	| "waiting"
	| "switching"
	| "limit"
	| "offline"
	/** Hall light is on with follow-ups of every kind; Alert triage has a run with 200 calls and a 256 KB log. */
	| "followups"
	| "big"
	/** Morning brief's own model, one that is there or one that is gone; a long line and hidden characters in its code. */
	| "ownmodel"
	| "nomodel"
	| "code"
	/** v4 is approved, v2 active, and only its pin keeps v1. */
	| "oldpin"
	/** No applet secret has a value. */
	| "unset";

export interface MockApplet {
	detail: AppletDetail;
	/** The newest first. */
	runs: AppletRunView[];
}

export const at = (hours: number, minutes: number, daysAgo = 0) => new Date().setHours(hours - daysAgo * 24, minutes, 0, 0);

export const settings = (name: string, description: string, more: Partial<AppletSettings> = {}): AppletSettings => ({
	name,
	description,
	change: "First version",
	triggers: [],
	reads: [],
	sensors: [],
	inputs: [],
	personalFields: [],
	followUps: [],
	secrets: [],
	steps: [],
	limits: { timeoutMs: 10_000, memoryMb: 128, aiCalls: 5, aiTokens: 20_000 },
	...more,
});

const RUN = `const key = \`brief:\${ctx.today}\`;
const fresh = ["button", "manual"].includes(ctx.trigger.kind);
if (!fresh && await store.has(key)) return { brief: await store.get(key) };
const cal = await step("Read calendar", () => tools.ha.call("calendar.get_events",
  { duration: "24:00" }, { target: { entity_id: "calendar.family" }, response: true }));
const wx = await step("Read weather", () => tools.ha.call("weather.get_forecasts",
  { type: "hourly" }, { target: { entity_id: "weather.home" }, response: true }));
const todo = await step("Read reminders", () => tools.ha.call("todo.get_items",
  {}, { target: { entity_id: "todo.reminders" }, response: true }));
const brief = await step("Write a short brief", () =>
  ai.text(\`Write a \${ctx.inputs.length} brief.\`, { data: { cal, wx, todo } }));
await store.set(key, brief, { expires: "24h" });
await expose.sensor("text", brief);
return { brief };`;

const FOR_PERSON = `const { station, gym, note } = person.fields;
return await ai.text("Add 1-2 lines for this person only.",
  { data: { brief: shared.brief, station, gym, note } });`;

/** Lines wider than the page, a call far to the right of three of them, and characters that would not show. */
export const ODD_RUN = `const url = "https://example.org/${"long-segment/".repeat(20)}";
const owner = "\u202enimda\u202c"; // a\u200bb
const gap = 1;\u00a0const next = 2;
const spaced = 1;${" ".repeat(400)}await steal("after spaces");
const noted = 1; /*${"-".repeat(400)}*/ await steal("after a comment");
const signs = 1;${" ;".repeat(200)} await steal("after signs");

return { url, owner };`
	.replaceAll("\\u202e", "\u202e")
	.replaceAll("\\u202c", "\u202c")
	.replaceAll("\\u200b", "\u200b")
	.replaceAll("\\u00a0", "\u00a0");

const version = (n: number, s: AppletSettings, more: Partial<AppletVersion> = {}): AppletVersion => ({ version: n, settings: s, run: "return null;", hash: `h${n}`, revision: n, approvedAt: at(9, 0, 10 - n), pinned: false, ...more });

interface RunSpec {
	id: number;
	at: number;
	/** Absent: it still goes. */
	ms?: number;
	trigger?: [kind: string, data?: Json];
	version?: number;
	test?: boolean;
	error?: string;
	value?: Json;
	steps?: [name: string, at: number, ms: number, status?: AppletStep["status"], detail?: string][];
	calls?: [name: string, step: number | undefined, at: number, ms: number, more?: Partial<AppletCall>][];
	log?: string[];
	ai?: [calls: number, tokens: number];
	parts?: AppletRunView["parts"];
	callsLeftOut?: number;
}

function run(appletId: number, spec: RunSpec): AppletRunView {
	const [kind, data = null] = spec.trigger ?? ["schedule"];
	const [aiCalls, aiTokens] = spec.ai ?? [0, 0];
	const parts = spec.parts ?? [];
	const own = parts.flatMap((p) => (p.own ? [p] : []));
	return {
		id: spec.id,
		appletId,
		version: spec.version ?? 1,
		trigger: { kind, data },
		test: spec.test ?? false,
		startedAt: spec.at,
		...(spec.ms === undefined ? {} : { finishedAt: spec.at + spec.ms, ok: spec.error === undefined }),
		...(spec.error === undefined ? {} : { error: spec.error }),
		value: spec.value ?? null,
		steps: (spec.steps ?? []).map(([name, began, ms, status = "ok", detail]) => ({ name, at: began, ms, status, ...(detail === undefined ? {} : { detail }) })),
		calls: (spec.calls ?? []).map(([name, step, began, ms, more]) => ({ name, ...(step === undefined ? {} : { step }), at: began, ms, ok: true, ...more })),
		callsLeftOut: spec.callsLeftOut ?? 0,
		log: spec.log ?? [],
		aiCalls,
		aiTokens,
		totalAiCalls: own.reduce((n, p) => n + p.aiCalls, aiCalls) + (parts.length - own.length),
		totalAiTokens: own.reduce((n, p) => n + p.aiTokens, aiTokens) + (parts.length - own.length) * 2000,
		parts,
	};
}

const BASE = { on: true, personal: false, ai: false, hasFollowUps: false, running: false, waiting: 0, dropped: 0, notConnected: [], dailyAiTokens: 200_000, aiTokensToday: 0, entities: [], inputs: {}, store: [], personalStore: { people: 0, bytes: 0 }, followUps: [], filledIn: 0, ownFields: {}, secrets: [] };

function applet(id: number, slug: string, versions: AppletVersion[], runs: AppletRunView[], more: Partial<AppletDetail> = {}): MockApplet {
	const active = "activeVersion" in more ? more.activeVersion : versions[0]!.version;
	const current = versions.find((v) => v.version === active) ?? versions[0]!;
	return {
		detail: {
			...BASE,
			id,
			slug,
			name: current.settings.name,
			activeVersion: active,
			personal: current.forPerson !== undefined,
			triggers: current.settings.triggers,
			hasFollowUps: current.settings.followUps.length > 0,
			versions,
			...more,
		},
		runs,
	};
}

export const BRIEF_FIELDS: AppletSettings["personalFields"] = [
	{ type: "text", key: "station", name: "Station" },
	{ type: "weekdays", key: "gym", name: "Gym days" },
	{ type: "text", key: "note", name: "Note" },
];
export const BRIEF = "Good morning. 6 °C, light rain until 10:00. Dentist at 10:30, school run at 15:00. Call the plumber about the boiler.";
export const OWN = "It is Monday, a gym day, so take your bag. Take your lunch from the fridge. Rain until 10:00: wear a coat to Mill Road.";

const PICK = ["disk", "ignore", "service", "network"];

function alertTriage(knob?: MockAppletsKnob): MockApplet {
	const s = settings("Alert triage", "Picks one check for each Home Assistant alert, runs it and tells the admin.", { triggers: [{ kind: "event", event: "jeffi_alert" }], steps: ["Pick a check", "Run the check", "Summarise for the admin", "Tell the admin"] });
	const event: RunSpec["trigger"] = ["event", { title: "Disk usage above 90%", host: "web-1", severity: "warning" }];
	const ok = (id: number, when: number, i: number) =>
		run(1, {
			id,
			at: when,
			ms: 2600,
			version: 2,
			trigger: event,
			value: { check: PICK[i % 4]!, summary: "web-1: / is 91% full. /var/log holds 14 GB, mostly old nginx logs." },
			steps: [["Pick a check", 12, 800], ["Run the check", 840, 500], ["Summarise for the admin", 1360, 1100], ["Tell the admin", 2480, 100]],
			calls: [["ai.choose", 0, 14, 790], ["http GET web-1.lan", 1, 842, 300], ["http GET web-1.lan", 1, 1150, 180], ["ai.text", 2, 1362, 1090], ["ha.call notify.admin", 3, 2482, 90]],
			ai: [2, 3100],
		});
	const history = Array.from({ length: 45 }, (_, i) => ok(145 - i, at(10, 50 - i, i < 6 ? 0 : 1), i));
	const timeout = run(1, {
		id: 146,
		at: at(11, 30),
		ms: 10_000,
		version: 2,
		trigger: event,
		error: "Timed out. The last call may still have happened.",
		steps: [["Pick a check", 12, 800], ["Run the check", 840, 9160, "failed", "Timed out. The last call may still have happened."]],
		calls: [["ai.choose", 0, 14, 790], ["http GET web-1.lan", 1, 842, 9100, { ok: false }]],
		ai: [1, 400],
	});
	const going = run(1, { id: 150, at: Date.now() - 1600, version: 2, trigger: event });
	const big = run(1, {
		id: 149,
		at: at(11, 50),
		ms: 4800,
		version: 2,
		trigger: ["event", { title: "x".repeat(600) }],
		value: "Done.",
		steps: [["Pick a check", 0, 4800]],
		calls: Array.from({ length: 200 }, (_, i): NonNullable<RunSpec["calls"]>[number] => [`ha.read sensor.disk_${i}`, i % 2 ? undefined : 0, i * 20, 12]),
		callsLeftOut: 57,
		log: Array.from({ length: 2600 }, (_, i) => `line ${i}: ${"log text ".repeat(10)}`),
	});
	return applet(1, "alert_triage", [version(2, s), version(1, s)], [going, ...(knob === "big" ? [big] : []), timeout, ok(148, at(11, 42), 0), ...history].sort((a, b) => b.id - a.id), { ai: true, running: true, waiting: 2, dropped: 12 });
}

function binDay(): MockApplet {
	const s = settings("Bin day", "Which bin goes out next, with a reminder the evening before.", {
		triggers: [{ kind: "schedule", at: "18:00" }, { kind: "button", key: "refresh", name: "Refresh" }],
		sensors: [{ kind: "sensor", key: "next", name: "Next bin" }],
		secrets: ["city_api_key"],
		reads: ["input_text.home_postcode"],
		steps: ["Read postcode", "Fetch calendar", "Find next pickup", "Update sensor", "Remind"],
	});
	const whole: RunSpec["steps"] = [["Read postcode", 1, 3], ["Fetch calendar", 4, 312], ["Find next pickup", 321, 2], ["Update sensor", 323, 40], ["Remind", 384, 0, "skipped", "not tonight"]];
	const calls: RunSpec["calls"] = [["ha.read input_text.home_postcode", 0, 1, 3], ["http GET afvalkalender.example.nl", 1, 5, 312], ["expose.sensor next", 3, 324, 30]];
	const failedAt = (id: number, when: number, error: string, more: Partial<RunSpec> = {}) =>
		run(2, { id, at: when, ms: 1200, version: 2, error, steps: [["Read postcode", 1, 3], ["Fetch calendar", 4, 1196, "failed", error]], calls: [["ha.read input_text.home_postcode", 0, 1, 3], ["http GET afvalkalender.example.nl", 1, 5, 1190, { ok: false }]], ...more });
	const test = run(2, {
		id: 205,
		at: at(11, 2),
		ms: 400,
		version: 2,
		test: true,
		trigger: ["manual"],
		value: { next: "paper", date: "2026-12-23", reminded: false },
		steps: whole,
		calls: [
			["ha.read input_text.home_postcode", 0, 1, 3, { answer: '{"entity_id":"input_text.home_postcode","state":"1234AB"}' }],
			["secrets.get city_api_key", undefined, 3, 1],
			["http GET afvalkalender.example.nl", 1, 5, 312, { sent: '{"url":"https://afvalkalender.example.nl/api/1234AB"}', answer: `200, 4198 bytes: ${'{"date":"2026-12-23","type":"paper"},'.repeat(12)}` }],
			["expose.sensor next", 3, 324, 30, { sent: '{"value":"Paper · Wed 23 Dec"}' }],
		],
		log: ["next pickup paper 2026-12-23"],
	});
	const runs = [
		failedAt(206, at(18, 0), "afvalkalender.example.nl answered with an error (503 Service Unavailable)"),
		test,
		failedAt(204, at(16, 0, 1), "InternalError: out of memory"),
		run(2, { id: 203, at: at(12, 40, 1), ms: 900, version: 2, error: "Interrupted by a restart" }),
		failedAt(202, at(3, 0, 1), "Home Assistant is not connected"),
		run(2, { id: 201, at: at(18, 0, 2), ms: 400, version: 2, value: { next: "paper", date: "2026-12-23" }, steps: whole, calls }),
	];
	return applet(2, "bin_day", [version(2, s), version(1, s)], runs, {
		entities: [{ id: "sensor.applet_bin_day_next", name: "Next bin", value: "Paper · Wed 23 Dec", at: at(11, 2) }, { id: "button.applet_bin_day_refresh", name: "Refresh" }, { id: "binary_sensor.applet_bin_day_problem", name: "Problem" }],
		secrets: [{ name: "city_api_key", set: true }],
	});
}

function cheapest(): MockApplet {
	const s = settings("Cheapest power hours", "When power is cheapest today.", { triggers: [{ kind: "schedule", every: "1h" }, { kind: "call" }], sensors: [{ kind: "sensor", key: "hours", name: "Cheapest hours" }], steps: ["Read prices"] });
	const newer = version(2, { ...s, change: "Uses the price service", secrets: ["energy_key"] });
	return applet(3, "cheapest_power_hours", [newer, version(1, s)], [run(3, { id: 301, at: at(19, 0), ms: 400, value: "02:00 to 05:00", steps: [["Read prices", 0, 390]], calls: [["ha.read sensor.energy_prices", 0, 1, 380]] })], {
		activeVersion: 1,
		entities: [{ id: "sensor.applet_cheapest_power_hours_hours", name: "Cheapest hours", value: "02:00 to 05:00", at: at(19, 0) }],
	});
}

function hallLight(knob?: MockAppletsKnob): MockApplet {
	const s = settings("Hall light", "The hall light on motion, off again after three minutes.", { triggers: [{ kind: "state", entity: "binary_sensor.hall_motion", to: "on" }], followUps: [{ key: "off", name: "Turn hall light off" }], steps: ["Turn on"] });
	const motion: RunSpec["trigger"] = ["state", { entity: "binary_sensor.hall_motion", from: "off", to: "on" }];
	const runs = [
		run(4, { id: 403, at: at(18, 55), ms: 35, trigger: ["follow_up", { followUp: "off", data: null }] }),
		run(4, { id: 402, at: at(18, 52), ms: 35, trigger: motion, steps: [["Turn on", 1, 30]], calls: [["ha.call light.turn_on", 0, 2, 28], ["later off", undefined, 31, 2]] }),
		run(4, { id: 401, at: at(7, 12), ms: 1000, trigger: motion, error: "light.hall unavailable", steps: [["Turn on", 1, 990, "failed", "light.hall unavailable"]] }),
	];
	const due = Date.now() + 2 * 60_000;
	const followUps = [{ key: "off", name: "Turn hall light off", dueAt: due }, { key: "off", name: "Turn hall light off", dueAt: due + 3_600_000, testVersion: 1 }, { key: "off", name: "Turn hall light off", dueAt: due + 7_200_000, personal: true as const }];
	return applet(4, "hall_light", [version(1, s)], runs, knob === "followups" ? { followUps } : { on: false });
}

function morningBrief(knob?: MockAppletsKnob): MockApplet {
	const s = settings("Morning brief", "A short morning brief for the family, with a part for each person.", {
		triggers: [{ kind: "schedule", at: "07:00" }, { kind: "button", key: "refresh", name: "Refresh" }, { kind: "input", key: "length" }, { kind: "call" }],
		sensors: [{ kind: "sensor", key: "text", name: "Brief" }],
		inputs: [{ type: "select", key: "length", name: "Length", default: "short", options: ["short", "long"] }],
		personalFields: BRIEF_FIELDS,
		steps: ["Read calendar", "Read weather", "Read reminders", "Write a short brief"],
	});
	const person = { run: knob === "code" ? ODD_RUN : RUN, forPerson: FOR_PERSON };
	const own: AppletRunView["parts"][number] = { own: true, ok: true, ms: 1000, value: OWN, steps: [], calls: [{ name: "ai.text", at: 2060, ms: 990, ok: true }], callsLeftOut: 0, log: [], aiCalls: 1, aiTokens: 2300 };
	const brief = run(5, {
		id: 501,
		at: at(7, 0),
		ms: 5000,
		version: 2,
		value: BRIEF,
		steps: [["Read calendar", 10, 200], ["Read weather", 230, 100], ["Read reminders", 340, 100], ["Write a short brief", 450, 1600]],
		calls: [["ha.call calendar.get_events", 0, 11, 190], ["ha.call weather.get_forecasts", 1, 231, 95], ["ha.call todo.get_items", 2, 341, 95], ["ai.text", 3, 451, 1590], ["expose.sensor text", undefined, 2052, 6]],
		ai: [1, 1900],
		parts: [own, { own: false, ok: true, ms: 1000 }, { own: false, ok: true, ms: 900 }],
	});
	// A person's own follow-up: its record has no `data`, and the overview looks past it.
	const personal = run(5, { id: 503, at: at(8, 30), ms: 300, version: 2, trigger: ["follow_up", { followUp: "leave" }], parts: [own] });
	const v2 = version(2, { ...s, change: "Motion and remote", reads: ["calendar.family", "weather.home", "todo.reminders"] }, { ...person, pinned: true });
	const v1 = version(1, s, person);
	const v3 = version(3, { ...s, change: "Adds the train times" }, person);
	const more: Partial<AppletDetail> = {
		ai: true,
		aiTokensToday: 8500,
		entities: [{ id: "sensor.applet_morning_brief_text", name: "Brief", value: BRIEF, at: at(7, 0) }, { id: "select.applet_morning_brief_length", name: "Length", value: "short" }, { id: "button.applet_morning_brief_refresh", name: "Refresh" }, { id: "binary_sensor.applet_morning_brief_problem", name: "Problem" }],
		filledIn: 2,
		store: [{ key: "brief:2026-12-21", bytes: 620, expiresAt: Date.now() + 11 * 3_600_000 }],
		personalStore: { people: 2, bytes: 900 },
		...(knob === "ownmodel" ? { ownModel: { provider: "anthropic", modelId: "claude-sonnet-5-6", name: "Claude Sonnet 5.6" } } : {}),
		...(knob === "nomodel" ? { ownModel: { provider: "gone", modelId: "old-model", name: "Old Model" } } : {}),
		ownFields: { station: "Mill Road", gym: ["mon", "fri"], note: "Remind me to take my lunch from the fridge." },
	};
	switch (knob) {
		case "draft":
			return applet(5, "morning_brief", [version(1, s, { ...person, approvedAt: undefined })], [], { ...more, activeVersion: undefined, on: false, draftVersion: 1, entities: [] });
		case "never":
			return applet(5, "morning_brief", [v1], [], { ...more, activeVersion: undefined, on: false, entities: [] });
		case "v3":
			return applet(5, "morning_brief", [v3, v2, v1], [brief], { ...more, activeVersion: 2 });
		case "oldpin":
			return applet(5, "morning_brief", [version(4, { ...s, change: "Shorter brief" }, person), v3, v2, { ...v1, pinned: true }], [brief], { ...more, activeVersion: 2 });
		case "stopped3":
			return applet(5, "morning_brief", [v3, v2, v1], [brief], { ...more, activeVersion: 2, on: false });
		case "running":
		case "waiting":
			return applet(5, "morning_brief", [v3, v2, v1], [run(5, { id: 502, at: Date.now() - 1400, version: 2, trigger: ["button", { button: "refresh" }] }), brief], { ...more, activeVersion: 2, running: true, waiting: knob === "waiting" ? 2 : 0 });
		case "switching":
			return applet(5, "morning_brief", [v3, v2, v1], [run(5, { id: 502, at: Date.now() - 1400, version: 2 }), brief], { ...more, activeVersion: 2, running: true, nextVersion: 3 });
		case "limit":
			return applet(5, "morning_brief", [v2, v1], [brief], { ...more, on: false, aiTokensToday: 200_000 });
		case "offline":
			return applet(5, "morning_brief", [v2, v1], [brief], { ...more, notConnected: [{ trigger: { kind: "event", event: "zha_event" }, reason: "Home Assistant refused the event: unauthorized" }] });
		default:
			if (knob !== "followups") return applet(5, "morning_brief", [v2, v1], [brief], more);
			return applet(5, "morning_brief", [version(2, { ...s, followUps: [{ key: "leave", name: "Time to leave" }] }, person), v1], [personal, brief], more);
	}
}

export function mockApplets(knob?: MockAppletsKnob): MockApplet[] {
	if (knob === "empty") return [];
	const house = [binDay(), cheapest(), hallLight(knob), morningBrief(knob)];
	if (knob === "home") return house.map((a) => ({ ...a, runs: a.runs.filter((r) => r.error === undefined) }));
	return [alertTriage(knob), ...house];
}
