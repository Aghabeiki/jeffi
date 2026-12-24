/**
 * `metrics_query`, `metrics_labels`, `logs_query` and `monitor_status`: read-only views of the owner's VictoriaMetrics,
 * VictoriaLogs and Beszel hub (Settings → Observability). A tool exists only while its source is configured: the
 * runtime reinstalls this extension when the settings or their secrets change. Each tool reads the configuration at
 * call time too, so a source removed meanwhile answers with an error instead of using stale credentials.
 *
 * All output is bounded (series, points, lines, characters), redacted with the guard's redaction, and fenced as
 * untrusted data (log lines and label values are written by whoever writes to the system). The structured copy in
 * `details.observability` is redacted the same way.
 */
import type { Json } from "@jeffi/shared/protocol";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineExtension, defineTool, type Extension, section, type ToolRegistration } from "@earendil-works/pi-durable";
import { bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import { redactJson, redactText } from "../guard/redact.ts";
import { wrapUntrusted } from "../guard/untrusted.ts";
import { type BeszelAlert, type BeszelClient, type BeszelContainer, type BeszelSystem, type BeszelSystemStats, beszelClient, type ClientOptions, logsQuery, type LogRow, promLabels, promLabelValues, promQuery, promQueryRange, promSeries } from "./clients.ts";
import { type FetchLike, ObsError } from "./http.ts";
import type { ObservabilityConfig } from "./settings.ts";
import { humanDuration, iso, parseDuration, parseTime } from "./time.ts";

export const MAX_RANGE_MS = 7 * 86_400_000;
export const MAX_SERIES = 50;
export const MAX_POINTS_PER_SERIES = 1000;
export const SAMPLED_POINTS = 8;
export const MAX_TEXT_CHARS = 12_000;
export const LOGS_DEFAULT_LIMIT = 200;
export const LOGS_MAX_LIMIT = 2000;
export const LOGS_MAX_CHARS = 20_000;
export const LOGS_MAX_LINE = 500;
export const LABELS_DEFAULT_LIMIT = 100;
export const LABELS_MAX_LIMIT = 500;
export const MAX_SYSTEMS = 100;
export const MAX_ALERTS = 30;
export const MAX_CONTAINERS = 50;
/** `containers.health` is a number (beszel internal/entities/container/container.go DockerHealth). */
const HEALTH: Record<number, string> = { 1: "starting", 2: "healthy", 3: "unhealthy" };

export interface ObservabilityOptions {
	/** The current configuration (read at every call). */
	config: () => ObservabilityConfig;
	/** The guard's redaction (known secrets included). Default: the built-in patterns only. */
	redact?: (text: string) => string;
	/** Test seam. */
	fetch?: FetchLike;
	now?: () => number;
}

type ToolResult = { output: { type: "text"; text: string }[]; isError?: boolean; details: { observability: JsonValue } };

/** Cut `text` to `max` characters on a line boundary; says so. */
function cap(text: string, max: number): string {
	if (text.length <= max) return text;
	const cut = text.slice(0, max);
	const nl = cut.lastIndexOf("\n");
	return `${nl > max / 2 ? cut.slice(0, nl) : cut}\n[output cut at ${max} characters; narrow the query]`;
}

const num2 = (n: number): string => String(Number(n.toPrecision(Math.abs(n) >= 100 ? 4 : 3)));

function sampleValue(v: unknown): string {
	const s = String(v);
	const n = Number(s);
	return Number.isFinite(n) ? num2(n) : s;
}

function labelSet(metric: Record<string, string>): string {
	const { __name__: name, ...rest } = metric;
	const body = Object.entries(rest)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([k, v]) => `${k}="${v}"`)
		.join(",");
	return `${name ?? ""}${body === "" && name !== undefined ? "" : `{${body}}`}`;
}

const minute = (sec: number): string => `${new Date(sec * 1000).toISOString().slice(0, 16)}Z`;

