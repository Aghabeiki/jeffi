import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { HookApi, ToolHookCall } from "@earendil-works/pi-durable";
import type { Origin } from "../guard/types.ts";
import { type StoredVaultWait, UNLOCK_KEY, VaultUnlockSignal } from "../vault/waits.ts";
import { CALL_MEMO } from "./call-context.ts";
import type { GateOptions, GateStop } from "./gate.ts";

/**
 * Park the call until the owner unlocks the vault (interactive only): the wait is memoized on the call (durable), the
 * call sleeps on the unlock signal, and every wake re-runs this. Undefined when the vault is on and unlocked, or was
 * unlocked and locked again since the wait (the tool itself reports the locked vault then).
 */
export async function parkUntilVaultUnlocked(o: {
	options: GateOptions;
	call: ToolHookCall;
	api: HookApi;
	context: Context;
	origin: Origin;
	hostLabel: string | undefined;
	summary: string;
}): Promise<GateStop | undefined> {
	if (o.options.vault === undefined || o.options.vault.unlocked()) return undefined;
	if (o.origin === "unattended") {
		return {
			block: "The vault is locked and this run is unattended, so nothing was run. Do not retry; report to the owner that this needs the vault unlocked (or an observer identity for read-only work).",
		};
	}
	const unlock = await o.api.readSignal(VaultUnlockSignal, UNLOCK_KEY, o.context);
	if (unlock === undefined) {
		const createdAt = await o.api.memo<number>(CALL_MEMO.vaultUntilCreated, o.api.now(), o.context);
		const until = await o.api.memo<number>(CALL_MEMO.vaultUntil, createdAt + o.options.approvalTimeoutMs(), o.context);
		const wait: StoredVaultWait = {
			conversationId: String(o.api.conversationId),
			callId: o.call.id,
			tool: o.call.name,
			...(o.hostLabel === undefined ? {} : { host: o.hostLabel }),
			summary: o.options.guard.redact(o.summary),
			createdAt,
			expiresAt: until,
		};
		await o.api.memo(CALL_MEMO.vaultWait, wait as unknown as JsonValue, o.context);
		return { sleep: { signals: [VaultUnlockSignal.key(UNLOCK_KEY)], until } };
	}
	if (unlock.kind === "expired") {
		return { block: "The vault was not unlocked in time; the call did not run. Do not retry on your own; tell the owner it needs the vault unlocked, and wait." };
	}
	// Delivered but locked again since: the tool itself reports the locked vault.
	return undefined;
}
