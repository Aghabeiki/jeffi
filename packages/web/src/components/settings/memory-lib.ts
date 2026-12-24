/** Settings → Memory: the screen's pure parts (labels, the list request, form validation), unit-tested in memory.test.ts. */
import type { MemoryClientFrame, MemoryEntryView, MemoryFields, MemoryKind, MemoryLimits, MemoryStatus } from "@jeffi/shared/protocol";
import { MEMORY_KINDS } from "@jeffi/shared/protocol";
import { byteLength } from "./agents-lib.ts";

export const GENERAL_MEMORY_KINDS: readonly MemoryKind[] = MEMORY_KINDS.filter((k) => k !== "episode");

export const KIND_LABELS: Record<MemoryKind, string> = { owner: "About you", feedback: "How to work", fact: "Fact", reference: "Reference", note: "Host note", incident: "Incident", episode: "Episode" };

export const KIND_HINTS: Record<MemoryKind, string> = {
	owner: "who you are, your role, what you prefer",
	feedback: "how you want the agent to work: corrections, always/never",
	fact: "a durable fact about your environment the inventory does not hold",
	reference: "where to look: a dashboard, docs, a repository",
	note: "durable per-host notes: what the agent learned about one machine",
	incident: "a finished investigation: what happened, the cause, the fix",
	episode: "a milestone sealed from a primary chat timeline (written by /fold)",
};

/** Host notes hold more than a regular memory entry (the server allows `MAX_NOTE_BYTES` for `kind: "note"`). */
export const NOTE_BODY_MAX_BYTES = 32 * 1024;

export const SOURCE_LABELS: Record<MemoryEntryView["source"], string> = { owner: "you", agent: "the agent", unattended: "an unattended run", import: "an import" };

export type StatusFilter = MemoryStatus | "current" | "all";

export const STATUS_FILTERS: { id: StatusFilter; label: string }[] = [
	{ id: "current", label: "Current" },
	{ id: "unverified", label: "Unverified" },
	{ id: "archived", label: "Archived" },
	{ id: "all", label: "All" },
];

export interface MemoryFilter {
	query: string;
	kind: MemoryKind | "";
	subject: string;
	status: StatusFilter;
}

export const emptyFilter = (): MemoryFilter => ({ query: "", kind: "", subject: "", status: "current" });

/** The `memory_list` frame for a filter ("current": active and unverified, the server's default). */
export function listFrame(filter: MemoryFilter, limit = 200): Extract<MemoryClientFrame, { type: "memory_list" }> {
	const query = filter.query.trim();
	const subject = filter.subject.trim();
	return {
		type: "memory_list",
		...(query === "" ? {} : { query }),
		...(filter.kind === "" ? {} : { kind: filter.kind }),
		...(subject === "" ? {} : { subject }),
		...(filter.status === "current" ? {} : { status: filter.status }),
		limit,
	};
}

/** Subjects typed as a comma- or newline-separated list: trimmed, empty ones dropped, duplicates removed (in order). */
export function parseSubjects(text: string): string[] {
	const out: string[] = [];
	for (const part of text.split(/[,\n]/)) {
		const s = part.trim();
		if (s !== "" && !out.includes(s)) out.push(s);
	}
	return out;
}

export interface MemoryForm {
	kind: MemoryKind;
	title: string;
	body: string;
	subjects: string;
}

export type MemoryFormErrors = Partial<Record<keyof MemoryForm, string>>;

export const emptyMemoryForm = (): MemoryForm => ({ kind: "fact", title: "", body: "", subjects: "" });

export const formOf = (e: MemoryEntryView): MemoryForm => ({ kind: e.kind, title: e.title, body: e.body, subjects: e.subjects.join(", ") });

export function fieldsOf(form: MemoryForm): MemoryFields {
	return { kind: form.kind, title: form.title.replace(/\s+/g, " ").trim(), body: form.body.trim(), subjects: parseSubjects(form.subjects) };
}

/** What the server would refuse anyway (it also refuses secrets), said before anything is sent. */
export function validateMemoryForm(form: MemoryForm, limits: MemoryLimits): MemoryFormErrors {
	const errors: MemoryFormErrors = {};
	const f = fieldsOf(form);
	if (!GENERAL_MEMORY_KINDS.includes(form.kind)) errors.kind = "pick a kind";
	if (f.title === "") errors.title = "a short title is needed";
	else if (f.title.length > limits.titleMax) errors.title = `at most ${limits.titleMax} characters (${f.title.length} now)`;
	if (f.body === "") errors.body = "say what to remember";
	else {
		const bodyMax = form.kind === "note" ? NOTE_BODY_MAX_BYTES : limits.bodyMaxBytes;
		if (byteLength(f.body) > bodyMax) errors.body = `at most ${bodyMax} bytes (${byteLength(f.body)} now): one thing per entry`;
	}
	if (f.subjects.length > limits.subjectsMax) errors.subjects = `at most ${limits.subjectsMax} subjects`;
	else if (f.subjects.some((s) => s.length > limits.subjectMax)) errors.subjects = `a subject is longer than ${limits.subjectMax} characters`;
	return errors;
}

/** One line under the title in the list: kind, subjects, who wrote it and when. */
export function entryMeta(e: MemoryEntryView, now: number = Date.now()): string {
	const parts = [KIND_LABELS[e.kind]];
	if (e.subjects.length > 0) parts.push(e.subjects.join(", "));
	parts.push(`by ${SOURCE_LABELS[e.source]}`);
	parts.push(ago(e.updatedAt, now));
	return parts.join(" · ");
}

export function ago(at: number, now: number = Date.now()): string {
	const s = Math.max(0, Math.round((now - at) / 1000));
	if (s < 60) return "just now";
	const m = Math.round(s / 60);
	if (m < 60) return `${m} min ago`;
	const h = Math.round(m / 60);
	if (h < 24) return `${h} h ago`;
	const d = Math.round(h / 24);
	if (d < 60) return `${d} d ago`;
	return new Date(at).toISOString().slice(0, 10);
}

/** The menu's one-line state: how many entries, and how many wait for review. */
/** A review-queue entry's label (note, memory or incident) and title. */
export function reviewHeading(item: { kind: string; title: string }): { label: string; title: string } {
	return { label: item.kind === "note" ? "Note" : item.kind === "memory" ? "Memory" : "Incident", title: item.title };
}

export function memorySummary(counts: { active: number; unverified: number } | undefined): { text: string; tone?: "amber" } {
	if (counts === undefined) return { text: "…" };
	if (counts.unverified > 0) return { text: `${counts.active} · ${counts.unverified} to review`, tone: "amber" };
	return { text: String(counts.active) };
}