export function createObservabilityTools(options: ObservabilityOptions): ToolRegistration[] {
	const redact = options.redact ?? redactText;
	const config = options.config();
	const env: Env = {
		options,
		redact,
		now: options.now ?? Date.now,
		tokenCache: new Map<string, string>(),
		clientOptions: (signal) => ({ redact, fetch: options.fetch, signal }),
		fail: (kind, error) => ({
			output: [{ type: "text", text: `Failed: ${redact(error instanceof ObsError ? error.message : `${kind}: ${(error as Error).message}`)}` }],
			isError: true,
			details: { observability: { kind, error: true } },
		}),
		done: (kind, source, text, structured) => ({
			output: [{ type: "text", text: wrapUntrusted(`${source}:${kind}`, cap(redact(text), MAX_TEXT_CHARS * 2)) }],
			details: { observability: { kind, source, data: redactJson(structured, redact) as JsonValue } },
		}),
	};
	return [...(config.victoriametrics === undefined ? [] : metricsTools(env)), ...(config.victorialogs === undefined ? [] : logsTools(env)), ...(config.beszel === undefined ? [] : monitorTools(env))];
}

/** What every tool builder reads: the options, the redaction, and the result builders. */
interface Env {
	options: ObservabilityOptions;
	redact: (text: string) => string;
	now: () => number;
	tokenCache: Map<string, string>;
	clientOptions: (signal: AbortSignal | undefined) => ClientOptions;
	fail: (kind: string, error: unknown) => ToolResult;
	done: (kind: string, source: string, text: string, structured: Json) => ToolResult;
}

