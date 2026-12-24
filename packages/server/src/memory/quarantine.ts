/**
 * Unverified memory: what an unattended run (a read-only sub-agent included, whoever started it) writes with
 * `memory_save` and `incident_record`. Such a run reads data from outside (logs, web pages, messages), so its
 * notes may carry an attacker's text; they must not become trusted memory later runs lean on.
 *
 * Everything lives in SQLite (`jeffi.sqlite`): unverified notes, incidents and general memory are entries of the memory
 * table with status `unverified` (src/memory/memory-store.ts). `memory_search` returns the unverified entries fenced as untrusted data with the conversation that wrote them; the host_notes prompt index
 * never counts them. Each entry is size-capped, each host's unverified notes are
 * capped, and the count per conversation and per hour is limited (counted from the store itself, so the limits
 * survive a restart). The owner promotes an entry (it becomes a trusted note or incident) or discards it, from the UI.
 */
import { randomUUID } from "node:crypto";
import type { ReviewItem } from "@jeffi/shared/protocol";
import type { GuardSettings } from "../guard/types.ts";
import type { MemoryFields, IncidentMeta } from "@jeffi/shared/protocol";
import { MEMORY_LIMITS, MemoryError, noteIdentity, type MemoryEntry, type MemoryStore } from "./memory-store.ts";

/** What an unattended run's `incident_record` asks to log (an incident as memory fields, before the queue checks). */
export type QueuedIncident = {
	id: string;
	at: number;
	title: string;
	hosts: string[];
	status: IncidentMeta["incidentStatus"];
	what: string;
	cause?: string;
	fix?: string;
	related?: string[];
	conversationId?: string;
};

export class MemoryQuarantine {
	readonly #memory: MemoryStore;
	readonly #limits: () => GuardSettings["memory"];
	readonly #listeners = new Set<() => void>();

