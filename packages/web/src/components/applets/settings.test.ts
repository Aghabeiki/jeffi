import type { AppletSettings } from "@jeffi/shared/protocol";
import type { ChatModels } from "@jeffi/shared/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ControllerContext } from "../../hooks.ts";
import { type MockAppletsKnob, mockApplets } from "../../mock/applets-data.ts";
import { Controller } from "../../state/controller.ts";
import { deleteQuestion, entryError, secretsSummary, targetAfterSave, usedByText } from "../settings/applet-secrets-lib.ts";
import { modelChange } from "../settings/models-lib.ts";
import { ClearDialog } from "./AppletDialogs.tsx";
import { CodeTab } from "./CodeTab.tsx";
import { headerOf, pressHeader } from "./header-lib.ts";
import { AppletModelRow } from "./AppletModelRow.tsx";
import { goneModel, modelView } from "./model-lib.ts";
import { Overview } from "./Overview.tsx";
import { limitText, parseLimit, triggerRows } from "./settings-lib.ts";
import { SettingsTab } from "./SettingsTab.tsx";

const brief = (knob?: MockAppletsKnob) => mockApplets(knob).find((a) => a.detail.id === 5)!.detail;

describe("the daily limit field", () => {
	it.each([
		["200k", 200_000],
		[" 1.5M ", 1_500_000],
		["1.001k", 1001],
		["5000", 5000],
		["2 m", 2_000_000],
	])("takes %s", (text, tokens) => expect(parseLimit(text)).toEqual({ tokens }));

	it.each([
		["", "Enter a number of tokens."],
		["lots", "Write a number of tokens, such as 5000, 200k or 1.5M."],
		["-5", "Write a number of tokens, such as 5000, 200k or 1.5M."],
		["200,000", "Write a number of tokens, such as 5000, 200k or 1.5M."],
		["1.5", "Tokens are counted whole: write a whole number."],
		["0", "The limit is at least 1 token."],
		["99999999999999999999", "That number is too large."],
	])("refuses %o and says why", (text, error) => expect(parseLimit(text)).toEqual({ error }));

	it("shows a limit short only when saving it unchanged keeps it", () => {
		for (const tokens of [1, 999, 1000, 1001, 123_456, 200_000, 1_000_000, 1_234_000, 1_500_000]) expect(parseLimit(limitText(tokens))).toEqual({ tokens });
		expect([limitText(200_000), limitText(1_500_000), limitText(123_456)]).toEqual(["200k", "1.5M", "123456"]);
	});
});

const chatModels: ChatModels = {
	default: { provider: "a", modelId: "big", name: "Big", ready: true, image: true },
	catalog: [
		{ provider: "a", providerLabel: "A", id: "big", name: "Big", contextWindow: 1, reasoning: true, thinkingLevels: ["low", "high"] },
		{ provider: "a", providerLabel: "A", id: "small", name: "Small", contextWindow: 1, reasoning: false, thinkingLevels: [] },
	] as unknown as ChatModels["catalog"],
};

describe("an applet's model", () => {
	it("is the default, its own, or its own that is gone", () => {
		expect(modelView({}, chatModels)).toEqual({ name: "Default (Big)", gone: false, levels: ["low", "high"], unset: "Model default" });
		expect(modelView({ ownModel: { provider: "a", modelId: "small", name: "Small" } }, chatModels)).toEqual({ name: "Small", gone: false, levels: [], unset: "Model default" });
		expect(modelView({ ownModel: { provider: "a", modelId: "was", name: "Was" } }, chatModels)).toEqual({ name: "Was", gone: true, levels: [], unset: "Model default" });
	});

	it("says above every tab that its own model is gone, only when the applet uses one", () => {
		const gone = { ai: true, ownModel: { provider: "a", modelId: "was", name: "Was" } };
		expect(goneModel(gone, chatModels)).toBe("Was");
		expect(goneModel({ ...gone, ai: false }, chatModels)).toBeUndefined();
		expect(goneModel(gone, undefined)).toBeUndefined();
		expect(headerOf(brief(), {}, "Was").bars.map((b) => b.text)).toEqual(["Was is not available. Pick another model."]);
	});

	it("names what a run without an own level gets, and shows a saved level the model does not offer", () => {
		const followed: ChatModels = { ...chatModels, default: { ...chatModels.default, thinking: "high" } };
		const small = { provider: "a", modelId: "small", name: "Small" };
		expect(modelView({}, followed).unset).toBe("default (high)");
		expect(modelView({ ownModel: small }, followed).unset).toBe("Model default");
		const row = (own: { ownModel?: typeof small }) => {
			const shown = new Controller({ createSocket: () => { throw new Error("no socket in this test"); } });
			shown.store.dispatch({ type: "frame", frame: { type: "chat_models", chatModels: followed } });
			const detail = { ...brief(), ...own, ...(own.ownModel ? {} : { ownModel: undefined }), ownThinking: "max" as const };
			return renderToStaticMarkup(createElement(ControllerContext.Provider, { value: shown }, createElement(AppletModelRow, { detail, busy: false })));
		};
		expect(row({})).toContain('<option value="">default (high)</option>');
		expect(row({})).toContain('<option value="max" selected="">max (not offered)</option>');
		// A model without any level still shows the saved one, so it can be cleared.
		expect(row({ ownModel: small })).toContain('<option value="">Model default</option><option value="max" selected="">max (not offered)</option>');
	});

	it("keeps a chosen effort only where the picked model has it", () => {
		expect(modelChange(chatModels.catalog[0]!, "high")).toEqual({ model: { provider: "a", modelId: "big" }, thinking: "high" });
		expect(modelChange(chatModels.catalog[1]!, "high")).toEqual({ model: { provider: "a", modelId: "small" }, thinking: null });
		expect(modelChange(null, "high")).toEqual({ model: null, thinking: null });
	});
});

