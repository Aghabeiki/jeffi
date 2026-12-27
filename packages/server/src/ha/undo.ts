/**
 * The pre-change record of Home Assistant configuration writes (`ha_undo_log`, src/store/migrations.ts). Before every
 * `ha_config` mutation the tool reserves a row holding what was there (null for a new item) and what it means to write;
 * the row is pending (`undone_at = -1`, not undoable) until the write succeeds, and deleted if it fails. So a change is
 * never live without its undo row. `undo` puts the "before" state back in Home Assistant, once, for an admin or for the
 * member who made it, and refuses (409) when someone changed the item again since: it never overwrites a later edit.
 * Every change of one item, and its Undo, run one after the other (`locked`).
 */
import { randomBytes } from "node:crypto";
import type { Json, UserRole } from "@jeffi/shared/protocol";
import type { DatabaseSync } from "node:sqlite";
import { SettingsDb } from "../store/db.ts";
import type { HaClient } from "./client.ts";
import { dashboardEntry, removeDashboard } from "./dashboards.ts";

export type HaUndoKind = "automation" | "script" | "scene" | "entity_registry" | "dashboard" | "dashboard_entry";

export class HaUndoError extends Error {
	readonly status: number;
	/** The change is already undone (the card should show it as such). */
	readonly undone: boolean;
	constructor(message: string, status: number, undone = false) {
		super(message);
		this.name = "HaUndoError";
		this.status = status;
		this.undone = undone;
	}
}

export interface HaUndoRecordInput {
	kind: HaUndoKind;
	targetId: string;
	summary: string;
	before: Json;
	/** What the change means to write; `finalize` may replace it with what Home Assistant actually did. */
	after: Json;
	actorUserId: number | undefined;
	conversationId: string | undefined;
}

export interface HaUndoEntry {
	id: string;
	kind: HaUndoKind;
	targetId: string;
	summary: string;
	before: Json;
	after: Json;
	actorUserId: number | null;
	undoneAt: number | null;
	/** Reserved before the write and not finalized (the write failed or is still running). */
	pending: boolean;
}

interface Row {
	id: string;
	kind: string;
	target_id: string;
	summary: string;
	before_json: string | null;
	after_json: string | null;
	actor_user_id: number | null;
	undone_at: number | null;
}

const PENDING = -1;
const KEEP_ROWS = 500;
const DIFF_MAX_LINES = 120;
/** Above this many LCS cells (~400 × 400 changed lines) the diff is a bounded block, not an O(n·m) table. */
const DIFF_MAX_CELLS = 160_000;
/** The entity-registry fields `ha_config` may change and Undo restores. */
export const REGISTRY_FIELDS = ["name", "area_id", "disabled_by", "hidden_by", "aliases"] as const;
/** `before`/`after` key of an entity change that Home Assistant applied to the entity's device: `{ device_id, area_id }`. */
export const DEVICE_KEY = "device";

/** Line-level LCS of two short arrays in one flat typed array. */
function lcsLines(a: string[], b: string[]): string[] {
	const w = b.length + 1;
	const table = new Int32Array((a.length + 1) * w);
	for (let i = a.length - 1; i >= 0; i--) {
		for (let j = b.length - 1; j >= 0; j--) {
			table[i * w + j] = a[i] === b[j] ? table[(i + 1) * w + j + 1]! + 1 : Math.max(table[(i + 1) * w + j]!, table[i * w + j + 1]!);
		}
	}
	const lines: string[] = [];
	let i = 0;
	let j = 0;
	while (i < a.length || j < b.length) {
		if (i < a.length && j < b.length && a[i] === b[j]) {
			lines.push(` ${a[i++]}`);
			j++;
		} else if (j < b.length && (i === a.length || table[i * w + j + 1]! >= table[(i + 1) * w + j]!)) lines.push(`+${b[j++]}`);
		else lines.push(`-${a[i++]}`);
	}
	return lines;
}

/**
 * A unified-style line diff of two JSON documents (` ` kept, `-` removed, `+` added), cut at ~120 lines. The common
 * prefix and suffix are stripped first; a middle too large for a line LCS is shown as one removed/added block.
 */
