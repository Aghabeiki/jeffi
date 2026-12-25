/** What the Settings tab of an applet says, and what its daily limit field takes, without React. */
import type { AppletDetail, AppletSettings, AppletTrigger } from "@jeffi/shared/protocol";

export interface SettingRow {
	label: string;
	value: string;
	note?: string;
	/** The value is one to paste elsewhere. */
	copy?: true;
}

const entity = (domain: string, slug: string, key: string) => `${domain}.applet_${slug}_${key}`;

/** `topic`: this install's own, once it is known. */
function triggerRow(t: AppletTrigger, slug: string, topic?: string): SettingRow {
	switch (t.kind) {
		case "schedule":
			return { label: "Schedule", value: t.at ? `daily ${t.at}` : `every ${t.every ?? ""}` };
		case "state": {
			const notes = [
				t.from === undefined && t.to === undefined ? undefined : `${t.from ?? "any"} → ${t.to ?? "any"}`,
				t.above === undefined ? undefined : `above ${t.above}`,
				t.below === undefined ? undefined : `below ${t.below}`,
				t.between && `${t.between.start}–${t.between.end}`,
			].filter(Boolean);
			return { label: "State", value: t.entity, note: notes.join(" · ") || undefined };
		}
		case "event": {
			const data = Object.entries(t.data ?? {}).map(([key, value]) => `${key} ${JSON.stringify(value)}`);
			return { label: "Event", value: t.event, note: data.join(" · ") || undefined };
		}
		case "button":
			return { label: "Button", value: entity("button", slug, t.key) };
		case "input":
			return { label: "Input", value: t.key, note: "when it changes" };
		case "call": {
			const takes = [t.input && "takes input", t.output && "gives output"].filter(Boolean);
			return { label: "Automation", value: `${topic ?? "jeffi/<id>"}/${slug}/run`, note: ["MQTT", ...takes].join(" · "), ...(topic === undefined ? {} : { copy: true as const }) };
		}
	}
}

export const triggerRows = (settings: AppletSettings, slug: string, topic?: string): SettingRow[] => [
	...settings.triggers.map((t) => triggerRow(t, slug, topic)),
	...settings.followUps.map((f) => ({ label: "Follow-up", value: f.name })),
];

export function homeRows(settings: AppletSettings, slug: string): SettingRow[] {
	return [
		...(settings.reads.length ? [{ label: "reads", value: settings.reads.join(" · ") }] : []),
		...settings.sensors.map((s) => ({ label: s.kind, value: entity(s.kind, slug, s.key), note: "output" })),
		...settings.inputs.map((i) => ({ label: i.type, value: entity(i.type, slug, i.key), note: ["input", i.unit ?? i.options?.join(", ")].filter(Boolean).join(" · ") })),
		{ label: "problem", value: entity("binary_sensor", slug, "problem"), note: "automatic" },
	];
}

export const filledInText = (people: number): string => `${people} ${people === 1 ? "person" : "people"} filled in their part`;

/** The server's: what `run` may store. */
export const STORE_MAX_BYTES = 1024 * 1024;

export function sizeText(bytes: number): string {
	if (bytes < 1024) return "under 1 kB";
	return bytes < STORE_MAX_BYTES ? `${Math.round(bytes / 1024)} kB` : `${(bytes / STORE_MAX_BYTES).toFixed(1)} MB`;
}

export const storedBytes = (store: AppletDetail["store"]): number => store.reduce((total, entry) => total + entry.bytes, 0);

/** The limit as the field shows it: short only when it reads back as the same number. */
export function limitText(tokens: number): string {
	if (tokens >= 1_000_000 && tokens % 100_000 === 0) return `${tokens / 1_000_000}M`;
	return tokens >= 1000 && tokens % 1000 === 0 ? `${tokens / 1000}k` : String(tokens);
}

export function parseLimit(text: string): { tokens: number } | { error: string } {
	const found = /^(\d+(?:\.\d+)?)\s*([km])?$/i.exec(text.trim());
	if (!found) return { error: text.trim() ? "Write a number of tokens, such as 5000, 200k or 1.5M." : "Enter a number of tokens." };
	const suffix = found[2]?.toLowerCase();
	const exact = Number(found[1]) * (suffix === "m" ? 1_000_000 : suffix === "k" ? 1000 : 1);
	// 1.001k is 1000.9999999999999 to the machine.
	const tokens = Math.round(exact);
	if (Math.abs(exact - tokens) > 1e-6) return { error: "Tokens are counted whole: write a whole number." };
	if (!Number.isSafeInteger(tokens)) return { error: "That number is too large." };
	return tokens < 1 ? { error: "The limit is at least 1 token." } : { tokens };
}
