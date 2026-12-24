import type { AppletDetail, AppletRunSummary, AppletRunView } from "@jeffi/shared/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ControllerContext } from "../../hooks.ts";
import { type MockAppletsKnob, mockApplets } from "../../mock/applets-data.ts";
import { isPersonalFollowUp, lastRunOf } from "../../state/applets-state.ts";
import { Controller } from "../../state/controller.ts";
import { StopDialog } from "./AppletDialogs.tsx";
import { AppletPage } from "./AppletPage.tsx";
import { headerOf, stopAsks } from "./header-lib.ts";
import { Overview } from "./Overview.tsx";
import { overviewSteps } from "./overview-lib.ts";
import { RunPage } from "./RunPage.tsx";
import { failureOf, fixPrompt, runPeople, stepLog, stepsNotRun, writtenEntities } from "./run-lib.ts";
import { runStatus } from "./runs-lib.ts";

const pressed = vi.hoisted(() => ({ stop: () => {} }));
// The header's own buttons are not under test: only what the page does when Stop is pressed.
vi.mock("./AppletHeader.tsx", () => ({ AppletHeader: ({ onStop }: { onStop: () => void }) => ((pressed.stop = onStop), null) }));

const applet = (id: number, knob?: MockAppletsKnob) => mockApplets(knob).find((a) => a.detail.id === id)!;
const brief = (knob?: MockAppletsKnob) => applet(5, knob).detail;
const runOf = (appletId: number, runId: number, knob?: MockAppletsKnob) => applet(appletId, knob).runs.find((r) => r.id === runId)!;
const header = (knob?: MockAppletsKnob, open?: Parameters<typeof headerOf>[1]) => {
	const view = headerOf(brief(knob), open);
	return {
		version: [view.version?.number, view.version?.state].filter(Boolean).join(" · "),
		status: [view.status, view.more].filter(Boolean).join(" · "),
		buttons: view.buttons.map((b) => `${b.label}${b.primary ? "*" : ""}${b.disabled ? " (off)" : ""}`),
		bars: view.bars.map((b) => [b.text, ...b.buttons.map((x) => `[${x.label}${x.primary ? "*" : ""}]`)].join(" ")),
	};
};

describe("the header of an applet", () => {
	it.each<[MockAppletsKnob | undefined, string, string, string[], string[]]>([
		["draft", "v1 · draft", "Not started", [], ["v1 is a draft. It needs approval. [Review]"]],
		["never", "v1 · approved", "Stopped · never started", ["Start*", "Test run"], []],
		[undefined, "v2 · active", "On", ["Stop", "Run now"], []],
		["v3", "v2 · active", "On", ["Stop", "Run now"], ["v3 is approved. v2 is still active. [Start v3]"]],
		["stopped3", "v2", "Stopped", ["Start v2"], ["v3 is approved. Nothing runs now. [Test run v3] [Start v3*]"]],
		["running", "v2 · active", "On · run in progress", ["Stop", "Run now"], ["v3 is approved. v2 is still active. [Start v3]"]],
		["waiting", "v2 · active", "On · run in progress · 2 queued", ["Stop", "Run now"], ["v3 is approved. v2 is still active. [Start v3]"]],
		["switching", "v2 · active", "On · run in progress", ["Stop", "Run now (off)"], ["v3 starts when this run ends."]],
		["limit", "v2", "Stopped", ["Start", "Test run"], ["Stopped: daily AI limit reached (200k tokens). Raise the limit, or start it again tomorrow. [Change limit*]"]],
		["offline", "v2 · active", "On", ["Stop", "Run now"], ["Trigger not connected: zha_event. Home Assistant refused the event: unauthorized."]],
	])("in state %s", (knob, version, status, buttons, bars) => {
		expect(header(knob)).toEqual({ version, status, buttons, bars });
	});

	it("shows a refused start with the switch while a run goes, and drops it when none does", () => {
		const notice = { text: "v2 is running now. Wait for it to finish, then start v3.", after: 3 };
		expect(header("running", { notice }).bars).toEqual(["v2 is running now. Wait for it to finish, then start v3. [Stop v2, then start v3]"]);
		expect(header("switching", { droppedWaiting: true }).bars).toEqual(["v3 starts when this run ends. The waiting runs are dropped."]);
	});

	it("shows any other refusal as it is written, with nothing to press", () => {
		expect(header("limit", { notice: { text: "The applet reached its daily AI limit. Raise the limit, or start it tomorrow." } }).bars.at(-1)).toBe("The applet reached its daily AI limit. Raise the limit, or start it tomorrow.");
	});

	it("offers to start after the run, not to stop, when the applet is off", () => {
		const off = { ...brief("running"), on: false };
		for (const after of [2, 3]) expect(headerOf(off, { notice: { text: "v3 is running now.", after } }).bars[0]?.buttons.map((b) => b.label)).toEqual([`Start v${after} after this run`]);
	});

	it("keeps the approved version's bar beside a refusal that is not about a run", () => {
		expect(header("v3", { notice: { text: "disconnected" } }).bars).toEqual(["disconnected", "v3 is approved. v2 is still active. [Start v3]"]);
	});

	it("keeps Stop on an applet that is off while follow-ups wait, and asks only then", () => {
		const hall = applet(4, "followups").detail;
		expect(headerOf({ ...hall, on: false }).buttons.map((b) => b.label)).toEqual(["Stop", "Start", "Test run"]);
		expect([stopAsks(hall), stopAsks(applet(4).detail)]).toEqual([true, false]);
	});
});

