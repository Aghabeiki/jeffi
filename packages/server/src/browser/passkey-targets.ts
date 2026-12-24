/**
 * The page guard's view of the browser's targets (passkey-guard.ts): the record kept per guarded page or iframe target,
 * the bounded "seen" sets, fixed-text failure reasons, and the switch-off that takes the wrapper out of every target again.
 */
import type { PasskeyConn } from "./passkey.ts";
import type { ShimNames } from "./passkey-shim.ts";

export interface Target {
	targetId: string;
	type: string;
	url: string;
	/** The session this target was attached from (an iframe target's embedding page or frame): how its top-level site is found. */
	parentSessionId?: string;
	/** Every step of the setup succeeded and the wrapper was seen (a get from a target that is not ready is refused). */
	ready: boolean;
	/** Why this target is not guarded (fixed text, never the protocol's); undefined = guarded or not applicable. */
	problem?: string;
	/** Resolves when the setup commands have all finished (never rejects). */
	done: Promise<void>;
	/** `Page.addScriptToEvaluateOnNewDocument`'s identifiers, to remove the wrapper again. */
	scripts: string[];
}

export const STEP_MS = 5_000;
const RELEASE_MS = 2_000;
const SEEN_LIMIT = 500;

/** Remember a key in a bounded set: the oldest goes first (never a wholesale clear, which would forget live entries). */
export function remember(set: Set<string>, key: string): void {
	if (set.size >= SEEN_LIMIT) set.delete(set.values().next().value!);
	set.add(key);
}

/** Never the protocol's text (it may echo request data): only the command and a coarse kind. */
export function reason(method: string, error: unknown): string {
	return `${method} ${/timed out/i.test(String((error as Error)?.message)) ? "timed out" : "failed"}`;
}

export function hostOf(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return "";
	}
}

/**
 * Take the wrapper out of every target (best effort, bounded; nothing to do on a closed connection): the wrapper is
 * switched off in every frame it ran in, its script removed, auto-attach and `Runtime` disabled.
 */
export async function releaseTargets(conn: PasskeyConn, names: ShimNames, targets: Map<string, Target>, contexts: Map<string, string>): Promise<void> {
	const send = (method: string, params: Record<string, unknown>, sessionId?: string, contextId?: number) =>
		conn.send(method, { ...params, ...(contextId === undefined ? {} : { contextId }) }, sessionId, RELEASE_MS).then(() => undefined, () => undefined);
	const off = `typeof window[${JSON.stringify(names.res)}]==="function"&&window[${JSON.stringify(names.res)}]("", false, "passkeys are not available here")`;
	await Promise.all(
		[...targets].map(async ([sessionId, target]) => {
			// Every frame the script ran in has its own wrapper: the main frame, and each same-process iframe's context.
			const frames = [...contexts.keys()].filter((key) => key.startsWith(`${sessionId}:`)).map((key) => Number(key.slice(sessionId.length + 1)));
			await Promise.all([send("Runtime.evaluate", { expression: off }, sessionId), ...frames.map((id) => send("Runtime.evaluate", { expression: off }, sessionId, id))]);
			await Promise.all([
				...target.scripts.map((identifier) => send("Page.removeScriptToEvaluateOnNewDocument", { identifier }, sessionId)),
				send("Runtime.removeBinding", { name: names.bind }, sessionId),
				send("Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }, sessionId),
			]);
			await send("Runtime.disable", {}, sessionId);
		}),
	);
	await send("Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true });
}
