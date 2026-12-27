/** What the draft card and the review sheet say, without React. */
import type { AppletDetail, AppletSecretView, AppletSettings, AppletTrigger, AppletVersion, ToolInfo } from "@jeffi/shared/protocol";
import type { WatchedApplet } from "../../state/applets-state.ts";
import { diffLines, rawLines } from "./line-diff.ts";
import { limitText, triggerRows } from "./settings-lib.ts";

export type DraftRef = NonNullable<ToolInfo["applet"]>;

/** The server keeps this many approved versions, plus the active and the pinned ones (server `service.ts`). */
export const VERSIONS_KEPT = 3;

/** Before a changed line of the settings or of the code. */
export const SIGN = { same: "", add: "+", del: "−" } as const;

export type CardState =
	| { kind: "loading" }
	| { kind: "failed"; error: string }
	/** `deleted`: of a first version it cannot be told from "rejected", which takes the applet with it. */
	| { kind: "gone"; text: string }
	| { kind: "rejected" | "replaced" | "old"; detail: AppletDetail; version?: AppletVersion }
	| { kind: "needs" | "approved"; detail: AppletDetail; version: AppletVersion };

/**
 * Where the draft a card was made for stands, by the applet as the server has it now. `since`: the first read asked
 * after the card appeared; an older one may not know this draft yet.
 */
export function cardState(card: DraftRef, watched: WatchedApplet | undefined, since: number): CardState {
	const known = watched?.detail?.versions.some((v) => v.version === card.version && v.revision >= card.revision);
	if (!watched || (!known && watched.seq < since)) return watched?.error === undefined ? { kind: "loading" } : { kind: "failed", error: watched.error };
	if (watched.gone) return { kind: "gone", text: card.version === 1 ? "This applet was rejected or deleted." : "This applet was deleted." };
	const detail = watched.detail;
	if (!detail) return watched.error === undefined ? { kind: "loading" } : { kind: "failed", error: watched.error };
	const version = detail.versions.find((v) => v.version === card.version);
	if (version) {
		// Revisions are never used twice: another one under this number is a later draft.
		if (version.revision !== card.revision) return { kind: "replaced", detail, version };
		return { kind: version.approvedAt === undefined ? "needs" : "approved", detail, version };
	}
	// An approved version is dropped only when this many newer ones are approved; a draft, only when it is rejected.
	const newer = detail.versions.filter((v) => v.approvedAt !== undefined && v.version > card.version).length;
	return { kind: newer >= VERSIONS_KEPT ? "old" : "rejected", detail };
}

/** A draft that is no longer the one the card was made for. */
export const PLAIN: Partial<Record<CardState["kind"], [chip: string, text: string]>> = {
	rejected: ["rejected", "This draft was rejected. Nothing of it runs."],
	replaced: ["replaced", "A newer draft replaced this one."],
	old: ["old", "This version is no longer kept."],
};

export function plainText(kind: CardState["kind"], version: AppletVersion | undefined): string {
	const text = PLAIN[kind]![1];
	return kind === "replaced" && version?.approvedAt !== undefined ? `${text} That one is approved.` : text;
}

export function approvedText(detail: Pick<AppletDetail, "activeVersion" | "on">, version: number): [title: string, hint?: string] {
	const { activeVersion: active, on } = detail;
	if (active === undefined) return ["Approved. Not started yet.", "Start it from the applet page. Until then it does nothing."];
	if (active === version) return [on ? `Approved. v${version} is on.` : `Approved. v${version} is stopped.`];
	return ["Approved.", on ? `v${active} is still on.` : `v${active} is still the active version.`];
}

/** What stands beside Approve and Reject. */
export function approveNote(detail: Pick<AppletDetail, "activeVersion" | "on">, version: number): string {
	return detail.on && detail.activeVersion !== undefined ? `v${detail.activeVersion} stays on until you start v${version}.` : "Approving does not start it.";
}

export const rejectQuestion = (detail: Pick<AppletDetail, "versions">, version: number): string =>
	detail.versions.length === 1 ? `Reject v${version}? The applet moves to Recently removed.` : `Reject the draft v${version}?`;

export const secretState = (name: string, list: readonly AppletSecretView[] | undefined): "set" | "not set" | undefined =>
	list === undefined ? undefined : list.some((s) => s.name === name && s.set) ? "set" : "not set";

function triggerLine(trigger: AppletTrigger, slug: string): string {
	const [row] = triggerRows({ triggers: [trigger], followUps: [] } as unknown as AppletSettings, slug);
	// What the Settings tab leaves out, a change of which must still show.
	const rest =
		// "any" reads like no `from` or `to` at all, and an empty one like nothing.
		trigger.kind === "state"
			? (["from", "to"] as const).map((end) => (trigger[end] === "any" || trigger[end] === "") && `${end} ${JSON.stringify(trigger[end])}`)
			: trigger.kind === "button"
			? [`named "${trigger.name}"`]
			: trigger.kind === "call"
				? [trigger.input && `input ${JSON.stringify(trigger.input)}`, trigger.output && `output ${JSON.stringify(trigger.output)}`]
				: [];
	return [`${row!.label} ${row!.value}`, trigger.kind === "call" ? undefined : row!.note, ...rest].filter(Boolean).join(" · ");
}

