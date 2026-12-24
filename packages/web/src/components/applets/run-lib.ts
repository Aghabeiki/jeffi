/** What one run's page says, without React: its failure, its steps with their calls, and what it wrote. */
import type { AppletCall, AppletDetail, AppletRunView, AppletSettings, AppletStep, AppletVersion, Json } from "@jeffi/shared/protocol";
import { formatTokens } from "../../lib/format.ts";
import { runTime, valueText } from "./applets-lib.ts";
import { isPersonalFollowUp } from "../../state/applets-state.ts";
import { runStatus } from "./runs-lib.ts";

export interface LogStep {
	/** Absent: a call outside a step. */
	step?: AppletStep;
	/** When it began, in ms since the run began. */
	at: number;
	calls: AppletCall[];
}

/** The steps with their calls, and the calls outside a step, in the order they began. */
export function stepLog({ steps, calls }: Pick<AppletRunView, "steps" | "calls">): LogStep[] {
	const rows: LogStep[] = steps.map((step) => ({ step, at: step.at, calls: [] }));
	for (const call of calls) {
		const row = call.step === undefined ? undefined : rows[call.step];
		if (row) row.calls.push(call);
		else rows.push({ at: call.at, calls: [call] });
	}
	return rows.sort((a, b) => a.at - b.at);
}

type Part = AppletRunView["parts"][number];
export type OwnPart = Extract<Part, { own: true }>;

export interface RunPeople {
	own?: { part: OwnPart; number: number };
	/** "person 2 of 3: ok, 1.0 s": all that is known of someone else's. */
	others: { number: number; ok: boolean; text: string }[];
	total: number;
}

export function runPeople({ parts }: Pick<AppletRunView, "parts">): RunPeople {
	const people: RunPeople = { others: [], total: parts.length };
	parts.forEach((part, i) => {
		if (part.own) people.own = { part, number: i + 1 };
		else people.others.push({ number: i + 1, ok: part.ok, text: `person ${i + 1} of ${parts.length}: ${part.ok ? "ok" : "failed"}, ${runTime(part.ms)}` });
	});
	return people;
}

/** The declared steps that did not run. Nothing where the record cannot tell. */
export function stepsNotRun(run: AppletRunView, settings: AppletSettings | undefined): string[] {
	const status = runStatus(run);
	// A restart loses the steps, and a person's follow-up never executes `run`.
	if (!settings || status === "running" || status === "interrupted" || isPersonalFollowUp(run)) return [];
	const { own, total } = runPeople(run);
	// A step of someone else's part is not in this record.
	if (run.ok && total && !own) return [];
	const ran = new Set([...run.steps, ...(own?.part.steps ?? [])].map((s) => s.name));
	return settings.steps.filter((name) => !ran.has(name));
}

/** False for a step that is not declared. A step declared twice ran, so its second place keeps this false. */
function noneRanAfter(failed: string | undefined, run: AppletRunView, settings: AppletSettings | undefined): boolean {
	const declared = settings?.steps ?? [];
	const at = declared.findIndex((name) => name === failed);
	if (at < 0) return false;
	const later = declared.slice(at + 1);
	const notRun = stepsNotRun(run, settings);
	return later.length > 0 && later.every((name) => notRun.includes(name));
}

export interface FailureBar {
	title: string;
	/** Above the title of a plain failure. */
	where?: string;
	detail?: string;
}

export function failureOf(run: AppletRunView, settings: AppletSettings | undefined): FailureBar | undefined {
	const status = runStatus(run);
	if (status === "ok" || status === "running") return undefined;
	const step = run.steps.find((s) => s.status === "failed")?.name;
	const stopped = step === undefined ? undefined : `It stopped at step "${step}".`;
	const after = noneRanAfter(step, run, settings) ? "The steps after it did not run." : undefined;
	const join = (...texts: (string | undefined)[]) => texts.filter(Boolean).join(" ") || undefined;
	switch (status) {
		case "timeout": {
			const limit = settings && `The run reached its limit of ${limitText(settings.limits.timeoutMs)}${step === undefined ? "" : ` at step "${step}"`}.`;
			return { title: run.error!, detail: join(limit, after) };
		}
		case "memory":
			return { title: `Out of memory.${settings ? ` The run needed more than ${settings.limits.memoryMb} MB.` : ""}`, detail: join(stopped, after) };
		case "interrupted":
			return { title: "Interrupted by a restart.", detail: "Jeffi restarted during this run. The run does not continue." };
		case "offline":
			return { title: "Home Assistant was not connected.", detail: join(stopped, after) };
		default:
			return { where: step === undefined ? "Failed" : `Failed at step "${step}"`, title: run.error ?? "The run failed.", detail: after };
	}
}

/** "2 calls · 3.1k tokens" ("2 AI calls · …" with `kind` "AI "), or "none". */
export function aiText(calls: number, tokens: number, kind = ""): string {
	return calls ? `${calls} ${kind}${calls === 1 ? "call" : "calls"} · ${formatTokens(tokens)} tokens` : "none";
}

/** A time limit: "10 s", not "10.0 s". */
export const limitText = (ms: number): string => (ms % 1000 === 0 && ms < 60_000 ? `${ms / 1000} s` : runTime(ms));

export interface Written {
	id: string;
	/** What was sent (a test run), or the entity's value when this run wrote it last. */
	value?: string;
}

/** The value of what was sent; the text as it is when it is not that shape, or was cut. */
function sentValue(sent: string): string {
	try {
		const parsed = JSON.parse(sent) as Json;
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && "value" in parsed ? valueText(parsed.value!) : valueText(parsed);
	} catch {
		return sent;
	}
}

/** The applet's own entities that the run's calls wrote. */
export function writtenEntities(run: AppletRunView, detail: Pick<AppletDetail, "slug" | "entities">): Written[] {
	const written = new Map<string, Written>();
	for (const call of run.calls) {
		const match = /^expose\.(sensor|binary) (.+)$/.exec(call.name);
		if (!match || !call.ok) continue;
		const id = `${match[1] === "binary" ? "binary_sensor" : "sensor"}.applet_${detail.slug}_${match[2]}`;
		const entity = detail.entities.find((e) => e.id === id);
		const during = entity?.at !== undefined && entity.value !== undefined && run.finishedAt !== undefined && entity.at >= run.startedAt && entity.at <= run.finishedAt;
		written.set(id, { id, value: (call.sent === undefined ? undefined : sentValue(call.sent)) ?? (during ? valueText(entity.value!) : undefined) });
	}
	return [...written.values()];
}

/** The settings of the version the run ran, while it is kept. */
export const settingsOf = (versions: readonly AppletVersion[], version: number): AppletSettings | undefined => versions.find((v) => v.version === version)?.settings;

/** For a new chat. It holds nothing the run produced: the agent reads that itself. */
export const fixPrompt = (applet: { id: number; name: string }, run: { id: number; version: number }): string =>
	`Fix the applet "${applet.name}" (id ${applet.id}): its run ${run.id} of v${run.version} failed. Read that run with applet_runs, then draft a new version that fixes it.`;