	constructor(options: { memory: MemoryStore; limits: () => GuardSettings["memory"] }) {
		this.#memory = options.memory;
		this.#limits = options.limits;
		// Approving or deleting an unverified entry from Settings → Memory changes the queue too.
		this.#memory.onChange(() => this.#emit());
	}

	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** What the limits count: the unverified memory entries. */
	#counted(): { conversationId: string; at: number }[] {
		return this.#memory.unverified().map((e) => ({ conversationId: e.conversationId ?? "", at: e.createdAt }));
	}

	/** Throws a MemoryError when the size or rate limits refuse the entry. */
	#check(conversationId: string, bytes: number, now: number): void {
		const limits = this.#limits();
		if (bytes > limits.entryBytes) {
			throw new MemoryError(`This is an unattended run, so what it records is kept as unverified until the owner reviews it, and is limited to ${limits.entryBytes} bytes per entry (this one is ${bytes}). Shorten it.`);
		}
		const all = this.#counted();
		if (all.filter((e) => e.conversationId === conversationId).length >= limits.perRun) {
			throw new MemoryError(`This run already recorded ${limits.perRun} unverified entries, the most one run may. Put anything else in your report.`);
		}
		if (all.filter((e) => now - e.at < 3_600_000).length >= limits.perHour) {
			throw new MemoryError(`Unattended runs recorded ${limits.perHour} unverified entries in the last hour, the most allowed. Put this in your report instead.`);
		}
	}

	/** Normalize an id for the memory table (ids must match MEMORY_ID; anything else becomes `m-<slug>`). */
	#memId(id: string, prefix: "m" | "inc"): string {
		return /^(?:m|inc)-/.test(id) ? id : `${prefix}-${id.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 40)}`;
	}

	addNote(host: string, text: string, conversationId: string, now: number, id: string = randomUUID()): { id: string; bytes: number } {
		host = noteIdentity(host); // validates the host name (throws a MemoryError)
		const entry = text.trim();
		if (entry === "") throw new MemoryError("Nothing to append.");
		const memId = this.#memId(id, "m");
		const bytes = Buffer.byteLength(entry, "utf8");
		if (this.#memory.get(memId) !== undefined) return { id: memId, bytes };
		this.#check(conversationId, bytes, now);
		const hostNotes = this.#memory.unverified().filter((e) => e.kind === "note" && e.subjects[0] === host);
		const total = hostNotes.reduce((n, e) => n + Buffer.byteLength(e.body, "utf8"), 0) + bytes;
		if (total > this.#limits().hostBytes) {
			throw new MemoryError(`The unverified notes for ${host} would pass ${this.#limits().hostBytes} bytes; the owner has to review them first. Put this in your report instead.`);
		}
		this.#memory.create({ kind: "note", title: `Notes: ${host}`.slice(0, MEMORY_LIMITS.titleMax), body: entry, subjects: [host] }, { source: "unattended", status: "unverified", conversationId, id: memId, now, createdAt: now });
		return { id: memId, bytes };
	}

	addIncident(incident: QueuedIncident, conversationId: string): { written: boolean } {
		const memId = this.#memId(incident.id, "inc");
		if (this.#memory.get(memId) !== undefined) return { written: false };
		const bytes = Buffer.byteLength(JSON.stringify(incident), "utf8");
		this.#check(conversationId, bytes, incident.at);
		const meta: IncidentMeta = { incidentStatus: incident.status, what: incident.what, ...(incident.cause === undefined ? {} : { cause: incident.cause }), ...(incident.fix === undefined ? {} : { fix: incident.fix }), ...(incident.related === undefined ? {} : { related: incident.related }) };
		const body = [incident.what, ...(incident.cause === undefined ? [] : [`cause: ${incident.cause}`]), ...(incident.fix === undefined ? [] : [`fix: ${incident.fix}`])].join("\n\n");
		this.#memory.create({ kind: "incident", title: incident.title, body, subjects: incident.hosts, meta }, { source: "unattended", status: "unverified", conversationId, id: memId, now: incident.at, createdAt: incident.at });
		return { written: true };
	}

	/**
	 * An unattended run's memory_save: a new entry, `unverified`, within the same size and rate limits as notes
	 * (idempotent per id: a rerun after a crash returns the entry it already wrote).
	 */
	addMemory(fields: MemoryFields, conversationId: string, now: number, id: string): MemoryEntry {
		const existing = this.#memory.get(id);
		if (existing !== undefined) return existing;
		const clean = this.#memory.check(fields);
		this.#check(conversationId, Buffer.byteLength(`${clean.title}\n${clean.body}`, "utf8"), now);
		return this.#memory.create(clean, { source: "unattended", status: "unverified", conversationId, id, now }).entry;
	}

	/** An unattended run changes its own unverified entry (size-limited like a new one). */
	updateMemory(id: string, fields: Partial<MemoryFields>, conversationId: string, now: number): MemoryEntry {
		const entry = this.#memory.get(id);
		if (entry === undefined) throw new MemoryError(`no memory entry ${id}`);
		if (entry.status !== "unverified" || entry.conversationId !== conversationId) {
			throw new MemoryError(`This is an unattended run: it may change only the unverified entries it wrote itself, not ${id}. Put the correction in your report; the owner updates memory.`);
		}
		const next = this.#memory.check({ kind: fields.kind ?? entry.kind, title: fields.title ?? entry.title, body: fields.body ?? entry.body, subjects: fields.subjects ?? entry.subjects });
		const bytes = Buffer.byteLength(`${next.title}\n${next.body}`, "utf8");
		if (bytes > this.#limits().entryBytes) throw new MemoryError(`Unverified entries are limited to ${this.#limits().entryBytes} bytes (this one is ${bytes}). Shorten it.`);
		return this.#memory.update(id, { ...next, ...(entry.meta === undefined ? {} : { meta: entry.meta }) }, { now });
	}

	list(): ReviewItem[] {
		const memory = this.#memory.unverified().map(
			(e): ReviewItem => {
				if (e.kind === "note") {
					const text = e.body;
					return {
						id: e.id,
						kind: "note",
						...(e.subjects[0] === undefined ? {} : { host: e.subjects[0] }),
						title: (text.split("\n").find((l) => l.trim() !== "") ?? "").replace(/^[-*#\s]+/, "").slice(0, 120),
						text,
						...(e.conversationId === undefined ? {} : { conversationId: e.conversationId }),
						at: e.createdAt,
					};
				}
				if (e.kind === "incident") {
					const incident = toIncident(e);
					return {
						id: e.id,
						kind: "incident",
						...(e.subjects[0] === undefined ? {} : { host: e.subjects[0] }),
						title: e.title.slice(0, 120),
						text: formatForReview(incident),
						...(e.conversationId === undefined ? {} : { conversationId: e.conversationId }),
						at: e.createdAt,
					};
				}
				return {
					id: e.id,
					kind: "memory",
					...(e.subjects[0] === undefined ? {} : { host: e.subjects[0] }),
					title: `${e.title} (${e.kind})`.slice(0, 120),
					text: `${e.body}${e.subjects.length > 0 ? `\n\nsubjects: ${e.subjects.join(", ")}` : ""}\nKeep makes it part of the agent's memory; Discard deletes it.`,
					...(e.conversationId === undefined ? {} : { conversationId: e.conversationId }),
					at: e.createdAt,
				};
			},
		);
		return memory.sort((a, b) => a.at - b.at);
	}

	/**
	 * Promote (a trusted note, or a trusted incident record) or discard one entry. Returns false when there is no such
	 * entry. Throws a MemoryError when promoting would pass the trusted notes' cap.
	 */
	act(id: string, action: "promote" | "discard"): boolean {
		const memoryEntry = this.#memory.get(id);
		if (memoryEntry !== undefined && memoryEntry.status === "unverified") {
			if (action === "promote") this.#memory.approve(id);
			else this.#memory.remove(id);
			return true;
		}
		return false;
	}

	#emit(): void {
		for (const listener of this.#listeners) {
			try {
				listener();
			} catch (error) {
				console.error("quarantine listener failed:", error);
			}
		}
	}
}

/** An unverified `'incident'` memory entry as the review queue shows it. */
function toIncident(e: MemoryEntry): { title: string; hosts: string[]; status: string; what: string; cause?: string; fix?: string } {
	const meta = e.meta;
	return {
		title: e.title,
		hosts: e.subjects,
		status: meta?.incidentStatus ?? "open",
		what: meta?.what ?? e.body,
		...(meta?.cause === undefined ? {} : { cause: meta.cause }),
		...(meta?.fix === undefined ? {} : { fix: meta.fix }),
	};
}

function formatForReview(incident: ReturnType<typeof toIncident> | undefined): string {
	if (incident === undefined) return "";
	return [`${incident.title} (${incident.status}; hosts: ${incident.hosts.join(", ") || "-"})`, `what: ${incident.what}`, incident.cause ? `cause: ${incident.cause}` : "", incident.fix ? `fix: ${incident.fix}` : ""].filter((l) => l !== "").join("\n");
}