/**
 * Settings → Account → Export / Import (the file itself: packages/server/src/store/export.ts). Download is a plain link
 * (the session cookie goes along); a file is checked first (`dryRun`), then applied on the owner's second click.
 */
import { appPath } from "../../lib/base-url.ts";

export interface ImportSection {
	id: string;
	label: string;
	changed: string[];
}

export interface ImportSecret {
	name: string;
	what: string;
}

export interface ImportReport {
	dryRun: boolean;
	sections: ImportSection[];
	missingSecrets: ImportSecret[];
}

export type ImportOutcome = { ok: true; report: ImportReport } | { ok: false; error: string };

/** The settings download link, under the page's base path (read at render time). */
export function exportUrl(): string {
	return appPath("/api/settings/export");
}

/** Parse the text of a chosen file; the error is for the owner. */
export function parseSettingsFile(text: string): { ok: true; document: unknown } | { ok: false; error: string } {
	try {
		const document = JSON.parse(text) as unknown;
		if (document === null || typeof document !== "object" || Array.isArray(document)) return { ok: false, error: "This is not a Jeffi settings file." };
		return { ok: true, document };
	} catch {
		return { ok: false, error: "This file is not valid JSON, so it is not a Jeffi settings file." };
	}
}

/** Ask the server to check (`apply` false) or apply a parsed settings file. */
export async function sendSettingsFile(document: unknown, apply: boolean): Promise<ImportOutcome> {
	try {
		const res = await fetch(appPath("/api/settings/import"), {
			method: "POST",
			credentials: "same-origin",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ document, dryRun: !apply }),
		});
		const body = (await res.json().catch(() => ({}))) as Partial<ImportReport> & { error?: string };
		if (!res.ok) return { ok: false, error: body.error ?? `Jeffi answered ${res.status}` };
		return { ok: true, report: { dryRun: body.dryRun === true, sections: body.sections ?? [], missingSecrets: body.missingSecrets ?? [] } };
	} catch {
		return { ok: false, error: "Can't reach Jeffi" };
	}
}

/** One line per section for the owner: what it is and what the file would change. */
export function sectionLine(s: ImportSection): string {
	return s.changed.length === 0 ? `${s.label}: no change` : `${s.label}: ${s.changed.join(", ")}`;
}

export function sectionsSummary(report: ImportReport): string {
	const changing = report.sections.filter((s) => s.changed.length > 0).length;
	return `${report.sections.length} section${report.sections.length === 1 ? "" : "s"} in the file, ${changing} would change.`;
}
