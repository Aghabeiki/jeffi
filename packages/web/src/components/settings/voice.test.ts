import { describe, expect, it } from "vitest";
import { mockVoiceView, saveVoiceMock } from "../../mock/ha.ts";
import { voiceStep, voiceSummary, type VoiceView } from "./voice-lib.ts";

const last = { text: "lights on", room: "Kitchen", at: 1_765_000_000_000 };

describe("Settings → Voice", () => {
	it("shows what stands in the way before anything else", () => {
		for (const blocker of ["no-app", "not-connected", "old-home-assistant"] as const) {
			expect(voiceStep({ enabled: true }, { blocker, added: true, last })).toBe(blocker);
			expect(voiceSummary(mockVoiceView({ enabled: false }, { blocker, added: false }) as unknown as VoiceView).text).toBe("unavailable");
		}
	});

	it("goes from off to Add, to the assistant, to in use", () => {
		expect(voiceStep({ enabled: false }, { added: true, last })).toBe("off");
		expect(voiceStep({ enabled: true }, { added: false })).toBe("add");
		expect(voiceStep({ enabled: true }, { added: true })).toBe("assistant");
		expect(voiceStep({ enabled: true }, { added: true, last })).toBe("in-use");
		expect(voiceSummary(undefined).text).toBe("…");
		expect(voiceSummary(mockVoiceView({ enabled: true }, { added: true, last }) as unknown as VoiceView)).toEqual({ text: "on", tone: "green" });
	});

	it("says that Home Assistant could not be told, unless it has Jeffi already", () => {
		expect(voiceStep({ enabled: true }, { added: false, announceFailed: true })).toBe("announce-failed");
		expect(voiceStep({ enabled: true }, { added: true, announceFailed: true })).toBe("assistant");
		expect(voiceStep({ enabled: false }, { added: false, announceFailed: true })).toBe("off");
		expect(voiceSummary(mockVoiceView({ enabled: true }, { added: false, announceFailed: true }) as unknown as VoiceView).text).toBe("set up");
	});

	it("is off until saved on, in the mock as on the server", () => {
		const view = mockVoiceView();
		expect(view.values).toEqual({ enabled: false });
		const saved = saveVoiceMock(view, { type: "settings_save", reqId: "r", section: "voice", revision: 0, values: { enabled: true } });
		expect(saved).toMatchObject({ revision: 1, values: { enabled: true } });
	});
});