describe("one run", () => {
	it("takes the last run past a person's follow-up, whose record has no data", () => {
		const follow = (data: object) => ({ trigger: { kind: "follow_up", data: data as never } });
		expect(isPersonalFollowUp(follow({ followUp: "off" }))).toBe(true);
		expect(isPersonalFollowUp(follow({ followUp: "off", data: null }))).toBe(false);
		expect(lastRunOf([follow({ followUp: "off" }), follow({ followUp: "off", data: null })])?.trigger.data).toHaveProperty("data");
	});

	it("tells the ways a run ends apart", () => {
		expect([206, 205, 204, 203, 202].map((id) => runStatus(runOf(2, id)))).toEqual(["failed", "ok", "memory", "interrupted", "offline"]);
		expect([146, 150].map((id) => runStatus(runOf(1, id)))).toEqual(["timeout", "running"]);
	});

	it("says where a failed run stopped, and nothing about steps a restart lost", () => {
		const { detail } = applet(2);
		const settings = detail.versions[0]!.settings;
		expect(failureOf(runOf(2, 206), settings)).toMatchObject({ where: 'Failed at step "Fetch calendar"', detail: "The steps after it did not run." });
		expect(stepsNotRun(runOf(2, 206), settings)).toEqual(["Find next pickup", "Update sensor", "Remind"]);
		expect(stepsNotRun(runOf(2, 203), settings)).toEqual([]);
		expect(failureOf(runOf(2, 203), settings)?.detail).not.toContain("steps");
		const timed = applet(1);
		expect(failureOf(runOf(1, 146), timed.detail.versions[0]!.settings)?.detail).toBe('The run reached its limit of 10 s at step "Run the check". The steps after it did not run.');
	});

	it("says the later steps did not run only when that is so", () => {
		const settings = { ...applet(2).detail.versions[0]!.settings, steps: ["a", "b", "c"] };
		const after = (ran: [string, "ok" | "failed"][], steps = settings.steps) => {
			const run = { ...runOf(2, 206), steps: ran.map(([name, status]) => ({ name, status, at: 0, ms: 1 })), parts: [] };
			return failureOf(run, { ...settings, steps })?.detail?.includes("The steps after it") ?? false;
		};
		expect(after([["a", "failed"]])).toBe(true);
		// The last step failed and an earlier one was left out; then no step failed at all.
		expect(after([["a", "ok"], ["c", "failed"]])).toBe(false);
		expect(after([["a", "ok"]])).toBe(false);
		// Where it is among the declared ones is not known: not declared, or declared twice.
		expect(after([["x", "failed"]])).toBe(false);
		expect(after([["a", "failed"]], ["a", "b", "a"])).toBe(false);
		expect(after([["b", "failed"]], ["b", "c", "b"])).toBe(false);
	});

	it("takes only the server's whole sentence for a timeout", () => {
		expect(runStatus({ ...runOf(2, 206), error: "Timed out. Daycare did not answer." })).toBe("failed");
	});

	it("puts calls under their steps in time order, and those outside a step between them", () => {
		const rows = (run: Pick<AppletRunView, "steps" | "calls">) => stepLog(run).map((r) => `${r.step?.name ?? "-"}: ${r.calls.map((c) => c.name).join(", ")}`);
		expect(rows(runOf(2, 205))).toEqual(["Read postcode: ha.read input_text.home_postcode", "-: secrets.get city_api_key", "Fetch calendar: http GET afvalkalender.example.nl", "Find next pickup: ", "Update sensor: expose.sensor next", "Remind: "]);
		// Two calls side by side in one step, and a step with none.
		expect(rows(runOf(1, 148))[1]).toBe("Run the check: http GET web-1.lan, http GET web-1.lan");
	});

	it("names the calls of the last run beside the declared steps, only for the version that ran", () => {
		const { detail, runs } = applet(5);
		const [v2] = detail.versions;
		expect(overviewSteps(v2!, runs[0])).toContainEqual({ name: "Read weather", calls: ["ha.call weather.get_forecasts"] });
		expect(overviewSteps(v2!, runs[0]).at(-1)).toEqual({ name: "Your part, per person", calls: ["ai.text"], personal: true });
		expect(overviewSteps(v2!, undefined).every((s) => s.calls.length === 0)).toBe(true);
		expect(overviewSteps({ ...v2!, version: 9 }, runs[0]).every((s) => s.calls.length === 0)).toBe(true);
	});

	it("knows of another person's part only ok or failed, and the time", () => {
		const { others, own, total } = runPeople(runOf(5, 501));
		expect(others.map((o) => o.text)).toEqual(["person 2 of 3: ok, 1.0 s", "person 3 of 3: ok, 0.9 s"]);
		expect([own?.number, total]).toEqual([1, 3]);
	});

	it("shows what was sent for an entity a test wrote, a value only if this run wrote it last, else the name", () => {
		const { detail } = applet(2);
		expect(writtenEntities(runOf(2, 205), detail)).toEqual([{ id: "sensor.applet_bin_day_next", value: "Paper · Wed 23 Dec" }]);
		const cut = { ...runOf(2, 205), calls: [{ name: "expose.sensor next", at: 0, ms: 1, ok: true, sent: '{"value":"abc' }] };
		expect(writtenEntities(cut, detail)[0]?.value).toBe('{"value":"abc');
		const older = runOf(2, 201);
		expect(writtenEntities(older, detail)).toEqual([{ id: "sensor.applet_bin_day_next", value: undefined }]);
		const now = { ...older, startedAt: detail.entities[0]!.at! - 10, finishedAt: detail.entities[0]!.at! + 10 };
		expect(writtenEntities(now, detail)[0]?.value).toBe("Paper · Wed 23 Dec");
	});

	it("asks the agent to fix a run without any of its data", () => {
		const run = runOf(2, 206);
		const prompt = fixPrompt(applet(2).detail, run);
		expect(prompt).toContain('"Bin day"');
		expect(prompt).toContain("run 206 of v2");
		expect(prompt).not.toMatch(/503|afvalkalender|Service Unavailable/);
	});
});