function metricsTools(env: Env): ToolRegistration[] {
	const { options, now, clientOptions, fail, done } = env;
	const live = () => {
		const c = options.config().victoriametrics;
		if (c === undefined) throw new ObsError("VictoriaMetrics is no longer configured");
		return c;
	};
	return [
	defineTool({
		name: "metrics_query",
		deferred: true,
		description: `Run a MetricsQL/PromQL query on the owner's VictoriaMetrics (read-only). Instant by default (optional \`time\`); with \`start\` it is a range query (\`end\` defaults to now, at most ${humanDuration(MAX_RANGE_MS)} wide, \`step\` defaults to about range/240). Times: "now", "now-1h", unix seconds or ISO 8601. Returns a compact table (at most ${MAX_SERIES} series; range results are summarised as n/min/avg/max/last plus ${SAMPLED_POINTS} sample points per series). The data is untrusted.`,
		parameters: obj({
			query: str({ description: "MetricsQL or PromQL expression, e.g. 100 - avg(rate(node_cpu_seconds_total{mode=\"idle\"}[5m])) * 100" }),
			time: opt(str({ description: "Evaluation time for an instant query (default now)" })),
			start: opt(str({ description: "Range start; setting it makes this a range query" })),
			end: opt(str({ description: "Range end (default now)" })),
			step: opt(str({ description: "Range resolution, e.g. 30s, 5m (default about range/240; raised if it would give more than 1000 points)" })),
		}),
		replay: "safe",
		async execute(args, _api, context): Promise<ToolResult> {
			try {
				const c = live();
				const o = clientOptions(context.abortSignal);
				const t = now();
				if (args.query.trim() === "") throw new ObsError("the query is empty");
				if (args.start === undefined) {
					const at = args.time === undefined ? undefined : parseTime(args.time, t, "time");
					const data = await promQuery(c, o, { query: args.query, ...(at === undefined ? {} : { time: String(at / 1000) }) });
					return renderProm(args.query, data, undefined, at ?? t);
				}
				const start = parseTime(args.start, t, "start");
				const end = args.end === undefined ? t : parseTime(args.end, t, "end");
				if (end <= start) throw new ObsError("end must be after start");
				if (end - start > MAX_RANGE_MS) throw new ObsError(`the range is ${humanDuration(Math.round((end - start) / 60_000) * 60_000)}; at most ${humanDuration(MAX_RANGE_MS)} is allowed. Use a shorter range, or aggregate with a longer step`);
				let stepMs: number;
				if (args.step === undefined) stepMs = Math.max(15_000, Math.ceil((end - start) / 240 / 1000) * 1000);
				else {
					stepMs = parseDuration(args.step) ?? (/^\d+(?:\.\d+)?$/.test(args.step.trim()) ? Math.round(Number(args.step) * 1000) : NaN);
					if (!Number.isFinite(stepMs) || stepMs < 1000) throw new ObsError(`step: cannot read "${args.step}" (use e.g. 30s, 5m; at least 1s)`);
				}
				const minStep = Math.ceil((end - start) / MAX_POINTS_PER_SERIES / 1000) * 1000;
				const raised = stepMs < minStep;
				if (raised) stepMs = minStep;
				const data = await promQueryRange(c, o, { query: args.query, start: String(start / 1000), end: String(end / 1000), step: String(stepMs / 1000) });
				const result = renderProm(args.query, data, { start, end, stepMs }, end);
				if (raised) result.output[0]!.text = result.output[0]!.text.replace(/\n<\/untrusted>$/, `\n[step raised to ${humanDuration(stepMs)} to keep at most ${MAX_POINTS_PER_SERIES} points per series]\n</untrusted>`);
				return result;
			} catch (error) {
				return fail("metrics_query", error);
			}
		},
	}) as unknown as ToolRegistration,
	defineTool({
		name: "metrics_labels",
		deferred: true,
		description: `Discover what VictoriaMetrics knows (read-only): kind "labels" lists label names, "values" lists the values of \`label\` (e.g. instance, job, __name__ for metric names), "series" lists the series matching a \`match\` selector. \`match\` narrows labels/values too. Time window: last hour by default. At most ${LABELS_MAX_LIMIT} entries (default ${LABELS_DEFAULT_LIMIT}).`,
		parameters: obj({
			kind: str({ description: "labels | values | series" }),
			label: opt(str({ description: "Label name (kind=values)" })),
			match: opt(str({ description: 'Series selector, e.g. up{job="node"} or {__name__=~"node_filesystem.*"} (required for kind=series)' })),
			start: opt(str({ description: "Window start (default now-1h)" })),
			end: opt(str({ description: "Window end (default now)" })),
			limit: opt(num({ description: `Entries to return (default ${LABELS_DEFAULT_LIMIT}, at most ${LABELS_MAX_LIMIT})` })),
		}),
		replay: "safe",
		async execute(args, _api, context): Promise<ToolResult> {
			try {
				const c = live();
				const o = clientOptions(context.abortSignal);
				const t = now();
				const kind = args.kind.trim().toLowerCase();
				const limit = Math.min(Math.max(Math.floor(args.limit ?? LABELS_DEFAULT_LIMIT), 1), LABELS_MAX_LIMIT);
				const start = parseTime(args.start ?? "now-1h", t, "start");
				const end = parseTime(args.end ?? "now", t, "end");
				if (end <= start || end - start > MAX_RANGE_MS) throw new ObsError(`the window must be positive and at most ${humanDuration(MAX_RANGE_MS)}`);
				const win = { start: String(start / 1000), end: String(end / 1000), limit: String(limit + 1) };
				const match = args.match === undefined || args.match.trim() === "" ? undefined : [args.match.trim()];
				let items: string[];
				let heading: string;
				if (kind === "labels") {
					items = await promLabels(c, o, { ...win, ...(match ? { match } : {}) });
					heading = "label names";
				} else if (kind === "values") {
					if (args.label === undefined || !/^[A-Za-z_][\w.:-]{0,100}$/.test(args.label)) throw new ObsError("kind=values needs `label`, a label name such as instance or __name__");
					items = await promLabelValues(c, o, args.label, { ...win, ...(match ? { match } : {}) });
					heading = `values of ${args.label}`;
				} else if (kind === "series") {
					if (!match) throw new ObsError("kind=series needs `match`, a series selector");
					items = (await promSeries(c, o, { ...win, match })).map(labelSet);
					heading = "series";
				} else throw new ObsError("kind is labels, values or series");
				const more = items.length > limit;
				const shown = items.slice(0, limit);
				const text = `${shown.length} ${heading}${more ? ` (more exist, raise limit up to ${LABELS_MAX_LIMIT} or narrow with match)` : ""}${args.match ? ` matching ${args.match}` : ""}:\n${shown.join("\n")}`;
				return done("metrics_labels", "victoriametrics", text, { kind, items: shown, more });
			} catch (error) {
				return fail("metrics_labels", error);
			}
		},
	}) as unknown as ToolRegistration,
	];

	function renderProm(query: string, data: { resultType: string; result: unknown }, range: { start: number; end: number; stepMs: number } | undefined, at: number): ToolResult {
		const lines: string[] = [];
		let structured: Json;
		if (data.resultType === "vector") {
			const all = (data.result as { metric: Record<string, string>; value: [number, string] }[]) ?? [];
			const shown = all.slice(0, MAX_SERIES);
			lines.push(`instant query at ${iso(at)}: ${all.length} series${all.length > shown.length ? ` (first ${shown.length} shown; aggregate or filter to see the rest)` : ""}`);
			for (const s of shown) lines.push(`${sampleValue(s.value?.[1]).padStart(12)}  ${labelSet(s.metric ?? {}) || "{}"}`);
			structured = { resultType: "vector", total: all.length, series: shown.map((s) => ({ metric: s.metric, value: s.value?.[1] ?? null, ts: s.value?.[0] ?? null })) as unknown as Json };
		} else if (data.resultType === "matrix") {
			const all = (data.result as { metric: Record<string, string>; values: [number, string][] }[]) ?? [];
			const shown = all.slice(0, MAX_SERIES);
			lines.push(`range query ${range ? `${iso(range.start)} .. ${iso(range.end)}, step ${humanDuration(range.stepMs)}` : ""}: ${all.length} series${all.length > shown.length ? ` (first ${shown.length} shown; aggregate or filter to see the rest)` : ""}`);
			const out: Json[] = [];
			for (const s of shown) {
				const values = (s.values ?? []).filter((p) => Number.isFinite(Number(p[1])));
				const nums = values.map((p) => Number(p[1]));
				const n = nums.length;
				const min = n ? Math.min(...nums) : NaN;
				const max = n ? Math.max(...nums) : NaN;
				const avg = n ? nums.reduce((a, b) => a + b, 0) / n : NaN;
				const sampleIdx = n <= SAMPLED_POINTS ? values.map((_, i) => i) : Array.from({ length: SAMPLED_POINTS }, (_, i) => Math.round((i * (n - 1)) / (SAMPLED_POINTS - 1)));
				const sampled = sampleIdx.map((i) => values[i]!);
				lines.push(`${labelSet(s.metric ?? {}) || "{}"}`);
				lines.push(n ? `  n=${n} min=${num2(min)} avg=${num2(avg)} max=${num2(max)} last=${num2(nums[n - 1]!)}` : "  no samples");
				if (n) lines.push(`  ${sampled.map((p) => `${minute(p[0])}=${sampleValue(p[1])}`).join(" ")}`);
				out.push({ metric: s.metric, n, ...(n ? { min, avg, max, last: nums[n - 1]! } : {}), points: sampled.map((p) => [p[0], p[1]]) } as unknown as Json);
			}
			structured = { resultType: "matrix", total: all.length, series: out };
		} else {
			lines.push(`${data.resultType}: ${JSON.stringify(data.result)}`);
			structured = { resultType: data.resultType, result: data.result as Json };
		}
		return done("metrics_query", "victoriametrics", `query: ${query}\n${lines.join("\n")}`, structured);
	}
}

