/**
 * Calls parked until the owner unlocks the vault: every live `pi.tool` task sleeping on the unlock signal, rebuilt from
 * the task graph (so a restart finds the same waits), with what the gate memoized about the call. Unlocking delivers the
 * signal to all of them.
 */
import type { VaultWait } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineSignal, type Harness, type TaskGraph, type TaskId, type WatchHandle } from "@earendil-works/pi-durable";
import { num, obj } from "@earendil-works/pi-schema";
import { CALL_MEMO } from "../approvals/call-context.ts";

export const VaultUnlockSignal = defineSignal({ name: "jeffi.vault.unlock", version: 1, schema: obj({ at: num() }) });
export const UNLOCK_KEY = "unlock";

export type StoredVaultWait = Omit<VaultWait, "id">;

export class VaultWaits {
	readonly #harness: Harness;
	readonly #pending = new Map<number, VaultWait>();
	readonly #listeners = new Set<() => void>();
	#watch: WatchHandle<TaskGraph> | undefined;
	#refresh: Promise<void> = Promise.resolve();

	constructor(harness: Harness) {
		this.#harness = harness;
	}

	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	async start(context: Context = BACKGROUND_CONTEXT): Promise<void> {
		const watch = await this.#harness.watchTaskGraph(context);
		this.#watch = watch;
		await this.#sync(watch.value, context);
		watch.start(async (call) => {
			if (call.kind !== "value") return;
			this.#refresh = this.#sync(call.value, context);
			await this.#refresh;
		});
	}

	settled(): Promise<void> {
		return this.#refresh;
	}

	list(): VaultWait[] {
		return [...this.#pending.values()].sort((a, b) => a.createdAt - b.createdAt);
	}

	/** Wake every parked call (after a successful unlock). */
	async release(context: Context = BACKGROUND_CONTEXT): Promise<number> {
		await this.#refresh;
		let woken = 0;
		for (const id of [...this.#pending.keys()]) {
			const result = await this.#harness
				.commit((tx) => tx.signal(id as TaskId, VaultUnlockSignal, UNLOCK_KEY, { at: Date.now() }), context)
				.catch(() => "failed" as const);
			if (result === "delivered") woken++;
		}
		return woken;
	}

	async stop(): Promise<void> {
		await this.#watch?.stop();
		this.#watch = undefined;
		this.#listeners.clear();
	}

	async #sync(graph: TaskGraph, context: Context): Promise<void> {
		const parked = new Set<number>();
		for (const node of Object.values(graph.tasks)) {
			if (node.kind !== "pi.tool" || node.state.status !== "sleeping") continue;
			if (!node.state.signals?.some((s) => s.signal === VaultUnlockSignal.name && s.key === UNLOCK_KEY)) continue;
			parked.add(node.id as number);
		}
		let changed = false;
		for (const id of [...this.#pending.keys()]) {
			if (!parked.has(id)) {
				this.#pending.delete(id);
				changed = true;
			}
		}
		for (const id of parked) {
			if (this.#pending.has(id)) continue;
			const record = await this.#harness.getTask(id as TaskId, context).catch(() => undefined);
			const stored = record?.memos?.[CALL_MEMO.vaultWait] as unknown as StoredVaultWait | undefined;
			if (record === undefined || record.state.status !== "sleeping" || stored === undefined) continue;
			this.#pending.set(id, { id: String(id), ...stored });
			changed = true;
		}
		if (changed) {
			for (const listener of this.#listeners) {
				try {
					listener();
				} catch (error) {
					console.error("vault waits listener failed:", (error as Error).message);
				}
			}
		}
	}
}
