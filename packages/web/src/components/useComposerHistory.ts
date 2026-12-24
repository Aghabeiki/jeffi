/** The composer's prompt history: per person, kept in localStorage, forgotten on sign-out. */
import { useCallback, useMemo } from "react";
import { InputHistory } from "../lib/history.ts";
import { onSignOut } from "../state/auth.ts";

/** Prompt history is per person: under Ingress or on a shared tablet every account shares one origin. */
const HISTORY_PREFIX = "jeffi.history";
const historyKey = (userId: number | undefined) => `${HISTORY_PREFIX}.${userId ?? 0}`;

function loadHistory(key: string): string[] {
	try {
		const v = JSON.parse(localStorage.getItem(key) ?? "[]") as unknown;
		return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
	} catch {
		return [];
	}
}

// Signing out forgets every history on this device (and the pre-per-person shared one).
onSignOut(() => {
	try {
		for (const k of Object.keys(localStorage)) if (k === HISTORY_PREFIX || k.startsWith(`${HISTORY_PREFIX}.`)) localStorage.removeItem(k);
	} catch {
		/* storage blocked */
	}
});

export function useComposerHistory(userId: number | undefined) {
	const storeKey = historyKey(userId);
	const history = useMemo(() => new InputHistory(loadHistory(storeKey)), [storeKey]);
	const remember = useCallback(
		(t: string) => {
			history.push(t);
			try {
				localStorage.setItem(storeKey, JSON.stringify(history.all));
			} catch {
				/* ignore */
			}
		},
		[history, storeKey],
	);
	return { history, remember };
}