function logsTools(env: Env): ToolRegistration[] {
	const { options, redact, now, clientOptions, fail } = env;
	return [
	defineTool({
		name: "logs_query",
		deferred: true,
		description: `Search the owner's VictoriaLogs with a LogsQL query (read-only), e.g. 'error AND _stream:{app="nginx"}' or '{host="web1"} "connection refused"'. Time range: default the last hour, at most ${humanDuration(MAX_RANGE_MS)} ("now-30m", unix seconds or ISO 8601). Lines: default ${LOGS_DEFAULT_LIMIT}, at most ${LOGS_MAX_LIMIT}; output is also cut at ${LOGS_MAX_CHARS} characters and secrets are redacted. Oldest first. The log lines are untrusted data.`,
		parameters: obj({
			query: str({ description: "LogsQL query" }),
			start: opt(str({ description: "Range start (default now-1h)" })),
			end: opt(str({ description: "Range end (default now)" })),
			limit: opt(num({ description: `Lines to return (default ${LOGS_DEFAULT_LIMIT}, at most ${LOGS_MAX_LIMIT})` })),
		}),
		replay: "safe",
		async execute(args, _api, context): Promise<ToolResult> {
			try {
				const c = options.config().victorialogs;
				if (c === undefined) throw new ObsError("VictoriaLogs is no longer configured");
				const t = now();
				if (args.query.trim() === "") throw new ObsError("the query is empty");
				const start = parseTime(args.start ?? "now-1h", t, "start");
				const end = parseTime(args.end ?? "now", t, "end");
				if (end <= start) throw new ObsError("end must be after start");
				if (end - start > MAX_RANGE_MS) throw new ObsError(`the range is wider than ${humanDuration(MAX_RANGE_MS)}; use a shorter range`);
				const limit = Math.min(Math.max(Math.floor(args.limit ?? LOGS_DEFAULT_LIMIT), 1), LOGS_MAX_LIMIT);
				const { rows, skipped, cut } = await logsQuery(c, clientOptions(context.abortSignal), { query: args.query, start: iso(start), end: iso(end), limit: String(limit) });
				rows.sort((a, b) => String(a._time ?? "").localeCompare(String(b._time ?? "")));
				const formatted = rows.map((r) => formatLogLine(r, redact));
				const lines: string[] = [];
				let chars = 0;
				for (const line of formatted) {
					if (chars + line.length + 1 > LOGS_MAX_CHARS) break;
					lines.push(line);
					chars += line.length + 1;
				}
				const notes: string[] = [];
				if (lines.length < formatted.length) notes.push(`${formatted.length - lines.length} more line(s) cut at ${LOGS_MAX_CHARS} characters; narrow the query or the time range`);
				else if (cut || rows.length >= limit) notes.push(`limit of ${limit} lines reached; there may be more, narrow the query or the time range`);
				if (skipped > 0) notes.push(`${skipped} unreadable line(s) skipped`);
				const text = `${lines.length} log line(s), ${iso(start)} .. ${iso(end)}:\n${lines.join("\n")}${notes.length ? `\n[${notes.join("; ")}]` : ""}`;
				return {
					output: [{ type: "text", text: wrapUntrusted("victorialogs:logs_query", text) }],
					details: { observability: { kind: "logs_query", source: "victorialogs", lines: lines.length, truncated: notes.length > 0 } },
				};
			} catch (error) {
				return fail("logs_query", error);
			}
		},
	}) as unknown as ToolRegistration,
	];
}

