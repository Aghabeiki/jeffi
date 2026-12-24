/**
 * Settings → Account → "Addresses you open Jeffi from": browser-side checks of an address (the server checks again, with
 * the same rules as packages/server/src/auth/origins.ts) and the calls to /api/auth/origins.
 */
import { checkOrigin, MAX_ORIGINS } from "@jeffi/shared/protocol";
import { appPath } from "../../lib/base-url.ts";

export interface OriginsView {
	/** Saved in Settings (editable). */
	origins: string[];
	/** From JEFFI_ORIGINS (read-only). */
	env: string[];
	revision: number;
	/** Jeffi's own address as the server sees this request. */
	own: string | null;
}

/** Problem with adding `raw` to `list` (and `env`, which counts as already there), or undefined. */
export function addProblem(raw: string, list: string[], env: string[] = []): string | undefined {
	const r = checkOrigin(raw);
	if (!r.ok) return r.error;
	if (list.includes(r.origin) || env.includes(r.origin)) return "Already in the list.";
	if (list.length >= MAX_ORIGINS) return `At most ${MAX_ORIGINS} addresses.`;
	return undefined;
}

/** True when the page's own address (location.origin) is neither saved nor from the environment. */
export function canAddThisPage(pageOrigin: string, view: Pick<OriginsView, "origins" | "env" | "own">): boolean {
	if (pageOrigin === "" || pageOrigin === "null") return false;
	if (view.own === pageOrigin) return false;
	return !view.origins.includes(pageOrigin) && !view.env.includes(pageOrigin) && checkOrigin(pageOrigin).ok;
}

type Result = { ok: true; view: OriginsView } | { ok: false; error: string };

export async function fetchOriginsView(): Promise<Result> {
	try {
		const res = await fetch(appPath("/api/auth/origins"), { credentials: "same-origin", cache: "no-store" });
		const data = (await res.json().catch(() => ({}))) as OriginsView & { error?: string };
		return res.ok ? { ok: true, view: data } : { ok: false, error: data.error ?? `Jeffi answered ${res.status}` };
	} catch {
		return { ok: false, error: "Can't reach Jeffi" };
	}
}

export async function saveOriginsView(origins: string[], revision: number): Promise<Result> {
	try {
		const res = await fetch(appPath("/api/auth/origins"), {
			method: "POST",
			credentials: "same-origin",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ origins, revision }),
		});
		const data = (await res.json().catch(() => ({}))) as OriginsView & { error?: string };
		return res.ok ? { ok: true, view: data } : { ok: false, error: data.error ?? `Jeffi answered ${res.status}` };
	} catch {
		return { ok: false, error: "Can't reach Jeffi" };
	}
}
