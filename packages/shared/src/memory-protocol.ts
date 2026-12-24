/**
 * Settings → Memory (owner only, over the authenticated WebSocket like every other frame): the agent's general long-term
 * memory, stored by the server in jeffi.sqlite (server src/memory/memory-store.ts). The agent writes it with `memory_save` /
 * `memory_forget` and reads it with `memory_search`; the owner sees, edits, archives, restores, deletes and approves it
 * here. What unattended runs write lands as `unverified` (also in the review queue); an owner's
 * save always makes an entry `active` (verified). Never holds secrets: every write that looks like one is refused.
 *
 * Every change sends `memory_changed` to every client (a revision and the counts); an open screen lists again.
 */

/** owner: who the owner is and what they prefer; feedback: how they want the agent to work; fact: about the environment; reference: where to look (URLs, dashboards); note: durable per-host notes; incident: a finished investigation; episode: a curated milestone from a primary chat timeline. */
export type MemoryKind = "owner" | "feedback" | "fact" | "reference" | "note" | "incident" | "episode";
export const MEMORY_KINDS: readonly MemoryKind[] = ["owner", "feedback", "fact", "reference", "note", "incident", "episode"];

export type EpisodeCategory = "diagnosis" | "change" | "setup" | "decision" | "personal" | "routine";
export const EPISODE_CATEGORIES: readonly EpisodeCategory[] = ["diagnosis", "change", "setup", "decision", "personal", "routine"];

/** Stored metadata of an `episode` memory entry (points back to the exact entry range in its primary conversation). */
export interface EpisodeMeta {
	conversationId: string;
	category: EpisodeCategory;
	/** ~8–12 words (<= 80 chars) shown in the prompt index and scroll minimap. */
	hint: string;
	firstEntryId: number;
	lastEntryId: number;
}

/** A kept milestone pin for a primary conversation's scroll minimap and recall index. */
export interface EpisodeLandmark {
	id: string;
	at: number;
	category: EpisodeCategory;
	hint: string;
	summary: string;
	subjects: string[];
	firstEntryId: number;
	lastEntryId: number;
}

/** Transcript item rendered at an episodic fold (`pi.reset` with episode data). */
export interface EpisodeFoldItem {
	type: "episode";
	id: string;
	at: number;
	kept: boolean;
	episodeId?: string;
	category: EpisodeCategory;
	hint: string;
	summary?: string;
	firstEntryId: number;
	lastEntryId: number;
}

/** `ack.data` for `fold`. */
export interface FoldAckData {
	folded: boolean;
	kept?: boolean;
	episodeId?: string;
	hint?: string;
	reason?: string;
}

/** unverified: written by an unattended run, not yet reviewed (shown to the agent as untrusted data). */
export type MemoryStatus = "active" | "unverified" | "archived";
export const MEMORY_STATUSES: readonly MemoryStatus[] = ["active", "unverified", "archived"];

/** Who wrote the entry: the owner (Settings → Memory), the agent in a chat, an unattended run, or a settings import. */
export type MemorySource = "owner" | "agent" | "unattended" | "import";

/** The structured part of an `incident` entry: what it keeps in `meta` (searchable alongside the body). */
export interface IncidentMeta {
	incidentStatus: "resolved" | "mitigated" | "open" | "no_action";
	/** What happened / the symptom. */
	what: string;
	cause?: string;
	fix?: string;
	/** Earlier incident ids this one follows up. */
	related?: string[];
}

export interface MemoryEntryView {
	id: string;
	kind: MemoryKind;
	/** One short line. */
	title: string;
	/** Markdown. */
	body: string;
	/** Host names, user@address targets, inventory device names, service names. */
	subjects: string[];
	source: MemorySource;
	/** The conversation that wrote (or last changed) it, when the agent did. */
	conversationId?: string;
	status: MemoryStatus;
	/** Why it was archived. */
	reason?: string;
	createdAt: number;
	updatedAt: number;
	/** When memory_search last returned it (day granularity). */
	usedAt?: number;
	/** The structured part of an `incident` entry. */
	meta?: IncidentMeta;
	/** The structured part of an `episode` entry. */
	episode?: EpisodeMeta;
	/** Set on private per-member episodes (`undefined` for admin/system memory). */
	ownerUserId?: number;
}

export interface MemoryCounts {
	active: number;
	unverified: number;
	archived: number;
}

export interface MemoryLimits {
	titleMax: number;
	bodyMaxBytes: number;
	subjectsMax: number;
	subjectMax: number;
	maxEntries: number;
}

/** `ack.data` for `memory_list`. */
export interface MemoryListView {
	entries: MemoryEntryView[];
	/** How many matched (entries holds at most `limit` of them, newest first). */
	total: number;
	counts: MemoryCounts;
	/** Every subject in use (for the filter). */
	subjects: string[];
	limits: MemoryLimits;
	revision: number;
	/** Whether full-text search (SQLite FTS5) is in use; otherwise words are matched as substrings. */
	fullText: boolean;
}

export interface MemoryFields {
	kind: MemoryKind;
	title: string;
	body: string;
	subjects: string[];
	/** The structured part of an `incident` entry. */
	meta?: IncidentMeta;
}

export type MemoryClientFrame =
	/** Ack data: `MemoryListView`. `status` "all" lists every status; default: active and unverified. */
	| { type: "memory_list"; reqId?: string; query?: string; kind?: MemoryKind; subject?: string; status?: MemoryStatus | "all"; limit?: number }
	/** Add (no id) or change an entry; the owner's save makes it active. Ack data: the entry. */
	| { type: "memory_save"; reqId?: string; id?: string; entry: MemoryFields }
	| { type: "memory_archive"; reqId?: string; id: string; reason?: string }
	| { type: "memory_restore"; reqId?: string; id: string }
	/** Permanently. */
	| { type: "memory_delete"; reqId?: string; id: string }
	/** An unverified entry becomes active (the same as Keep in the review queue). */
	| { type: "memory_approve"; reqId?: string; id: string };

export type MemoryServerFrame = { type: "memory_changed"; revision: number; counts: MemoryCounts };

export const MEMORY_FRAME_TYPES: ReadonlySet<string> = new Set(["memory_list", "memory_save", "memory_archive", "memory_restore", "memory_delete", "memory_approve"]);