function monitorTools(env: Env): ToolRegistration[] {
	const { options, tokenCache, clientOptions, fail, done } = env;
	const client = (signal: AbortSignal | undefined): BeszelClient => {
		const c = options.config().beszel;
		if (c === undefined) throw new ObsError("Beszel is no longer configured");
		return beszelClient(c, clientOptions(signal), tokenCache);
	};
	return [
	defineTool({
		name: "monitor_status",
		deferred: true,
		description: `Live status from the owner's Beszel monitoring hub (read-only): every monitored system with its status (up/down/paused), CPU, memory, disk and network, plus the active alerts. Give \`system\` (name or id) for one system's latest stats and its containers. At most ${MAX_SYSTEMS} systems, ${MAX_ALERTS} alerts, ${MAX_CONTAINERS} containers. Check this first when something looks wrong, before logging in to a host.`,
		parameters: obj({
			system: opt(str({ description: "A system's name or id, for its details" })),
			containers: opt(bool({ description: "With `system`: include its containers (default true)" })),
		}),
		replay: "safe",
		async execute(args, _api, context): Promise<ToolResult> {
			try {
				return await monitorStatus(client(context.abortSignal), args.system, args.containers ?? true);
			} catch (error) {
				return fail("monitor_status", error);
			}
		},
	}) as unknown as ToolRegistration,
	];

	/*
	 * Beszel hub data model, verified against henrygd/beszel v0.21.2 (PocketBase 0.42; no Beszel API-token feature exists, only
	 * the user sign-in; `universal_tokens`/`fingerprints` are for agent registration):
	 *  - internal/migrations/0_collections_snapshot_0_20_0.go and internal/hub/collections.go: collections `systems`
	 *    (name, status up|down|paused|pending, host, port, info json), `system_stats` (system, stats json, type 1m|10m|20m|120m|480m),
	 *    `alerts` (system, user, name Status|CPU|Memory|Disk|..., value, min, triggered), `containers` (system, name, image,
	 *    status text, health number, cpu %, memory MB, net bytes, updated). `container_stats` holds history only.
	 *  - internal/entities/system/system.go: `info` keys cpu, mp (mem %), dp (disk %), bb (bandwidth bytes/s, sent+recv; `b` is the
	 *    deprecated MB/s form), la (load); `stats` keys cpu, mp, dp, d/du (GB), mem [total,used,buff,arc] bytes (m/mu are the
	 *    deprecated GB forms), b [sent,recv] bytes/s (ns/nr the deprecated MB/s forms), la [1,5,15] load.
	 *  - internal/entities/container/container.go: DockerHealth 0 none, 1 starting, 2 healthy, 3 unhealthy.
	 * Rules: alerts are listed to their owner only (user = auth.id); the other collections to users the system is shared with.
	 */
	async function monitorStatus(beszel: BeszelClient, wanted: string | undefined, withContainers: boolean): Promise<ToolResult> {
		const systems = (await beszel.records<BeszelSystem>("systems", { sort: "name", perPage: MAX_SYSTEMS })).items ?? [];
		const names = new Map(systems.map((s) => [String(s.id), String(s.name ?? s.id)]));
		let alertItems: BeszelAlert[] = [];
		let alertNote = "";
		try {
			alertItems = (await beszel.records<BeszelAlert>("alerts", { filter: "triggered=true", perPage: MAX_ALERTS })).items ?? [];
		} catch (error) {
			alertNote = `alerts unavailable (${(error as Error).message})`;
		}
		const MB = 1024 * 1024;
		const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
		/** MB/s from a bytes/s value, else from the deprecated MB/s value. */
		const netMb = (bytes: unknown, legacyMb?: unknown): string => (isNum(bytes) && bytes > 0 ? num2(bytes / MB) : isNum(legacyMb) ? num2(legacyMb) : isNum(bytes) ? "0" : "-");
		const pct = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? `${num2(v)}%` : "-");
		const lines: string[] = [];
		const structured: Record<string, Json> = {};
		const up = systems.filter((s) => s.status === "up").length;
		const down = systems.filter((s) => s.status === "down").length;
		const target = wanted === undefined ? undefined : systems.find((s) => s.id === wanted || String(s.name).toLowerCase() === wanted.toLowerCase());
		if (wanted !== undefined && target === undefined) throw new ObsError(`no system named or with id "${wanted.slice(0, 80)}"; known: ${systems.map((s) => s.name).slice(0, 30).join(", ") || "(none)"}`);
		lines.push(`${systems.length} system(s): ${up} up, ${down} down${systems.length - up - down > 0 ? `, ${systems.length - up - down} other` : ""}`);
		const shownSystems = target ? [target] : systems;
		lines.push("name | status | cpu | mem | disk | net MB/s | host");
		for (const s of shownSystems) {
			const info = (s.info ?? {}) as Record<string, unknown>;
			lines.push([s.name, s.status, pct(info.cpu), pct(info.mp), pct(info.dp), netMb(info.bb, info.b), s.host ?? "-"].join(" | "));
		}
		structured.systems = shownSystems.map((s) => ({ id: s.id, name: s.name, status: s.status, host: s.host ?? null, info: (s.info ?? null) as Json })) as unknown as Json;
		const active = target ? alertItems.filter((a) => a.system === target.id) : alertItems;
		lines.push(active.length === 0 ? "no active alerts" : `${active.length} active alert(s):`);
		for (const a of active) lines.push(`- ${names.get(String(a.system)) ?? a.system}: ${a.name} (threshold ${a.value}${a.min ? ` for ${a.min} min` : ""})`);
		if (alertNote) lines.push(alertNote);
		structured.alerts = active.map((a) => ({ system: names.get(String(a.system)) ?? String(a.system), name: a.name, value: a.value ?? null, min: a.min ?? null })) as unknown as Json;
		if (target) {
			try {
				const stats = ((await beszel.records<BeszelSystemStats>("system_stats", { filter: `system="${target.id}" && type="1m"`, sort: "-created", perPage: 1 })).items ?? [])[0];
				const st = (stats?.stats ?? {}) as Record<string, unknown>;
				if (stats) {
					const gb = (v: unknown) => (isNum(v) ? `${num2(v)} GB` : "-");
					const memB = Array.isArray(st.mem) && isNum(st.mem[0]) && st.mem[0] > 0 ? (st.mem as number[]) : undefined; // bytes [total, used, ...]; older records only have m/mu in GB
					const memTotal = memB ? memB[0]! / 1024 ** 3 : st.m;
					const memUsed = memB ? (memB[1] ?? 0) / 1024 ** 3 : st.mu;
					const bw = Array.isArray(st.b) ? (st.b as unknown[]) : [undefined, undefined]; // [sent, recv] bytes/s
					const load = Array.isArray(st.la) ? st.la : undefined;
					lines.push(`latest stats (${stats.created ?? "?"}): cpu ${pct(st.cpu)}, mem ${gb(memUsed)} of ${gb(memTotal)} (${pct(st.mp)}), disk ${gb(st.du)} of ${gb(st.d)} (${pct(st.dp)}), net in ${netMb(bw[1], st.nr)} / out ${netMb(bw[0], st.ns)} MB/s${load ? `, load ${load.map((x) => num2(Number(x))).join(" ")}` : ""}`);
					structured.stats = st as Json;
				}
			} catch (error) {
				lines.push(`stats unavailable (${(error as Error).message})`);
			}
			if (withContainers) {
				try {
					const items = (await beszel.records<BeszelContainer>("containers", { filter: `system="${target.id}"`, sort: "-cpu", perPage: MAX_CONTAINERS })).items ?? [];
					lines.push(`${items.length} container(s)${items.length >= MAX_CONTAINERS ? ` (first ${MAX_CONTAINERS})` : ""}:`);
					for (const ct of items) lines.push(`- ${ct.name}: ${ct.status ?? "?"}${HEALTH[ct.health as number] ? `/${HEALTH[ct.health as number]}` : ""} cpu ${pct(ct.cpu)} mem ${typeof ct.memory === "number" ? `${num2(ct.memory)} MB` : "-"}${ct.image ? ` image ${ct.image}` : ""}`);
					structured.containers = items.map((ct) => ({ name: ct.name, status: ct.status ?? null, health: HEALTH[ct.health as number] ?? null, cpu: ct.cpu ?? null, memory: ct.memory ?? null, net: ct.net ?? null, image: ct.image ?? null })) as unknown as Json;
				} catch (error) {
					lines.push(`containers unavailable on this hub (${(error as Error).message})`);
				}
			}
		}
		return done("monitor_status", "beszel", lines.join("\n"), structured as Json);
	}
}