export function jsonDiff(before: Json, after: Json, maxCells = DIFF_MAX_CELLS): string {
	const a = before === null ? [] : JSON.stringify(before, null, 2).split("\n");
	const b = after === null ? [] : JSON.stringify(after, null, 2).split("\n");
	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) start++;
	let endA = a.length;
	let endB = b.length;
	while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
		endA--;
		endB--;
	}
	const midA = a.slice(start, endA);
	const midB = b.slice(start, endB);
	const large = midA.length * midB.length > maxCells;
	const middle = large ? [...midA.map((l) => `-${l}`), ...midB.map((l) => `+${l}`)] : lcsLines(midA, midB);
	const lines = [...a.slice(0, start).map((l) => ` ${l}`), ...middle, ...a.slice(endA).map((l) => ` ${l}`)];
	// Keep two lines of context around each change; unchanged runs in between are elided.
	const keep = new Uint8Array(lines.length);
	lines.forEach((line, index) => {
		if (line.startsWith(" ")) return;
		for (let k = Math.max(0, index - 2); k <= Math.min(lines.length - 1, index + 2); k++) keep[k] = 1;
	});
	const out: string[] = large ? [`… (large change: ${midA.length} lines replaced by ${midB.length}; shown as one block)`] : [];
	let skipped = false;
	for (let index = 0; index < lines.length && out.length <= DIFF_MAX_LINES; index++) {
		if (keep[index] === 1) {
			out.push(lines[index]!);
			skipped = false;
		} else if (!skipped) {
			out.push("…");
			skipped = true;
		}
	}
	if (out.length <= DIFF_MAX_LINES) return out.join("\n");
	return `${out.slice(0, DIFF_MAX_LINES).join("\n")}\n… (diff cut at ${DIFF_MAX_LINES} lines)`;
}

export const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** JSON with sorted keys (and sorted alias lists), so equal documents compare equal whatever order Core keeps. */
export function canonical(value: unknown, key = ""): string {
	if (Array.isArray(value)) {
		const items = value.map((v) => canonical(v));
		return `[${(key === "aliases" ? items.sort() : items).join(",")}]`;
	}
	if (isObject(value)) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k], k)}`).join(",")}}`;
	return JSON.stringify(value ?? null);
}

/** Core writes the config key into a stored automation or scene as `id`: not part of what anyone changed. */
export function comparable(kind: HaUndoKind, value: unknown): string {
	if ((kind === "automation" || kind === "scene") && isObject(value)) {
		const { id: _id, ...rest } = value;
		return canonical(rest);
	}
	return canonical(value);
}

/** The area Home Assistant has a device in now. */
async function deviceArea(ha: HaClient, deviceId: string): Promise<string | null> {
	const devices = await ha.wsCommand<{ id: string; area_id?: string | null }[] | null>({ type: "config/device_registry/list" });
	return (devices ?? []).find((d) => d.id === deviceId)?.area_id ?? null;
}

const registryValue = (field: string, value: unknown): unknown => value ?? (field === "aliases" ? [] : null);

export class HaUndoStore {
	readonly #handle: SettingsDb;
	readonly #db: DatabaseSync;
	readonly #now: () => number;
	readonly #keep: number;
	readonly #locks = new Map<string, Promise<unknown>>();

	constructor(dataDir: string, now: () => number = Date.now, keep = KEEP_ROWS) {
		this.#handle = SettingsDb.open(dataDir);
		this.#db = this.#handle.db;
		this.#now = now;
		this.#keep = keep;
	}

	close(): void {
		this.#handle.close();
	}

