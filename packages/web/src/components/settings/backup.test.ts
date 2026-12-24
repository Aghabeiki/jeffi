import { describe, expect, it } from "vitest";
import { parseSettingsFile, sectionLine, sectionsSummary } from "./backup-lib.ts";

describe("Settings → Export / Import (browser side)", () => {
	it("reads a chosen file and says why when it is not one", () => {
		expect(parseSettingsFile('{"format":"jeffi-settings","version":1,"sections":{}}')).toMatchObject({ ok: true });
		expect(parseSettingsFile("not json")).toMatchObject({ ok: false, error: expect.stringMatching(/not valid JSON/) });
		expect(parseSettingsFile("[1]")).toMatchObject({ ok: false });
		expect(parseSettingsFile("null")).toMatchObject({ ok: false });
	});

	it("summarizes what an import would change", () => {
		const report = { dryRun: true, sections: [{ id: "general", label: "General", changed: ["name", "maxTurns"] }, { id: "policy", label: "Policy", changed: [] }], missingSecrets: [] };
		expect(sectionLine(report.sections[0]!)).toBe("General: name, maxTurns");
		expect(sectionLine(report.sections[1]!)).toBe("Policy: no change");
		expect(sectionsSummary(report)).toBe("2 sections in the file, 1 would change.");
		expect(sectionsSummary({ ...report, sections: [report.sections[0]!] })).toBe("1 section in the file, 1 would change.");
	});
});
