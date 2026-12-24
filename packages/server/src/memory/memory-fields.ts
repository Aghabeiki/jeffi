/**
 * Pure field validation, row conversion, FTS query building and prompt-index rendering for `MemoryStore`.
 */
import type {
	EpisodeMeta,
	IncidentMeta,
	MemoryEntryView,
	MemoryFields,
	MemoryKind,
	MemoryLimits,
	MemorySource,
	MemoryStatus,
} from "@jeffi/shared/protocol";
import { MEMORY_KINDS } from "@jeffi/shared/protocol";
import { parseTarget } from "../hosts/target.ts";

export const MEMORY_LIMITS: MemoryLimits = { titleMax: 120, bodyMaxBytes: 4096, subjectsMax: 10, subjectMax: 200, maxEntries: 2000 };
/** Host notes hold more than a regular entry (`notes.ts` capped them at the same size). */
export const MAX_NOTE_BYTES = 32 * 1024;
/** The prompt's memory index is cut (at whole lines) to this many bytes. */
export const MEMORY_INDEX_BYTES = 2048;

/** Inventory device names may carry spaces and other printable characters. */
const DEVICE_NAME = /^[^\u0000-\u001f\u007f/\\]{1,120}$/;
export const SECRET_REFUSAL =
	"refused: this looks like it contains a secret (a password, token or key). Memory never holds secrets: they belong in the vault; record only where a secret is kept (e.g. the vault item's name)";
const INCIDENT_STATUS_VALUES = ["resolved", "mitigated", "open", "no_action"] as const;

export class MemoryError extends Error {
	override name = "MemoryError";
}

export type MemoryRow = {
	seq: number;
	id: string;
	kind: MemoryKind;
	title: string;
	body: string;
	subjects: string;
	source: MemorySource;
	conversation_id: string | null;
	status: MemoryStatus;
	reason: string | null;
	created_at: number;
	updated_at: number;
	used_at: number | null;
	meta: string | null;
	owner_user_id: number | null;
};

/** The canonical identity of a host (same rules as notes.ts: `user@address[:port]` canonicalises, plain names pass through). */
export function noteIdentity(raw: string): string {
	const name = String(raw ?? "").trim();
	if (name.includes("@")) {
		const parsed = parseTarget(name);
		if (!parsed.ok) throw new MemoryError(`"${name.slice(0, 80)}" is not a host: ${parsed.problem}`);
		return parsed.target.canonical;
	}
	if (name === "" || name === "." || name.includes("..") || !DEVICE_NAME.test(name)) {
		throw new MemoryError(`"${name.slice(0, 80)}" is not a host name. Name a host from the owner's list, an inventory device, or user@address[:port].`);
	}
	return name;
}

function parseJson(raw: string | null): unknown {
	try {
		return raw === null ? undefined : (JSON.parse(raw) as unknown);
	} catch {
		return undefined;
	}
}

export function parseMeta(raw: string | null): Record<string, unknown> | undefined {
	const v = parseJson(raw);
	return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

export function parseSubjects(raw: string): string[] {
	const v = parseJson(raw);
	return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];
}

/** The searchable text of an incident's structured fields (indexed alongside the body). */
export function metaText(meta: IncidentMeta | undefined): string {
	if (meta === undefined) return "";
	return [meta.what, meta.cause, meta.fix, meta.incidentStatus, ...(meta.related ?? [])]
		.filter((p) => typeof p === "string" && p.trim() !== "")
		.join(" ");
}

/** What the FTS index holds beside a row's body: an episode's category, an incident's structured fields. */
export function ftsExtra(kind: MemoryKind, meta: Record<string, unknown> | undefined): string {
	return kind === "episode" ? String(meta?.category ?? "") : metaText(meta as IncidentMeta | undefined);
}