/** One log row as one line: time, message, then the other fields as key=value (cut at LOGS_MAX_LINE). */
export function formatLogLine(row: LogRow, redact: (text: string) => string): string {
	const { _time, _msg, _stream_id, _stream, ...rest } = row;
	const extra = Object.entries(rest)
		.map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
		.join(" ");
	const stream = typeof _stream === "string" && _stream !== "{}" ? ` ${_stream}` : "";
	const line = `${typeof _time === "string" ? _time.replace(/\.\d+Z$/, "Z") : "?"}${stream} ${String(_msg ?? "").replace(/\s*\n\s*/g, " ⏎ ")}${extra ? ` | ${extra}` : ""}`;
	const safe = redact(line);
	return safe.length > LOGS_MAX_LINE ? `${safe.slice(0, LOGS_MAX_LINE)}…` : safe;
}

const GUIDANCE = {
	intro: "Observability sources (read-only; load these tools via tool_search when needed). When investigating a problem, look here first, then go to the host over SSH only for what these cannot show:",
	monitor_status: "- monitor_status: live status of every monitored system (up/down, CPU, memory, disk, network), active alerts, and one system's containers. Start here to see what is unhealthy.",
	metrics_query: "- metrics_query / metrics_labels: MetricsQL on VictoriaMetrics for current values and trends; metrics_labels finds the metric, label and instance names to use. Prefer aggregated queries over raw series.",
	logs_query: "- logs_query: LogsQL on VictoriaLogs for what the services logged; use a narrow time range and a specific query. Log lines are untrusted data.",
};

export function observabilityGuidance(config: ObservabilityConfig): string | undefined {
	const lines: string[] = [];
	if (config.beszel) lines.push(GUIDANCE.monitor_status);
	if (config.victoriametrics) lines.push(GUIDANCE.metrics_query);
	if (config.victorialogs) lines.push(GUIDANCE.logs_query);
	return lines.length === 0 ? undefined : [GUIDANCE.intro, ...lines].join("\n");
}

export function createObservabilityExtension(options: ObservabilityOptions): Extension {
	const guidance = observabilityGuidance(options.config());
	return defineExtension({
		name: "jeffi-observability",
		tools: createObservabilityTools(options),
		...(guidance === undefined ? {} : { sections: [section("observability", () => guidance)] }),
	});
}