	/** Runs `work` after whatever is already running on the same item; a dashboard's entry and contents are one item. */
	async locked<T>(kind: HaUndoKind, targetId: string, work: () => Promise<T>): Promise<T> {
		const dashboard = kind === "dashboard" || kind === "dashboard_entry";
		const key = dashboard ? `dashboard:${targetId === "lovelace" ? "default" : targetId}` : `${kind}:${targetId}`;
		const run = (this.#locks.get(key) ?? Promise.resolve()).then(work);
		const tail = run.catch(() => undefined); // The next one runs whether this one failed or not; the caller gets the error.
		this.#locks.set(key, tail);
		try {
			return await run;
		} finally {
			if (this.#locks.get(key) === tail) this.#locks.delete(key);
		}
	}

	/**
	 * After a write that got no answer: is the item as the change wanted, as it was before, or neither (or unreadable)?
	 * With `device`, an entity that reads as before is so only if the device it could have moved is where it was.
	 */
	async outcome(id: string, ha: HaClient, device?: { id: string; area: string | null }): Promise<"wanted" | "before" | "unknown"> {
		const entry = this.get(id)!;
		try {
			const live = await this.#live(entry, ha);
			if (live === comparable(entry.kind, entry.after)) return "wanted";
			if (live !== comparable(entry.kind, entry.before)) return "unknown";
			return device === undefined || (await deviceArea(ha, device.id)) === device.area ? "before" : "unknown";
		} catch {
			return "unknown"; // Unreadable: nothing can be said about it.
		}
	}

	/** Store the pre-change state before the write; the row is not undoable until `finalize`. Prunes the oldest rows. */
	reserve(input: HaUndoRecordInput): string {
		const id = `ha-undo-${randomBytes(6).toString("hex")}`;
		this.#db
			.prepare("INSERT INTO ha_undo_log (id, kind, target_id, summary, before_json, after_json, actor_user_id, conversation_id, undone_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
			.run(id, input.kind, input.targetId, input.summary, input.before === null ? null : JSON.stringify(input.before), JSON.stringify(input.after), input.actorUserId ?? null, input.conversationId ?? null, PENDING, this.#now());
		this.#db.prepare("DELETE FROM ha_undo_log WHERE id IN (SELECT id FROM ha_undo_log ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?)").run(this.#keep);
		return id;
	}

	/** The write succeeded: make the row undoable, with what Home Assistant actually did (when it differs). */
	finalize(id: string, before: Json, after: Json): void {
		this.#db.prepare("UPDATE ha_undo_log SET before_json = ?, after_json = ?, undone_at = NULL WHERE id = ?").run(before === null ? null : JSON.stringify(before), JSON.stringify(after), id);
	}

	/** The write failed: nothing changed, so there is nothing to undo. */
	discard(id: string): void {
		this.#db.prepare("DELETE FROM ha_undo_log WHERE id = ?").run(id);
	}

	get(id: string): HaUndoEntry | undefined {
		const row = this.#db.prepare("SELECT id, kind, target_id, summary, before_json, after_json, actor_user_id, undone_at FROM ha_undo_log WHERE id = ?").get(id) as Row | undefined;
		if (row === undefined) return undefined;
		return {
			id: row.id,
			kind: row.kind as HaUndoKind,
			targetId: row.target_id,
			summary: row.summary,
			before: row.before_json === null ? null : (JSON.parse(row.before_json) as Json),
			after: row.after_json === null ? null : (JSON.parse(row.after_json) as Json),
			actorUserId: row.actor_user_id,
			undoneAt: row.undone_at === PENDING ? null : row.undone_at,
			pending: row.undone_at === PENDING,
		};
	}

	async undo(id: string, ha: HaClient, actor: { userId: number; role: UserRole; canAutomations: boolean }): Promise<{ id: string; kind: HaUndoKind; targetId: string; summary: string }> {
		const found = this.get(id);
		if (found === undefined) throw new HaUndoError("no such change", 404);
		return this.locked(found.kind, found.targetId, () => this.#undoLocked(id, ha, actor));
	}

	async #undoLocked(id: string, ha: HaClient, actor: { userId: number; role: UserRole; canAutomations: boolean }): Promise<{ id: string; kind: HaUndoKind; targetId: string; summary: string }> {
		const entry = this.get(id);
		if (entry === undefined) throw new HaUndoError("no such change", 404);
		if (entry.pending) throw new HaUndoError("this change never finished applying (it failed, or its result is unknown), so it cannot be undone here", 409);
		if (entry.undoneAt !== null) throw new HaUndoError("already undone", 409, true);
		if (!(actor.role === "admin" || (actor.canAutomations && entry.actorUserId === actor.userId))) throw new HaUndoError("not allowed to undo this change", 403);
		// Claim first, restore second: two taps never both write; a refused or failed restore releases the claim.
		const claimed = this.#db.prepare("UPDATE ha_undo_log SET undone_at = ? WHERE id = ? AND undone_at IS NULL").run(this.#now(), id);
		if (Number(claimed.changes) !== 1) throw new HaUndoError("already undone", 409, true);
		const release = () => this.#db.prepare("UPDATE ha_undo_log SET undone_at = NULL WHERE id = ?").run(id);
		let current: string;
		try {
			current = await this.#live(entry, ha);
		} catch (error) {
			release();
			throw new HaUndoError(`could not read the current version from Home Assistant to check it: ${(error as Error).message}`, 502);
		}
		if (current !== comparable(entry.kind, entry.after)) {
			release();
			throw new HaUndoError(`${entry.targetId} was changed again in Home Assistant after this change; Undo would overwrite that, so it was refused`, 409);
		}
		if (entry.kind === "dashboard_entry") {
			const contents = await ha.readDashboard(entry.targetId).catch((error: Error) => error);
			if (contents !== null) {
				release();
				throw new HaUndoError(contents instanceof Error ? `could not check the dashboard's contents: ${contents.message}` : `the dashboard ${entry.targetId} has contents of its own now, so Undo will not remove it`, contents instanceof Error ? 502 : 409);
			}
		}
		try {
			await this.#restore(entry, ha);
		} catch (error) {
			release();
			throw new HaUndoError(`Home Assistant did not take the old version back: ${(error as Error).message}`, 502);
		}
		return { id: entry.id, kind: entry.kind, targetId: entry.targetId, summary: entry.summary };
	}

	/** The item as it is in Home Assistant now, in the comparable form of the recorded `after`. */
	async #live(entry: HaUndoEntry, ha: HaClient): Promise<string> {
		const { kind, targetId, after } = entry;
		if (kind === "automation" || kind === "script" || kind === "scene") {
			return comparable(kind, await ha.readConfigItem(kind, targetId));
		}
		if (kind === "dashboard") {
			return comparable(kind, await ha.readDashboard(targetId));
		}
		if (kind === "dashboard_entry") return comparable(kind, await dashboardEntry(ha, targetId));
		const want = isObject(after) ? after : {};
		const reg = await ha.getEntityRegistry(targetId);
		const live: Record<string, unknown> = {};
		for (const field of REGISTRY_FIELDS) if (field in want) live[field] = registryValue(field, reg?.[field]);
		const device = want[DEVICE_KEY];
		if (isObject(device) && typeof device.device_id === "string") {
			live[DEVICE_KEY] = { device_id: device.device_id, area_id: await deviceArea(ha, device.device_id) };
		}
		return canonical(live);
	}

	async #restore(entry: HaUndoEntry, ha: HaClient): Promise<void> {
		const { kind, targetId, before } = entry;
		if (kind === "automation" || kind === "script" || kind === "scene") {
			await (before === null ? ha.deleteConfigItem(kind, targetId) : ha.saveConfigItem(kind, targetId, before));
			await ha.callService(kind, "reload").catch(() => undefined); // Best effort: the file is already restored.
		} else if (kind === "entity_registry") {
			// Only the keys the change patched, with their raw registry values (never an inherited area).
			const old = isObject(before) ? before : {};
			const patch = Object.fromEntries(REGISTRY_FIELDS.filter((f) => f in old).map((f) => [f, registryValue(f, old[f])]));
			if (Object.keys(patch).length > 0) await ha.updateEntityRegistry(targetId, patch, { deviceFallback: false });
			const device = old[DEVICE_KEY];
			if (isObject(device) && typeof device.device_id === "string") {
				await ha.wsCommand({ type: "config/device_registry/update", device_id: device.device_id, area_id: device.area_id ?? null });
			}
		} else if (kind === "dashboard_entry") {
			await removeDashboard(ha, targetId);
		} else {
			await (before === null ? ha.deleteDashboard(targetId) : ha.saveDashboard(targetId, before));
		}
	}
}
