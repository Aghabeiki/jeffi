/** Mock Settings → Memory for `dev:mock`: a few entries kept in memory (substring search, same frames as the server). */
import type { ClientFrame, Json, MemoryClientFrame, MemoryCounts, MemoryEntryView, MemoryListView, MemoryStatus, ServerFrame } from "@jeffi/shared/protocol";
import { MEMORY_FRAME_TYPES } from "@jeffi/shared/protocol";

const LIMITS = { titleMax: 120, bodyMaxBytes: 4096, subjectsMax: 10, subjectMax: 200, maxEntries: 2000 };

export class MockMemory {
	#rev = 1;
	#n = 3;
	#entries: MemoryEntryView[] = [
		{ id: "m-0000a001", kind: "feedback", title: "Ask before restarting postgres on db-1", body: "The owner said: **never** restart `postgres` on db-1 without asking first, even in lab hours.", subjects: ["db-1", "postgres"], source: "agent", status: "active", createdAt: Date.now() - 86_400_000 * 3, updatedAt: Date.now() - 86_400_000 * 3 },
		{ id: "m-0000a002", kind: "reference", title: "Grafana dashboard for the NAS", body: "https://grafana.lan/d/nas — disk, SMART and backup panels.", subjects: ["nas"], source: "owner", status: "active", createdAt: Date.now() - 86_400_000, updatedAt: Date.now() - 86_400_000 },
		{ id: "m-0000a003", kind: "fact", title: "Backups finish around 02:40", body: "Nightly restic backups on nas finish around 02:40; load spikes before that are expected.", subjects: ["nas"], source: "unattended", conversationId: "12", status: "unverified", createdAt: Date.now() - 3_600_000, updatedAt: Date.now() - 3_600_000 },
	];

	static handles(frame: ClientFrame): boolean {
		return MEMORY_FRAME_TYPES.has(frame.type);
	}

	counts(): MemoryCounts {
		const c: MemoryCounts = { active: 0, unverified: 0, archived: 0 };
		for (const e of this.#entries) c[e.status]++;
		return c;
	}

	changed(): ServerFrame {
		return { type: "memory_changed", revision: this.#rev, counts: this.counts() };
	}

	receive(frame: ClientFrame, ack: (data?: Json) => void, nack: (error: string) => void, broadcast: (frame: ServerFrame) => void): void {
		const f = frame as MemoryClientFrame;
		const find = (id: string) => this.#entries.find((e) => e.id === id);
		const done = (data?: unknown) => {
			this.#rev++;
			broadcast(this.changed());
			ack(data as Json);
		};
		const set = (id: string, status: MemoryStatus) => {
			const e = find(id);
			if (!e) return void nack(`no memory entry ${id}`);
			e.status = status;
			e.updatedAt = Date.now();
			done(e);
		};
		switch (f.type) {
			case "memory_list": {
				if (f.kind === "episode") return void nack("episodes are not part of general memory");
				const statuses: MemoryStatus[] = f.status === "all" ? ["active", "unverified", "archived"] : f.status ? [f.status] : ["active", "unverified"];
				const words = (f.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
				const entries = this.#entries
					.filter((e) => statuses.includes(e.status) && (!f.kind || e.kind === f.kind) && (!f.subject || e.subjects.includes(f.subject)))
					.filter((e) => words.every((w) => `${e.title} ${e.body} ${e.subjects.join(" ")}`.toLowerCase().includes(w)))
					.sort((a, b) => b.updatedAt - a.updatedAt);
				const view: MemoryListView = { entries, total: entries.length, counts: this.counts(), subjects: [...new Set(this.#entries.flatMap((e) => e.subjects))].sort(), limits: LIMITS, revision: this.#rev, fullText: false };
				return void ack(view as unknown as Json);
			}
			case "memory_save": {
				if (f.entry.kind === "episode") return void nack("episodes are kept by primary chat folds, not general memory");
				if (/password|token|secret/i.test(`${f.entry.title} ${f.entry.body}`)) return void nack("refused: this looks like it contains a secret (mock)");
				if (f.id) {
					const e = find(f.id);
					if (!e) return void nack(`no memory entry ${f.id}`);
					Object.assign(e, f.entry, { status: "active", updatedAt: Date.now() });
					return done(e);
				}
				const e: MemoryEntryView = { id: `m-0000b${String(++this.#n).padStart(3, "0")}`, ...f.entry, source: "owner", status: "active", createdAt: Date.now(), updatedAt: Date.now() };
				this.#entries.push(e);
				return done(e);
			}
			case "memory_archive":
				return set(f.id, "archived");
			case "memory_restore":
			case "memory_approve":
				return set(f.id, "active");
			case "memory_delete": {
				if (!find(f.id)) return void nack(`no memory entry ${f.id}`);
				this.#entries = this.#entries.filter((e) => e.id !== f.id);
				return done();
			}
		}
	}
}