export function toEntry(r: MemoryRow): MemoryEntryView {
	const meta = parseMeta(r.meta);
	return {
		id: r.id,
		kind: r.kind,
		title: r.title,
		body: r.body,
		subjects: parseSubjects(r.subjects),
		source: r.source,
		...(r.conversation_id === null ? {} : { conversationId: r.conversation_id }),
		status: r.status,
		...(r.reason === null ? {} : { reason: r.reason }),
		createdAt: Number(r.created_at),
		updatedAt: Number(r.updated_at),
		...(r.used_at === null ? {} : { usedAt: Number(r.used_at) }),
		...(meta === undefined
			? {}
			: r.kind === "episode"
				? { episode: meta as unknown as EpisodeMeta }
				: r.kind === "incident"
					? { meta: meta as unknown as IncidentMeta }
					: {}),
		...(r.owner_user_id === null ? {} : { ownerUserId: Number(r.owner_user_id) }),
	};
}

const FTS_OPERATORS = new Set(["AND", "OR", "NOT", "NEAR"]);

/** The words of a query (at most 16 alphanumeric tokens; boolean operators and 1-char noise dropped when longer terms exist). */
export function queryWords(text: string): string[] {
	const raw = text.match(/[\p{L}\p{N}]+/gu) ?? [];
	const meaningful = raw.filter((w) => w.length >= 2 && !FTS_OPERATORS.has(w.toUpperCase()));
	const picked = meaningful.length > 0 ? meaningful : raw.filter((w) => !FTS_OPERATORS.has(w));
	const unique: string[] = [];
	for (const w of picked) {
		const lower = w.toLowerCase();
		if (!unique.some((u) => u.toLowerCase() === lower)) unique.push(w);
		if (unique.length >= 16) break;
	}
	return unique;
}

/** Words of a query, each quoted for FTS5 (so `"`, `-`, `:`, `*`, AND/OR/NOT in the text are plain words). */
export function ftsQuery(text: string, join: "AND" | "OR" = "AND"): string | undefined {
	const words = queryWords(text);
	if (words.length === 0) return undefined;
	return words.map((w) => `"${w}"*`).join(join === "AND" ? " " : " OR ");
}

/** Validate an incident's structured fields; throws a MemoryError naming the problem. */
function checkIncidentMeta(meta: unknown): IncidentMeta {
	const m = (meta === null || typeof meta !== "object" || Array.isArray(meta) ? {} : meta) as Record<string, unknown>;
	const status = String(m.incidentStatus ?? "");
	if (!INCIDENT_STATUS_VALUES.includes(status as (typeof INCIDENT_STATUS_VALUES)[number])) {
		throw new MemoryError(`meta.incidentStatus must be one of ${INCIDENT_STATUS_VALUES.join(", ")}`);
	}
	const what = String(m.what ?? "").replace(/\s+/g, " ").trim();
	if (what === "") throw new MemoryError("meta.what is needed (what happened)");
	const out: IncidentMeta = { incidentStatus: status as IncidentMeta["incidentStatus"], what };
	for (const key of ["cause", "fix"] as const) {
		const v = typeof m[key] === "string" ? String(m[key]).replace(/\s+/g, " ").trim() : "";
		if (v !== "") out[key] = v;
	}
	if (Array.isArray(m.related)) {
		const ids = m.related.map((r) => String(r).trim()).filter((r) => r !== "").slice(0, 20);
		if (ids.length > 0) out.related = ids;
	}
	return out;
}