const ctl = new Controller({ createSocket: () => { throw new Error("no socket in this test"); } });
const html = (element: React.ReactNode) => renderToStaticMarkup(createElement(ControllerContext.Provider, { value: ctl }, element));
const tab = (id: number, knob?: MockAppletsKnob) => html(createElement(SettingsTab, { detail: mockApplets(knob).find((a) => a.detail.id === id)!.detail, busy: false, onDelete: () => {} }));

describe("the Settings tab", () => {
	it("shows the model and the limit only of an applet that uses AI, and deleting is here", () => {
		expect(tab(5)).toContain("Daily AI limit");
		expect(tab(5)).toContain("Only the model and the daily limit can be changed here.");
		expect(tab(2)).not.toContain("Daily AI limit");
		expect(tab(2)).toContain("no AI");
		expect(tab(2)).toContain("Delete applet");
		expect(html(createElement(Overview, { detail: brief(), open: { id: 5 } }))).not.toContain("Delete applet");
	});

	it("says empty of an empty store and offers no Clear", () => {
		expect(tab(2)).toContain(">empty<");
		expect(tab(2)).not.toContain(">Clear<");
		expect(tab(5)).toContain("under 1 kB of 1 MB · 1 key");
		expect(tab(5)).toContain(">Clear<");
	});

	it("says what people have stored privately, and nothing of it when there is none", () => {
		const detail = brief();
		const none = { ...detail, personalStore: { people: 0, bytes: 0 } };
		const show = (d: typeof detail) => html(createElement(SettingsTab, { detail: d, busy: false, onDelete: () => {} }));
		const clear = (d: typeof detail) => html(createElement(ClearDialog, { detail: d, busy: false, onClose: () => {} }));
		expect(show(detail)).toContain("Apart from this, stored privately for 2 people: under 1 kB.");
		expect(show({ ...detail, store: [] })).toContain("Apart from this");
		expect(show(none)).not.toContain("Apart from this");
		expect(clear(detail)).toContain("What it stored privately for each person stays. The next run starts without this.");
		expect(clear(none)).not.toContain("privately");
	});

	it("counts the AI calls of each person also when the personal part has no fields", () => {
		const detail = brief();
		const versions = detail.versions.map((v) => ({ ...v, settings: { ...v.settings, personalFields: [] } }));
		expect(html(createElement(SettingsTab, { detail: { ...detail, versions }, busy: false, onDelete: () => {} }))).toContain("Each person adds up to 2 AI calls");
		expect(html(createElement(SettingsTab, { detail: { ...detail, ai: false, versions }, busy: false, onDelete: () => {} }))).toContain("part gets the same time and memory again");
	});

	it("names an automation's run topic in full once it is known, to copy", () => {
		const call = { triggers: [{ kind: "call" }], followUps: [] } as unknown as AppletSettings;
		expect(triggerRows(call, "bin_day")).toEqual([{ label: "Automation", value: "jeffi/<id>/bin_day/run", note: "MQTT" }]);
		expect(triggerRows(call, "bin_day", "jeffi/0a1b2c3d4e5f")).toEqual([{ label: "Automation", value: "jeffi/0a1b2c3d4e5f/bin_day/run", note: "MQTT", copy: true }]);
	});

	it("names each trigger with what narrows it", () => {
		const settings = { ...brief().versions[0]!.settings, followUps: [{ key: "off", name: "Lights off" }] };
		settings.triggers = [
			{ kind: "schedule", every: "10s" },
			{ kind: "state", entity: "sensor.t", to: "on", above: 5, between: { start: "06:00", end: "09:00" } },
			{ kind: "event", event: "zha_event", data: { command: "on" } },
		];
		expect(triggerRows(settings, "x").map((r) => [r.label, r.value, r.note])).toEqual([
			["Schedule", "every 10s", undefined],
			["State", "sensor.t", "any → on · above 5 · 06:00–09:00"],
			["Event", "zha_event", 'command "on"'],
			["Follow-up", "Lights off", undefined],
		]);
	});
});

