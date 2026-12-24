/**
 * How the Home Assistant tools show entities: names, areas and pills, query ranking, before→after readings and history
 * summaries. Every string here may come from Home Assistant; the tools fence it as untrusted data.
 */
import type { HaEntityPill } from "@jeffi/shared/protocol";
import type { HaSnapshot } from "./types.ts";

/** One line of untrusted text: no line breaks, bounded. */
export const oneLine = (value: unknown, max = 120): string => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

export interface EntityRow {
	entityId: string;
	domain: string;
	name: string;
	state: string;
	unit?: string;
	areaId?: string;
	areaName?: string;
	disabledBy?: string;
	/** Explicitly exposed to Assist. */
	exposed: boolean;
	/** Explicitly hidden from Assist (`should_expose: false`); most entities carry neither flag. */
	unexposed: boolean;
	attributes: Record<string, unknown>;
}

/** Every entity Home Assistant knows (live state or registry entry), with its resolved area. */
export function entityRows(snap: HaSnapshot, areaOf: (entityId: string) => string | undefined): EntityRow[] {
	const areas = new Map(snap.areas.map((a) => [a.area_id, a.name]));
	const states = new Map(snap.states.map((s) => [s.entity_id, s]));
	const regs = new Map(snap.entities.map((e) => [e.entity_id, e]));
	return [...new Set([...states.keys(), ...regs.keys()])].sort().map((entityId) => {
		const state = states.get(entityId);
		const reg = regs.get(entityId);
		const areaId = areaOf(entityId);
		const unit = state?.attributes.unit_of_measurement;
		const expose = reg?.options?.conversation?.should_expose;
		return {
			entityId,
			domain: entityId.split(".")[0] ?? "",
			name: oneLine(state?.attributes.friendly_name ?? reg?.name ?? reg?.original_name ?? entityId),
			state: oneLine(state?.state ?? "unavailable", 60),
			...(typeof unit === "string" ? { unit: oneLine(unit, 20) } : {}),
			...(areaId === undefined ? {} : { areaId, areaName: oneLine(areas.get(areaId) ?? areaId, 60) }),
			...(typeof reg?.disabled_by === "string" ? { disabledBy: reg.disabled_by } : {}),
			exposed: expose === true,
			unexposed: expose === false,
			attributes: state?.attributes ?? {},
		};
	});
}

export const pillOf = (row: EntityRow): HaEntityPill => ({
	entityId: row.entityId,
	name: row.name,
	state: row.state,
	domain: row.domain,
	...(row.areaName === undefined ? {} : { areaName: row.areaName }),
	...(row.unit === undefined ? {} : { unit: row.unit }),
});

/** `Kitchen [kitchen]`: the human name with the exact `area_id` the tools take, so the model never guesses a slug. */
export const areaLabel = (name: string | undefined, areaId: string | undefined): string =>
	areaId === undefined ? "no area" : `${name ?? areaId} [${areaId}]`;

export const rowLine = (row: EntityRow): string =>
	[
		row.entityId,
		row.name,
		`${row.state}${row.unit === undefined ? "" : ` ${row.unit}`}`,
		areaLabel(row.areaName, row.areaId),
		...(row.disabledBy === undefined ? [] : [`disabled by ${row.disabledBy}`]),
	].join(" | ");

const KEY_ATTRIBUTES = [
	"brightness", "color_temp", "color_temp_kelvin", "rgb_color", "temperature", "current_temperature", "hvac_action",
	"hvac_mode", "device_class", "battery_level", "position", "current_position", "percentage", "volume_level",
	"media_title", "source",
];

const attrText = (value: unknown): string => oneLine(typeof value === "object" ? JSON.stringify(value) : value, 40);

/** The attributes worth showing for an entity, compactly. */
export function keyAttributes(row: EntityRow): string {
	return KEY_ATTRIBUTES.filter((k) => row.attributes[k] !== undefined && row.attributes[k] !== null)
		.map((k) => `${k}=${attrText(row.attributes[k])}`)
		.join(", ");
}

// ---- ha_entities: tokenized, plural-tolerant ranking ----