const ctl = new Controller({ createSocket: () => { throw new Error("no socket in this test"); } });
const html = (element: React.ReactNode) => renderToStaticMarkup(createElement(ControllerContext.Provider, { value: ctl }, element));
const page = (detail: AppletDetail, view: AppletRunView) => html(createElement(RunPage, { detail, runId: view.id, open: { id: detail.id, detail, run: { runId: view.id, view } } }));

describe("what the pages show", () => {
	it("shows markup in results, logs, errors, calls and trigger data as text", () => {
		const { detail } = applet(2);
		const evil = "<img src=x onerror=alert(1)> **bold**";
		const base = runOf(2, 205);
		for (const view of [
			{ ...base, value: evil, log: [evil], trigger: { kind: "event", data: { note: evil } }, calls: base.calls.map((c) => ({ ...c, sent: evil, answer: evil })) },
			{ ...runOf(2, 206), error: evil },
		]) {
			const out = page(detail, view);
			expect(out).not.toContain("<img");
			expect(out).toContain("&lt;img src=x");
		}
	});

	it("shows a test run's calls with what was sent and got, and no Run now anywhere", () => {
		const out = page(applet(2).detail, runOf(2, 205));
		expect(out).toContain("TEST RUN");
		// What was sent (the whole address) and what was got (the state read).
		expect(out).toContain("example.nl/api/1234AB");
		expect(out).toContain("entity_id");
		expect(out).not.toContain("Run now</button>");
		expect(out).not.toContain("Fix with agent");
		expect(page(applet(2).detail, runOf(2, 206))).toContain("Fix with agent");
	});

	it("offers no fix for a run a restart interrupted", () => {
		expect(page(applet(2).detail, runOf(2, 203))).not.toContain("Fix with agent");
	});

	it("shows of a follow-up only the data the applet gave it", () => {
		const view = (data: object) => page(applet(2).detail, { ...runOf(2, 205), trigger: { kind: "follow_up", data: data as never } });
		expect(view({ followUp: "off", data: null })).not.toContain("Trigger data");
		expect(view({ followUp: "off" })).not.toContain("Trigger data");
		const given = view({ followUp: "off", data: { lamp: "hall" } });
		expect(given).toContain("{&quot;lamp&quot;:&quot;hall&quot;}");
		expect(given).not.toContain("followUp&quot;");
	});

	it("names no calls of an older run that is still the one read", () => {
		const { detail, runs } = applet(5);
		const shown = (runId: number) => {
			const view = { ...runs[0]!, id: runId };
			return html(createElement(Overview, { detail, open: { id: 5, detail, runs: { runs: runs as unknown as AppletRunSummary[], more: false }, run: { runId, view } } }));
		};
		expect(shown(runs[0]!.id)).toContain("get_forecasts");
		expect(shown(runs.at(-1)!.id - 1)).not.toContain("get_forecasts");
	});

	it("asks before Stop only when follow-ups wait", () => {
		const stop = vi.spyOn(ctl.applets, "stop").mockResolvedValue(undefined);
		for (const [detail, calls] of [[applet(4, "followups").detail, 0], [applet(4).detail, 1]] as const) {
			stop.mockClear();
			html(createElement(AppletPage, { detail, open: { id: 4, detail } }));
			pressed.stop();
			expect(stop).toHaveBeenCalledTimes(calls);
		}
		stop.mockRestore();
	});

	it("shows a running run as in progress, with no step counter and no steps", () => {
		const out = page(applet(1).detail, runOf(1, 150));
		expect(out).toContain("in progress");
		expect(out).not.toMatch(/Step \d of \d/);
		expect(out).not.toContain("Step log");
	});

	it("says how many calls are not listed", () => {
		expect(page(applet(1, "big").detail, runOf(1, 149, "big"))).toContain("57 more calls are not listed");
	});

	it("shows of a person's follow-up no general result", () => {
		const view = { ...runOf(5, 501), trigger: { kind: "follow_up", data: { followUp: "later" } } };
		expect(page(brief(), view)).not.toContain("General result");
		expect(page(brief(), runOf(5, 501))).toContain("General result");
	});

	it("says a run that is gone is no longer kept, also one of another applet", () => {
		const detail = applet(2).detail;
		expect(html(createElement(RunPage, { detail, runId: 9, open: { id: 2, run: { runId: 9, error: "there is no such run" } } }))).toContain("no longer kept");
		expect(page(detail, runOf(5, 501))).toContain("no longer kept");
	});

	it("says of each follow-up in the Stop dialog whether a test or a person's part has it", () => {
		const out = html(createElement(StopDialog, { detail: applet(4, "followups").detail, busy: false, onClose: () => {} }));
		expect(out).toContain("(test of v1)");
		expect(out).toContain("(for a person)");
		expect(out).toContain("in 2 min");
	});
});