describe("applet secrets", () => {
	const use = (name: string, active: boolean) => ({ id: name.length, name, version: 2, active });
	const secret = (...usedBy: ReturnType<typeof use>[]) => ({ name: "key", set: true, usedBy });

	it("names in the question the applets that will fail, and promises nothing of one that is not started", () => {
		expect(deleteQuestion(secret(use("Bin day", true)))).toBe("Bin day uses this. Its next run will fail.");
		expect(deleteQuestion(secret(use("Bin day", true), use("Power", true), use("Draft", false)))).toBe("Bin day and Power use this. Their next runs will fail.");
		expect(deleteQuestion(secret(use("Power", false)))).toBe("Power · v2, not started asks for this. Delete key?");
		expect(deleteQuestion(secret())).toBe("Delete key? You cannot undo this.");
		expect(usedByText(secret())).toBe("not used");
	});

	it("does not overwrite a set secret from the form that adds one", () => {
		const list = [secret(), { name: "new", set: false, usedBy: [] }];
		expect(entryError(list, undefined, "key", "1234")).toBe("key is already set. Use Replace in the list.");
		expect(entryError(list, "key", "key", "1234")).toBeUndefined();
		expect(entryError(list, undefined, "new", "1234")).toBeUndefined();
		expect(entryError(list, undefined, "", "1234")).toBe("Enter a name.");
		expect(entryError(list, "key", "key", "")).toBe("Enter the key or password.");
	});

	it("closes after a save only the form that saved", () => {
		expect(targetAfterSave("a", "a")).toBeUndefined();
		expect(targetAfterSave("b", "a")).toBe("b");
		expect(targetAfterSave("b", undefined)).toBe("b");
	});

	it("counts in the menu what is not set", () => {
		expect(secretsSummary(undefined)).toEqual({ text: "…" });
		expect(secretsSummary([])).toEqual({ text: "none" });
		expect(secretsSummary([secret()])).toEqual({ text: "1" });
		expect(secretsSummary([secret(), { ...secret(), set: false }])).toEqual({ text: "1 not set", tone: "amber" });
	});
});

describe("Restore", () => {
	const code = (draftVersion?: number) => {
		const detail = { ...brief(), draftVersion };
		return html(createElement(CodeTab, { detail, busy: false, open: { id: 5, detail } }));
	};

	it("asks first only when a draft would be replaced", () => {
		expect(code()).toContain('aria-label="Restore v1"');
		expect(code()).not.toContain('data-testid="restore-v1"');
		expect(code(3)).toContain('data-testid="restore-v1"');
	});
});

describe("Change limit", () => {
	it("opens the Settings tab at the limit field", () => {
		const applets = { show: vi.fn(), start: vi.fn(), switchTo: vi.fn(), testRun: vi.fn(), openReview: vi.fn() };
		const button = headerOf(brief("limit")).bars.flatMap((b) => b.buttons).find((b) => b.label === "Change limit")!;
		pressHeader(applets, 5, button, () => {});
		expect(applets.show).toHaveBeenCalledWith({ kind: "applet", id: 5, tab: "settings", at: "limit" });
		expect(applets.testRun).not.toHaveBeenCalled();
	});

	it("finds the field also when the version shown uses no AI", () => {
		const detail = { ...brief("limit"), ai: false };
		const markup = html(createElement(SettingsTab, { detail, busy: false, onDelete: () => {} }));
		expect(markup).toContain('aria-label="Daily AI limit in tokens"');
		expect(markup).not.toContain("thinking");
	});
});
