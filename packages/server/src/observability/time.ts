import { ObsError } from "./http.ts";

const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** `90s`, `5m`, `1h30m`, `7d` → milliseconds. */
export function parseDuration(text: string): number | undefined {
	const t = text.trim();
	if (!/^(?:\d+(?:ms|s|m|h|d|w))+$/.test(t)) return undefined;
	let total = 0;
	for (const m of t.matchAll(/(\d+)(ms|s|m|h|d|w)/g)) total += Number(m[1]) * UNIT_MS[m[2]!]!;
	return total;
}

/** `now`, `now-1h`, `-30m`, unix seconds or milliseconds, or an ISO 8601 time → epoch milliseconds. */
export function parseTime(input: string, now: number, what: string): number {
	const t = input.trim();
	const rel = /^(?:now)?\s*([+-])\s*(\w+)$/.exec(t);
	if (t === "now" || t === "") return now;
	if (rel) {
		const d = parseDuration(rel[2]!);
		if (d === undefined) throw new ObsError(`${what}: cannot read "${input}" (use now, now-1h, a unix time or an ISO time)`);
		return rel[1] === "-" ? now - d : now + d;
	}
	if (/^\d{9,10}(?:\.\d+)?$/.test(t)) return Math.round(Number(t) * 1000);
	if (/^\d{12,13}$/.test(t)) return Number(t);
	if (/^\d{4}-\d{2}-\d{2}/.test(t)) {
		const ms = Date.parse(t);
		if (!Number.isNaN(ms)) return ms;
	}
	throw new ObsError(`${what}: cannot read "${input}" (use now, now-1h, a unix time or an ISO time)`);
}

export const iso = (ms: number): string => new Date(ms).toISOString();

export function humanDuration(ms: number): string {
	if (ms % 86_400_000 === 0) return `${ms / 86_400_000}d`;
	if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
	if (ms % 60_000 === 0) return `${ms / 60_000}m`;
	return `${Math.round(ms / 1000)}s`;
}
