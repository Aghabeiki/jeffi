/**
 * Settings → Memory (owner-only frames on the authenticated WebSocket; shared/src/memory-protocol.ts): list and search,
 * add and edit (an owner's save is verified: the entry becomes active), archive and restore, delete permanently, and
 * approve an unverified entry. Every write goes through the store's checks (caps, no secrets) and is audited by id and
 * title only. `memory_changed` frames are sent by the server on every store change (the agent's writes too).
 */
import type { ClientFrame, IncidentMeta, Json, MemoryClientFrame, MemoryEntryView, MemoryFields, MemoryKind, MemoryListView, MemoryStatus } from "@jeffi/shared/protocol";
import { MEMORY_FRAME_TYPES, MEMORY_KINDS, MEMORY_STATUSES } from "@jeffi/shared/protocol";
import type { AgentRuntime } from "../harness/runtime.ts";
import { MemoryError, MEMORY_LIMITS, type MemoryStore } from "../memory/memory-store.ts";

export class MemoryApiError extends Error {
	override name = "MemoryApiError";
}

export function isMemoryFrame(frame: ClientFrame): frame is MemoryClientFrame {
	return MEMORY_FRAME_TYPES.has(frame.type);
}

export function memoryList(memory: MemoryStore, q: { query?: string; kind?: MemoryKind; subject?: string; status?: MemoryStatus | "all"; limit?: number } = {}): MemoryListView {
	const statuses: MemoryStatus[] = q.status === "all" ? [...MEMORY_STATUSES] : q.status !== undefined ? [q.status] : ["active", "unverified"];
	const found = memory.search({ ...(q.query ? { query: q.query } : {}), ...(q.kind ? { kind: q.kind } : {}), ...(q.subject ? { subject: q.subject } : {}), statuses, limit: q.limit ?? 200 });
	return { entries: found.entries, total: found.total, counts: memory.counts(), subjects: memory.subjects(), limits: MEMORY_LIMITS, revision: memory.revision(), fullText: memory.fullText };
}

const GENERAL_MEMORY_KINDS: readonly MemoryKind[] = MEMORY_KINDS.filter((k) => k !== "episode");

function fieldsOf(raw: unknown): MemoryFields {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new MemoryApiError("entry must be an object");
	const r = raw as Record<string, unknown>;
	if (!GENERAL_MEMORY_KINDS.includes(r.kind as MemoryKind)) {
		throw new MemoryApiError(`kind must be one of ${GENERAL_MEMORY_KINDS.join(", ")}`);
	}
	if (typeof r.title !== "string" || typeof r.body !== "string") throw new MemoryApiError("title and body are needed");
	if (r.subjects !== undefined && (!Array.isArray(r.subjects) || r.subjects.some((s) => typeof s !== "string"))) throw new MemoryApiError("subjects must be a list of names");
	return { kind: r.kind as MemoryKind, title: r.title, body: r.body, subjects: (r.subjects as string[] | undefined) ?? [], ...(r.meta === undefined ? {} : { meta: r.meta as IncidentMeta }) };
}

const idOf = (v: unknown): string => {
	if (typeof v !== "string" || v === "") throw new MemoryApiError("id is required");
	return v;
};

/** Handles one frame; returns the ack data. */
export async function handleMemoryFrame(runtime: AgentRuntime, frame: MemoryClientFrame): Promise<Json | undefined> {
	const memory = runtime.brain.memory;
	const audit = (note: string) => runtime.guard.audit({ kind: "approval", at: Date.now(), callId: "", conversationId: "", decision: "allow_once", note: `owner: ${note}` });
	try {
		switch (frame.type) {
			case "memory_list": {
				if (frame.kind === "episode") {
					throw new MemoryApiError(`kind must be one of ${GENERAL_MEMORY_KINDS.join(", ")}`);
				}
				const kind = GENERAL_MEMORY_KINDS.includes(frame.kind as MemoryKind) ? (frame.kind as MemoryKind) : undefined;
				const status = frame.status === "all" || MEMORY_STATUSES.includes(frame.status as MemoryStatus) ? frame.status : undefined;
				return memoryList(memory, {
					...(typeof frame.query === "string" ? { query: frame.query.slice(0, 200) } : {}),
					...(kind ? { kind } : {}),
					...(typeof frame.subject === "string" ? { subject: frame.subject.slice(0, 200) } : {}),
					...(status ? { status } : {}),
					...(typeof frame.limit === "number" ? { limit: frame.limit } : {}),
				}) as unknown as Json;
			}
			case "memory_save": {
				const fields = fieldsOf(frame.entry);
				let entry: MemoryEntryView;
				if (typeof frame.id === "string" && frame.id !== "") {
					if (memory.get(frame.id) === undefined) throw new MemoryApiError(`no memory entry ${frame.id}`);
					// The owner's edit is a review: the entry is trusted from now on.
					entry = memory.update(frame.id, fields, { status: "active" });
					audit(`edited memory ${entry.id} (${entry.title})`);
				} else {
					entry = memory.create(fields, { source: "owner", status: "active" }).entry;
					audit(`added memory ${entry.id} (${entry.title})`);
				}
				return entry as unknown as Json;
			}
			case "memory_archive": {
				const entry = memory.archive(idOf(frame.id), typeof frame.reason === "string" ? frame.reason : "archived by the owner");
				audit(`archived memory ${entry.id}`);
				return entry as unknown as Json;
			}
			case "memory_restore": {
				const entry = memory.restore(idOf(frame.id));
				audit(`restored memory ${entry.id}`);
				return entry as unknown as Json;
			}
			case "memory_approve": {
				const entry = memory.approve(idOf(frame.id));
				audit(`approved memory ${entry.id}`);
				return entry as unknown as Json;
			}
			case "memory_delete": {
				const id = idOf(frame.id);
				if (!memory.remove(id)) throw new MemoryApiError(`no memory entry ${id}`);
				audit(`deleted memory ${id}`);
				return undefined;
			}
		}
	} catch (error) {
		if (error instanceof MemoryError) throw new MemoryApiError(error.message);
		throw error;
	}
	throw new MemoryApiError("unknown memory frame");
}
