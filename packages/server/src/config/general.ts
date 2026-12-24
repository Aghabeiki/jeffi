import type { GeneralValues } from "@jeffi/shared/protocol";
/**
 * General owner settings: the `general` section of the settings database (src/store/settings.ts), edited in
 * Settings → General. Every value applies live: the name at the next request, the step limit to conversations as
 * they start (and the root chat, see runtime.ts), the approval timeout to the next approval, retention at the next
 * sweep, the sub-agent cap at the next spawn, idle
 * compaction at its next check.
 */
import { defineSection, SettingsError } from "../store/settings.ts";

export const GENERAL_DEFAULTS: GeneralValues = { name: "Jeffi", maxTurns: 60, approvalTimeoutMinutes: 30, subagentsMaxConcurrent: 3, compactIdle: true, compactIdlePercent: 40, compactIdleMinutes: 65 };

function int(raw: unknown, fallback: number, min: number, max: number, what: string): number {
	const value = raw ?? fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new SettingsError(`${what}: a whole number from ${min} to ${max}`);
	return value;
}

export const GENERAL_SECTION = defineSection<GeneralValues>({
	id: "general",
	defaults: () => ({ ...GENERAL_DEFAULTS }),
	parse(raw) {
		const r = (raw ?? {}) as Partial<GeneralValues>;
		const name = typeof r.name === "string" ? r.name.trim() : r.name === undefined ? GENERAL_DEFAULTS.name : undefined;
		// eslint-disable-next-line no-control-regex
		if (name === undefined || name.length < 1 || name.length > 60 || /[\u0000-\u001f\u007f]/.test(name)) throw new SettingsError("name: 1 to 60 characters, no control characters");
		const compactIdle = r.compactIdle ?? GENERAL_DEFAULTS.compactIdle;
		if (typeof compactIdle !== "boolean") throw new SettingsError("compact idle chats: on or off");
		return {
			name,
			maxTurns: int(r.maxTurns, GENERAL_DEFAULTS.maxTurns, 1, 10_000, "max steps per reply"),
			approvalTimeoutMinutes: int(r.approvalTimeoutMinutes, GENERAL_DEFAULTS.approvalTimeoutMinutes, 1, 7 * 24 * 60, "approval timeout (minutes)"),
			subagentsMaxConcurrent: int(r.subagentsMaxConcurrent, GENERAL_DEFAULTS.subagentsMaxConcurrent, 1, 32, "sub-agents at once"),
			compactIdle,
			compactIdlePercent: int(r.compactIdlePercent, GENERAL_DEFAULTS.compactIdlePercent, 10, 90, "compact from (% of the context)"),
			compactIdleMinutes: int(r.compactIdleMinutes, GENERAL_DEFAULTS.compactIdleMinutes, 5, 7 * 24 * 60, "compact after idle (minutes)"),
		};
	},
});
