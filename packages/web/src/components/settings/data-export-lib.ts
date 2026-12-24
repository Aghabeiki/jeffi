/** Settings → Account → All your data (the server side: packages/server/src/api/data-export-file.ts). */
import { appPath } from "../../lib/base-url.ts";

export type DataExportOutcome = { ok: true; code: string; id: string; size: number } | { ok: false; error: string };

/** The address of the file, under the page's base path (read at call time). With an id: the file of that export only. */
export function exportFileUrl(id?: string): string {
	return appPath(`/api/data-export/file${id === undefined ? "" : `?id=${encodeURIComponent(id)}`}`);
}

/** Make the file. The export code is in this answer only. The demo has no server and answers with an invented one. */
export async function makeDataExport(mock: boolean): Promise<DataExportOutcome> {
	if (mock) {
		await new Promise((resolve) => setTimeout(resolve, 600));
		return { ok: true, code: "demo-code-opens-nothing-demo-code-opens-no0", id: "demo", size: 48_700_000 };
	}
	try {
		const res = await fetch(exportFileUrl(), { method: "POST", credentials: "same-origin" });
		const body = (await res.json().catch(() => ({}))) as { code?: string; id?: string; size?: number; error?: string };
		if (!res.ok || body.code === undefined || body.id === undefined) return { ok: false, error: body.error ?? `Jeffi answered ${res.status}` };
		return { ok: true, code: body.code, id: body.id, size: body.size ?? 0 };
	} catch {
		return { ok: false, error: "Can't reach Jeffi" };
	}
}

/** Whether the server still has the file: it deletes it after a complete download. */
async function exportFileThere(id: string): Promise<boolean> {
	try {
		return (await fetch(exportFileUrl(id), { method: "HEAD", credentials: "same-origin" })).ok;
	} catch {
		return false;
	}
}

function saveFile(url: string): void {
	const link = document.createElement("a");
	link.href = url;
	link.download = "";
	link.click();
}

/**
 * A click on Download. Every click asks first and never follows the plain link: once the file is gone (downloaded, or
 * another export was made), the link would save the refusal as the file. False when it is gone.
 */
export async function downloadExport(click: { preventDefault(): void }, mock: boolean, id: string, save: (url: string) => void = saveFile): Promise<boolean> {
	click.preventDefault();
	if (mock) return true;
	if (!(await exportFileThere(id))) return false;
	save(exportFileUrl(id));
	return true;
}