function limitLines(version: AppletVersion): string[] {
	const { timeoutMs, memoryMb, aiCalls, aiTokens } = version.settings.limits;
	// Never "no AI": that cannot be told from the code's text.
	const ai = `AI at most ${aiCalls} calls / ${limitText(aiTokens)} tokens per run`;
	// The server's per-person allowance (server `ai.ts`).
	return [`${timeoutMs / 1000} s · ${memoryMb} MB · ${ai}`, ...(version.forPerson !== undefined ? ["each person's part gets the same time and memory again, and adds up to 2 AI calls / 5k tokens"] : [])];
}

export type SettingsGroup = "Name" | "Description" | "Triggers" | "Steps" | "Secrets" | "Home Assistant" | "Personal fields" | "Limits";

/** Everything the settings declare, as lines: a line that differs is a setting that differs. */
export function settingsLines(version: AppletVersion, slug: string): [SettingsGroup, string[]][] {
	const s = version.settings;
	const entity = (domain: string, key: string) => `${domain}.applet_${slug}_${key}`;
	return [
		["Name", [s.name]],
		["Description", [s.description]],
		["Triggers", [...s.triggers.map((t) => triggerLine(t, slug)), ...s.followUps.map((f) => `Follow-up "${f.name}" · key ${f.key}`)]],
		["Steps", s.steps],
		["Secrets", s.secrets],
		[
			"Home Assistant",
			[
				...s.reads.map((id) => `reads ${id}`),
				...s.sensors.map((x) => `adds ${entity(x.kind, x.key)} "${x.name}"`),
				...s.inputs.map((i) =>
					[`adds ${entity(i.type, i.key)} "${i.name}"`, `default ${JSON.stringify(i.default)}`, i.unit && `unit ${i.unit}`, i.options && `options ${JSON.stringify(i.options)}`].filter(Boolean).join(" · "),
				),
			],
		],
		["Personal fields", s.personalFields.map((f) => `${f.name} · ${f.type} · key ${f.key}`)],
		["Limits", limitLines(version)],
	];
}

export interface SettingsLine {
	group: SettingsGroup;
	kind: "same" | "add" | "del";
	text: string;
}

/**
 * The settings of `version`, against `base` when there is one. Without a base, the name and description are not rows:
 * they head the sheet.
 */
export function settingsReview(version: AppletVersion, base: AppletVersion | undefined, slug: string): { lines: SettingsLine[]; changes: number } {
	const before = new Map(base ? settingsLines(base, slug) : []);
	let changes = 0;
	const lines = settingsLines(version, slug).flatMap(([group, after]): SettingsLine[] => {
		if (!base) return group === "Name" || group === "Description" ? [] : after.map((text) => ({ group, kind: "same", text }));
		const old = before.get(group)!;
		const diff = diffLines(old, after);
		if (diff.added + diff.removed === 0 && (group === "Name" || group === "Description")) return [];
		changes += Math.max(diff.added, diff.removed);
		return diff.rows.map((row) => ({ group, kind: row.kind, text: row.kind === "del" ? old[row.a!]! : after[row.b!]! }));
	});
	return { lines, changes };
}

const SHOWN_MS = 1000;

/**
 * Tells `ready` the revision of a draft once it was on screen for a second, so that a press meant for what was there
 * before never approves it. A hidden page is not on screen: coming back starts the second again.
 */
export function readyAfter(revision: number | undefined, ready: (revision: number | undefined) => void): () => void {
	let wait: ReturnType<typeof setTimeout> | undefined;
	const arm = () => {
		clearTimeout(wait);
		ready(undefined);
		if (document.visibilityState !== "hidden") wait = setTimeout(() => ready(revision), SHOWN_MS);
	};
	arm();
	document.addEventListener("visibilitychange", arm);
	return () => {
		clearTimeout(wait);
		document.removeEventListener("visibilitychange", arm);
	};
}

/**
 * Whether a click on Approve counts while it is not `off`. `began`: the revision drawn as its press began, null if
 * Approve was off then. A click with no press before it is a screen reader's; its `detail` is 1 in Firefox, so that
 * cannot tell.
 */
export const pressCounts = (off: boolean, began: number | null | undefined, revision: number | undefined): boolean =>
	!off && (began === undefined || began === revision);

export const BODIES = [
	{ key: "run", name: "run(ctx)", note: "required · every run" },
	{ key: "forPerson", name: "forPerson(ctx, person, shared)", note: "once for each person" },
] as const;

export const lineCount = (code: string | undefined): number => (code === undefined ? 0 : rawLines(code).length);

/** Lines added and removed in both bodies, and which bodies differ. */
export function codeStats(version: AppletVersion, base: AppletVersion): { added: number; removed: number; bodies: string[] } {
	let added = 0;
	let removed = 0;
	const bodies: string[] = [];
	for (const { key, name } of BODIES) {
		const [before, after] = [base[key], version[key]];
		if (before === after) continue;
		const diff = diffLines(before === undefined ? [] : rawLines(before), after === undefined ? [] : rawLines(after));
		added += diff.added;
		removed += diff.removed;
		bodies.push(name);
	}
	return { added, removed, bodies };
}

/**
 * How many of `count` lines end below `viewBottom`. `bottomOf` grows with the line, so a few are asked for, not all.
 */
export function linesBelow(count: number, bottomOf: (i: number) => number, viewBottom: number): number {
	let low = 0;
	let high = count;
	while (low < high) {
		const mid = (low + high) >> 1;
		if (bottomOf(mid) > viewBottom + 1) high = mid;
		else low = mid + 1;
	}
	return count - low;
}
