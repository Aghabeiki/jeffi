/**
 * Settings → System prompt → "Your instructions": the owner's own standing instructions, written in the authenticated
 * UI and injected into the system prompt as a labelled owner section after the built-in rules (prompt.ts).
 *
 * - The text and the per-role sub-agent switches are the `instructions` section of the settings database
 *   (src/store/settings.ts). The database is never readable or writable by the agent's own tools (config/guard.ts),
 *   and the agent has no tool for this, so only the owner changes it.
 * - The prompt section reads this store at every model request, so a save applies from the next request of every
 *   conversation (chats, unattended runs, sub-agents) without a restart.
 * - Sub-agents: on for every role except `browser` unless the owner says otherwise. The browser agent works on
 *   untrusted web pages and only needs its page task; the owner's host and ops preferences are noise there and are
 *   one more thing a hostile page could try to draw out.
 */
import { INSTRUCTIONS_MAX, type InstructionsValues } from "@jeffi/shared/protocol";
import { defineSection, SettingsError, SettingsStore } from "../store/settings.ts";

/** Roles that do not get the owner's instructions unless switched on. */
export const ROLES_OFF_BY_DEFAULT: readonly string[] = ["browser"];

export const INSTRUCTIONS_SECTION = defineSection<InstructionsValues>({
	id: "instructions",
	defaults: () => ({ text: "", roles: {} }),
	parse(raw) {
		const r = (raw ?? {}) as Partial<InstructionsValues>;
		if (r.text !== undefined && typeof r.text !== "string") throw new SettingsError("instructions: text must be a string");
		const roles: Record<string, boolean> = {};
		for (const [k, v] of Object.entries(r.roles ?? {})) if (typeof v === "boolean") roles[k] = v;
		// A value imported past the cap is used up to the cap (said at boot), never silently dropped.
		return { text: normalize(r.text ?? ""), roles, ...(typeof r.updatedAt === "number" ? { updatedAt: r.updatedAt } : {}) };
	},
});

export class InstructionsStore {
	readonly #store: SettingsStore;
	/** True when this store opened its own handle (a string dataDir); an injected SettingsStore is closed by its owner. */
	readonly #ownsStore: boolean;
	readonly warnings: string[] = [];

	constructor(source: string | SettingsStore) {
		if (typeof source === "string") {
			this.#store = SettingsStore.open(source);
			this.#ownsStore = true;
		} else {
			this.#store = source;
			this.#ownsStore = false;
		}
		const text = this.#store.value(INSTRUCTIONS_SECTION).text;
		if (text.length > INSTRUCTIONS_MAX) this.warnings.push(`your instructions are longer than ${INSTRUCTIONS_MAX} characters; only the first ${INSTRUCTIONS_MAX} are used`);
		this.warnings.push(...this.#store.warnings);
	}

	get #saved(): InstructionsValues {
		return this.#store.value(INSTRUCTIONS_SECTION);
	}

	/** The saved text (trimmed of trailing whitespace), "" when none. */
	text(): string {
		return this.#saved.text.slice(0, INSTRUCTIONS_MAX);
	}

	/** Whether a sub-agent role gets the instructions. */
	roleEnabled(role: string): boolean {
		return this.#saved.roles[role] ?? !ROLES_OFF_BY_DEFAULT.includes(role);
	}

	/** The text for a conversation: `role` undefined is the main agent (chats and unattended runs), which always gets it. */
	forConversation(role: string | undefined): string | undefined {
		const text = this.text().trim();
		if (text === "") return undefined;
		if (role !== undefined && !this.roleEnabled(role)) return undefined;
		return text;
	}

	close(): void {
		if (this.#ownsStore) this.#store.close();
	}
}

function normalize(text: string): string {
	return text.replace(/\r\n?/g, "\n").replace(/\s+$/, "");
}