/** Actionable, physical domains first; housekeeping domains last. */
const DOMAIN_FIRST = ["light", "switch", "climate", "cover", "lock", "fan", "media_player", "camera", "sensor", "binary_sensor"];
const DOMAIN_LAST = ["automation", "script", "update", "scene", "button", "event"];
const SINGULAR: Record<string, string> = { switches: "switch", batteries: "battery", blinds: "blind", thermostats: "thermostat" };
const ALSO: Record<string, string[]> = {
	thermostat: ["climate"], heating: ["climate"], ac: ["climate"], blind: ["cover"], shade: ["cover"], curtain: ["cover"],
	shutter: ["cover"], garage: ["cover"], tv: ["media_player"], speaker: ["media_player"], door: ["lock", "binary_sensor"],
	motion: ["binary_sensor"], temperature: ["sensor"], lamp: ["light"],
};

/** A physical, controllable domain (light, switch, climate, cover, lock, fan, media player, camera, sensor). */
export const isActionableDomain = (domain: string): boolean => DOMAIN_FIRST.includes(domain);

function domainRank(domain: string): number {
	const first = DOMAIN_FIRST.indexOf(domain);
	if (first >= 0) return first;
	const last = DOMAIN_LAST.indexOf(domain);
	return last >= 0 ? DOMAIN_FIRST.length + 1 + last : DOMAIN_FIRST.length;
}

/** `lights` → `light`, `switches` → `switch`, `batteries` → `battery`; short or `-ss` words stay. */
export function singular(word: string): string {
	if (SINGULAR[word] !== undefined) return SINGULAR[word];
	if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
	if (word.length > 4 && /(ch|sh|x|ss)es$/.test(word)) return word.slice(0, -2);
	if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
	return word;
}

/** Each query word as the set of spellings that count as a match: `thermostats` → thermostat | climate. */
export function queryTokens(query: string | undefined): string[][] {
	const words = (query ?? "").toLowerCase().split(/[^a-z0-9_]+/).filter((w) => w.length > 0 && w !== "the");
	return words.map((w) => {
		const one = singular(w);
		return [...new Set([w, one, ...(ALSO[one] ?? [])])];
	});
}

/** The words of an id or name, each also in its singular form (`Kitchen Lights` → kitchen, lights, light). */
const words = (text: string): string[] => text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).flatMap((w) => [w, singular(w)]);

/** 3 for a whole word (id part, name, area or domain), 1 for a substring, 0 for none. */
function tokenScore(row: EntityRow, spellings: string[]): number {
	const whole = new Set([...words(row.entityId), ...words(row.name), ...words(row.areaName ?? ""), ...words(row.areaId ?? ""), row.domain]);
	const hay = `${row.entityId} ${row.name} ${row.areaName ?? ""} ${row.areaId ?? ""}`.toLowerCase();
	let best = 0;
	for (const s of spellings) best = Math.max(best, whole.has(s) ? 3 : hay.includes(s) ? 1 : 0);
	return best;
}

/**
 * Rows matching every query word, best first (score, then actionable domain, then id). When none matches every word,
 * the rows matching the most words, flagged `partial`. Without a query: actionable domains first.
 */
export function rankRows(rows: EntityRow[], query: string | undefined): { rows: EntityRow[]; partial: boolean } {
	const tokens = queryTokens(query);
	const byDomain = (a: EntityRow, b: EntityRow) => domainRank(a.domain) - domainRank(b.domain) || a.entityId.localeCompare(b.entityId);
	if (tokens.length === 0) return { rows: [...rows].sort(byDomain), partial: false };
	const scored: { row: EntityRow; matched: number; score: number }[] = [];
	let most = 0;
	for (const row of rows) {
		let matched = 0;
		let score = 0;
		for (const t of tokens) {
			const s = tokenScore(row, t);
			if (s > 0) matched++;
			score += s;
		}
		if (matched === 0) continue;
		most = Math.max(most, matched);
		scored.push({ row, matched, score });
	}
	const kept = scored.filter((s) => s.matched === most).sort((a, b) => b.score - a.score || byDomain(a.row, b.row));
	return { rows: kept.map((s) => s.row), partial: most > 0 && most < tokens.length };
}

