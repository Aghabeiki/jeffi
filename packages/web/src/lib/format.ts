import type { Json } from "@jeffi/shared/protocol";

export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) ms = 0;
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const s = Math.floor(ms / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
	const h = Math.floor(m / 60);
	return `${h}h ${String(m % 60).padStart(2, "0")}m`;
}

/** Elapsed for the status line: 0s, 12s, 1m 03s. */
export function formatElapsed(ms: number): string {
	return ms < 1000 ? "0s" : formatDuration(ms);
}

export function formatTokens(n: number): string {
	if (!Number.isFinite(n) || n < 0) return "0";
	if (n < 1000) return String(Math.round(n));
	if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
	if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
	return `${(n / 1_000_000).toFixed(1)}M`;
}

/** "512 B", "2.0 KiB", "12 KiB", "1.5 MiB". */
export function formatBytes(n: number): string {
	return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KiB` : `${(n / 1024 / 1024).toFixed(1)} MiB`;
}

export function formatCost(usd: number): string {
	if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
	if (usd < 0.01) return `$${usd.toFixed(3)}`;
	return `$${usd.toFixed(2)}`;
}

/** The part of a conversation's cost that no model row carries (sub-agent and tool usage); 0 when the rows add up. */
export function costOutsideModels(total: number, byModel: Record<string, { costUsd: number }> | undefined): number {
	const rows = Object.values(byModel ?? {}).reduce((sum, u) => sum + u.costUsd, 0);
	return total - rows > 0.0005 ? total - rows : 0; // below half a mill the footer cannot show a difference
}

export function formatCountdown(ms: number): string {
	if (ms <= 0) return "expired";
	const s = Math.ceil(ms / 1000);
	const m = Math.floor(s / 60);
	if (m >= 60) return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
	return `${m}:${String(s % 60).padStart(2, "0")}`;
}

/** How long "don't ask again" lasts, as the approval option says it: both limits when the idle one can end it first. */
export function grantOfferText(grant: { minutes: number; scope: "timed" | "run"; idleMinutes?: number }): string {
	if (grant.scope === "run") return "for the rest of this run";
	if (grant.idleMinutes === undefined || grant.idleMinutes >= grant.minutes) return `for ${grant.minutes} min`;
	return `for up to ${grant.minutes} min (ends after ${grant.idleMinutes} min idle)`;
}

/** When a standing approval ends, and which of its two limits (time, owner idle) ends it. */
export function grantEndsText(grant: { expiresAt: number; limitAt?: number; idleMinutes?: number }, now: number): string {
	const ends = `ends in ${formatCountdown(grant.expiresAt - now)}`;
	if (grant.limitAt === undefined || grant.idleMinutes === undefined) return ends;
	if (grant.expiresAt < grant.limitAt) return `${ends} if idle (idle limit ${grant.idleMinutes} min; time limit in ${formatCountdown(grant.limitAt - now)})`;
	return `${ends} (time limit; idle limit ${grant.idleMinutes} min)`;
}

export function formatRelative(at: number, now: number): string {
	const d = Math.max(0, now - at);
	if (d < 45_000) return "now";
	const m = Math.round(d / 60_000);
	if (m < 60) return `${m}m`;
	const h = Math.round(m / 60);
	if (h < 24) return `${h}h`;
	return `${Math.round(h / 24)}d`;
}

export function formatClock(at: number): string {
	const d = new Date(at);
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function isRecord(v: Json | undefined): v is { [key: string]: Json } {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Compact one-line JSON for headers. */
export function compactJson(v: Json, max = 120): string {
	let s: string;
	try {
		s = JSON.stringify(v) ?? "";
	} catch {
		s = String(v);
	}
	return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function countLines(text: string): number {
	if (!text) return 0;
	let n = 1;
	for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
	if (text.endsWith("\n")) n--;
	return n;
}

/** Rows of cells (the first is the head) as a Markdown table. */
export function markdownTable(rows: string[][]): string {
	const row = (cells: string[]) => `| ${cells.map((c) => c.trim().replace(/\s+/g, " ").replaceAll("|", "\\|")).join(" | ")} |`;
	const [head = [], ...body] = rows;
	return [row(head), `|${" --- |".repeat(head.length)}`, ...body.map(row)].join("\n");
}
