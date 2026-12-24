/** Settings → Account → All your data → Import your data (the server side: packages/server/src/api/data-import-file.ts). */
import { appPath } from "../../lib/base-url.ts";

/** The server takes at most this much in one request. */
export const PART_BYTES = 8 * 1024 * 1024;

export type ImportStep = { at: "sending"; percent: number } | { at: "checking" };

/** A refusal keeps `id` when the server still has the upload: only the code has to be typed again. */
export type ImportOutcome = { ok: true } | { ok: false; error: string; id?: string };

const url = (path: string): string => appPath(`/api/data-import${path}`);

/** Whether this install takes an import; undefined when the server cannot say. The demo has no server and is in use. */
export async function fetchImportEmpty(mock: boolean): Promise<boolean | undefined> {
	if (mock) return false;
	try {
		const res = await fetch(url(""), { credentials: "same-origin" });
		return res.ok ? ((await res.json()) as { empty: boolean }).empty : undefined;
	} catch {
		return undefined;
	}
}

type Answer = { ok: true; id: string } | { ok: false; error: string; status: number };

async function post(path: string, body: Blob | string): Promise<Answer> {
	try {
		const res = await fetch(url(path), { method: "POST", credentials: "same-origin", body });
		const answer = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
		return res.ok ? { ok: true, id: answer.id ?? "" } : { ok: false, status: res.status, error: answer.error ?? `Jeffi answered ${res.status}` };
	} catch {
		return { ok: false, status: 0, error: "Can't reach Jeffi. Try again." };
	}
}

/** Send the file in parts (unless `uploaded` names an upload the server has), then have it checked with the code. */
export async function importData(file: Blob, code: string, onStep: (step: ImportStep) => void, uploaded?: string): Promise<ImportOutcome> {
	let id = uploaded ?? "";
	if (uploaded === undefined) {
		if (file.size === 0) return { ok: false, error: "This file is empty." };
		for (let at = 0; at < file.size; at += PART_BYTES) {
			onStep({ at: "sending", percent: Math.floor((at / file.size) * 100) });
			const sent = await post(`/part?offset=${at}${at === 0 ? "" : `&id=${encodeURIComponent(id)}`}`, file.slice(at, at + PART_BYTES));
			if (!sent.ok) return { ok: false, error: sent.error };
			id = sent.id;
		}
	}
	onStep({ at: "checking" });
	const done = await post("/finish", JSON.stringify({ id, code: code.trim() }));
	if (done.ok) return { ok: true };
	// 409: the server does not have this upload (any more). 0: nobody knows; send it again.
	return { ok: false, error: done.error, ...(done.status === 409 || done.status === 0 ? {} : { id }) };
}