// ---- ha_control: honest before → after ----

const CONTROL_ATTRIBUTES = ["brightness", "color_temp_kelvin", "temperature", "current_temperature", "hvac_action", "current_position", "percentage", "volume_level"];

/** An entity's state plus the attributes a service call usually changes. */
export interface Reading {
	state: string;
	attrs: Record<string, string>;
}

export function readingOf(row: EntityRow): Reading {
	const attrs: Record<string, string> = {};
	for (const k of CONTROL_ATTRIBUTES) {
		const v = row.attributes[k];
		if (v !== undefined && v !== null) attrs[k] = attrText(v);
	}
	return { state: row.state, attrs };
}

export function sameReading(a: Reading | undefined, b: Reading): boolean {
	if (a === undefined || a.state !== b.state) return false;
	const keys = new Set([...Object.keys(a.attrs), ...Object.keys(b.attrs)]);
	for (const k of keys) if (a.attrs[k] !== b.attrs[k]) return false;
	return true;
}

/** `off -> on, brightness 0 -> 255` (changed parts), or the unchanged state with key attributes. */
export function describeChange(before: Reading | undefined, after: Reading): string {
	if (before === undefined) return `now ${after.state}`;
	if (sameReading(before, after)) return `command sent; state still ${after.state} (device may report asynchronously — do not re-toggle)`;
	const parts = [before.state === after.state ? `still ${after.state}` : `${before.state} -> ${after.state}`];
	for (const k of new Set([...Object.keys(before.attrs), ...Object.keys(after.attrs)])) {
		if (before.attrs[k] !== after.attrs[k]) parts.push(`${k} ${before.attrs[k] ?? "-"} -> ${after.attrs[k] ?? "-"}`);
	}
	return parts.join(", ");
}

// ---- ha_history: one linear pass per entity ----

export interface HistoryPoint {
	state: string;
	last_changed?: string;
}

export interface SeriesSummary {
	count: number;
	/** Every known value is a number (unavailable / unknown / empty are skipped). */
	numeric: boolean;
	min?: number;
	max?: number;
	mean?: number;
	/** Changes of value (consecutive repeats are not changes). */
	transitions: number;
	/** At most `cap` points: evenly sampled for numbers, the latest changes otherwise. */
	timeline: HistoryPoint[];
	sampled: boolean;
}

const NO_VALUE = new Set(["", "unavailable", "unknown"]);

/** min/max/mean, transitions and a bounded timeline in O(n) time and O(cap) memory: 100k rows take milliseconds. */
export function summarizeSeries(points: readonly HistoryPoint[], cap = 30): SeriesSummary {
	const n = points.length;
	const stride = Math.max(1, Math.ceil(n / cap));
	const sampled: HistoryPoint[] = [];
	const recent: HistoryPoint[] = new Array<HistoryPoint>(cap);
	let recentCount = 0;
	let numeric = true;
	let values = 0;
	let min = Infinity;
	let max = -Infinity;
	let sum = 0;
	let transitions = 0;
	let previous: string | undefined;
	for (let i = 0; i < n; i++) {
		const p = points[i]!;
		const s = typeof p.state === "string" ? p.state : String(p.state);
		if (!NO_VALUE.has(s)) {
			const v = numeric ? Number(s) : NaN;
			if (numeric && s.trim() !== "" && Number.isFinite(v)) {
				values++;
				sum += v;
				if (v < min) min = v;
				if (v > max) max = v;
			} else numeric = false;
		}
		if (i % stride === 0 || i === n - 1) sampled.push(p);
		if (s !== previous) {
			if (previous !== undefined) transitions++;
			recent[recentCount % cap] = p;
			recentCount++;
			previous = s;
		}
	}
	const keep = Math.min(recentCount, cap);
	const latest = Array.from({ length: keep }, (_, k) => recent[(recentCount - keep + k) % cap]!);
	const isNumber = numeric && values > 0;
	return {
		count: n,
		numeric: isNumber,
		...(isNumber ? { min, max, mean: sum / values } : {}),
		transitions,
		timeline: isNumber ? sampled : latest,
		sampled: isNumber ? stride > 1 : recentCount > cap,
	};
}