export function cleanMemoryFields(fields: MemoryFields, refuseSecret: (...texts: string[]) => void): MemoryFields {
	if (!MEMORY_KINDS.includes(fields.kind)) {
		throw new MemoryError(`kind must be one of ${MEMORY_KINDS.filter((k) => k !== "episode").join(", ")}`);
	}
	const title = String(fields.title ?? "").replace(/\s+/g, " ").trim();
	if (title === "") throw new MemoryError("a title is needed (one short line)");
	if (title.length > MEMORY_LIMITS.titleMax) {
		throw new MemoryError(`the title is ${title.length} characters; at most ${MEMORY_LIMITS.titleMax}`);
	}
	const body = String(fields.body ?? "").replace(/\r\n/g, "\n").trim();
	if (body === "") throw new MemoryError("the body is empty");
	const bodyMax = fields.kind === "note" ? MAX_NOTE_BYTES : MEMORY_LIMITS.bodyMaxBytes;
	const bytes = Buffer.byteLength(body, "utf8");
	if (bytes > bodyMax) {
		throw new MemoryError(`the body is ${bytes} bytes; at most ${bodyMax}. Keep one entry to one thing, and condense it`);
	}
	if (!Array.isArray(fields.subjects)) throw new MemoryError("subjects must be a list of names");
	const subjects: string[] = [];
	for (const raw of fields.subjects) {
		const s = String(raw).trim();
		if (s === "") continue;
		if (s.length > MEMORY_LIMITS.subjectMax || /[\u0000-\u001f\u007f]/.test(s)) {
			throw new MemoryError(`the subject "${s.slice(0, 40)}" is not a name`);
		}
		if (!subjects.includes(s)) subjects.push(s);
	}
	if (subjects.length > MEMORY_LIMITS.subjectsMax) throw new MemoryError(`at most ${MEMORY_LIMITS.subjectsMax} subjects`);
	if (fields.meta !== undefined && fields.kind !== "incident") {
		throw new MemoryError("meta is only supported for incident entries");
	}
	const meta = fields.meta === undefined ? undefined : checkIncidentMeta(fields.meta);
	refuseSecret(title, body, ...subjects, ...(meta === undefined ? [] : [metaText(meta)]));
	return { kind: fields.kind, title, body, subjects, ...(meta === undefined ? {} : { meta }) };
}

export function renderPromptIndex(rows: readonly MemoryEntryView[], unverified: number, maxBytes = MEMORY_INDEX_BYTES): string | undefined {
	if (rows.length === 0 && unverified === 0) return undefined;
	const head = "Your memory (titles only; read an entry with memory_search before relying on it):";
	const note =
		unverified > 0
			? `${unverified} unverified entr${unverified === 1 ? "y" : "ies"} (written by unattended runs, not yet reviewed by the owner) are not listed; memory_search returns them as untrusted data.`
			: undefined;
	const size = (t: string) => Buffer.byteLength(t, "utf8") + 1;
	// Room for the head, the unverified note and a "… N more" line, so the whole index stays within maxBytes.
	let budget = maxBytes - size(head) - (note === undefined ? 0 : size(note)) - size(`… ${rows.length} more: find them with memory_search.`);
	const lines: string[] = [];
	for (const e of rows) {
		const line = `- ${e.id} [${e.kind}] ${e.title}${e.subjects.length > 0 ? ` (${e.subjects.join(", ")})` : ""}`;
		if (size(line) > budget) break;
		lines.push(line);
		budget -= size(line);
	}
	const tail: string[] = [];
	if (lines.length < rows.length) tail.push(`… ${rows.length - lines.length} more: find them with memory_search.`);
	if (note !== undefined) tail.push(note);
	return [head, ...(lines.length === 0 ? ["(no reviewed entries yet)"] : lines), ...tail].join("\n");
}

/** Trim `raw` to at most `maxBytes` UTF-8 bytes on a codepoint boundary, appending `suffix` when truncated and it fits. */
export function capUtf8Bytes(raw: string, maxBytes: number, suffix = ""): string {
	if (Buffer.byteLength(raw, "utf8") <= maxBytes) return raw;
	const suffixBytes = Buffer.byteLength(suffix, "utf8");
	const budget = Math.max(0, maxBytes - suffixBytes);
	if (suffix !== "" && budget === 0) return "";
	let out = "";
	let used = 0;
	for (const ch of raw) {
		const len = Buffer.byteLength(ch, "utf8");
		if (used + len > budget) break;
		out += ch;
		used += len;
	}
	return `${out}${suffix}`;
}
