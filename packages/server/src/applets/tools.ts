/**
 * The agent's chat tools for applets: it writes drafts, tries them with made-up surroundings (trial-thread.ts) and reads how
 * applets do. It never approves, starts, stops, runs for real or deletes. Who has them is decided by the actor sandbox and the member tool lists, like any admin tool. Main is
 * shared by all admins, so they never read as a person: of people's parts they show counts only. What an applet or Home
 * Assistant produced is fenced as untrusted data.
 */
import type { AppletTrigger, AppletDetail, AppletVersion, ToolInfo } from "@jeffi/shared/protocol";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineExtension, defineTool, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { arr, int, map, obj, oneOf, opt, str, unknown } from "@earendil-works/pi-schema";
import { codeText } from "../guard/redact.ts";
import { wrapUntrusted } from "../guard/untrusted.ts";
import { capUtf8Bytes } from "../memory/memory-fields.ts";
import type { AppletHa } from "./calls.ts";
import { checkDraft } from "./draft-check.ts";
import { type AppletService, NO_APPLET } from "./service.ts";
import { tryInThread } from "./trial-thread.ts";
import type { Viewer } from "./views.ts";

/** No account has id 0, so no one's fields, parts or results are "own". */
const NOBODY: Viewer = { userId: 0, admin: true, wholeHome: true };
const FENCE_MAX_BYTES = 8 * 1024;
const RUN_PAGE = 10;
const REMOVED_SHOWN = 20;

export interface AppletToolOptions {
	applets: AppletService;
	ha: Pick<AppletHa, "subsetOf" | "notifyServices" | "homeConfig" | "snapshot" | "serviceNames">;
}

const text = (t: string) => [{ type: "text" as const, text: t }];
const info = (value: ToolInfo) => ({ info: value as unknown as JsonValue });
const fenced = (source: string, value: unknown) => wrapUntrusted(source, capUtf8Bytes(JSON.stringify(value), FENCE_MAX_BYTES, "… (cut)"));
const iso = (at: number | undefined) => (at === undefined ? undefined : new Date(at).toISOString());
const appletId = () => int({ minimum: 1, description: "The applet's id" });

const trialRun = obj({
	trigger: opt(
		obj({
			kind: oneOf(["manual", "schedule", "state", "event", "button", "input", "call", "follow_up"]),
			data: opt(unknown({ description: "As ctx.trigger.data; for follow_up: { followUp, person? }" })),
		}),
	),
	at: opt(str({ description: "ISO time with Z or an offset. Without it: on from the run before, else now" })),
	states: opt(map(obj({ state: str(), attributes: opt(map(unknown())) }), { description: "Made-up entity states, kept for later runs" })),
	inputs: opt(map(unknown(), { description: "Values of the applet's inputs, kept for later runs" })),
	answers: opt(
		arr(obj({ to: str({ description: '"GET https://host/path", "weather.get_forecasts" or "ai"' }), value: opt(unknown()), status: opt(int()), error: opt(str()) }), {
			description: "What calls answer, kept for later runs",
		}),
	),
});

/** A trigger as the model reads it, its key under its kind (`button`, `input`): under `key`, the redaction would take each name for a credential. */
const namedTrigger = (trigger: AppletTrigger) => {
	if (trigger.kind === "button") return { kind: trigger.kind, button: trigger.key, name: trigger.name };
	return trigger.kind === "input" ? { kind: trigger.kind, input: trigger.key } : trigger;
};

export function createAppletTools({ applets, ha }: AppletToolOptions): ToolRegistration[] {
	function detail(id: number): AppletDetail {
		const found = applets.read(id, NOBODY) as AppletDetail | undefined;
		if (found === undefined) throw new Error(NO_APPLET);
		return found;
	}

	const secretsNotSet = (version: AppletVersion) => version.settings.secrets.filter((name) => !applets.secrets.isSet(name));

	/** What the version says it reads or watches, and Home Assistant does not have. */
	function entityNote({ settings }: AppletVersion): string | undefined {
		const declared = [...new Set([...settings.reads, ...settings.triggers.flatMap((t) => (t.kind === "state" ? [t.entity] : []))])];
		if (declared.length === 0) return undefined;
		const { connected, states } = ha.subsetOf(declared);
		if (!connected) return "Home Assistant is not connected, so the declared entities were not checked.";
		const known = new Set(states.map((s) => s.entity_id));
		const missing = declared.filter((id) => !known.has(id));
		return missing.length === 0 ? undefined : `Home Assistant does not know: ${missing.join(", ")}.`;
	}

	const draft = defineTool({
		name: "applet_draft",
		deferred: true,
		description:
			"Save the draft of an applet: without id a new applet (also when one has the same name), with id it replaces that applet's draft. Load the write-applets runbook first. It only saves a draft: an admin approves and starts it in the app.",
		parameters: obj({
			id: opt(appletId()),
			settings: map(unknown(), { description: "The settings object, as the write-applets runbook describes it" }),
			run: str({ description: "The body of run: JavaScript statements, no function line, no import or export" }),
			forPerson: opt(str({ description: "The body of forPerson, only for an applet with a personal part" })),
		}),
		async execute({ id, ...content }) {
			checkDraft(content);
			const saved = applets.draft(content, id);
			const version = detail(saved.id).versions.find((v) => v.version === saved.version)!;
			const notSet = secretsNotSet(version);
			const lines = [
				`Saved the draft v${saved.version} of applet ${saved.id}, "${version.settings.name}".`,
				"Nothing of it runs yet: an admin has to approve this version in Jeffi and then start it.",
				notSet.length === 0 ? undefined : `Secrets not set yet: ${notSet.join(", ")}. Ask the admin to fill them in under Settings → Applet secrets.`,
				entityNote(version),
			];
			return { output: text(lines.filter((line) => line !== undefined).join("\n")), details: info({ applet: { id: saved.id, version: saved.version, revision: saved.revision } }) };
		},
	});

	const trying = defineTool({
		name: "applet_try",
		deferred: true,
		description:
			"Try the saved draft of an applet with made-up answers, to find mistakes. Nothing leaves Jeffi: no service call, request or AI model, and nothing it does is stored. Load the write-applets runbook first.",
		parameters: obj({
			id: appletId(),
			runs: arr(trialRun, { minItems: 1, maxItems: 10, description: "Run one after another; storage, sensors and follow-ups are kept between them" }),
			store: opt(map(unknown(), { description: "What run's store holds at the start" })),
			people: opt(arr(map(unknown()), { maxItems: 2, description: "The personal fields of made-up people, for forPerson" })),
		}),
		replay: "safe",
		async execute(args, _api, context) {
			return { output: text(await tryInThread({ applets, ha }, args, context?.abortSignal)) };
		},
	});

	/** What `tools.ha.call("notify.…")` can reach, so that the agent need not ask. */
	function notifyNote(): string {
		if (!ha.subsetOf([]).connected) return "Home Assistant is not connected, so its notify services are not listed.";
		const services = ha.notifyServices().map((name) => `notify.${name}`);
		return services.length === 0 ? "Home Assistant has no notify service." : `Home Assistant's notify services:\n${fenced("home-assistant:notify-services", services)}`;
	}

	/** What was rejected or deleted, so that the agent does not look for it or think it never was. */
	function removedNote(): string[] {
		const removed = applets.removed();
		if (removed.length === 0) return [];
		const rows = removed.slice(0, REMOVED_SHOWN).map(({ id, name, how, removedBy, removedAt, daysLeft }) => ({ id, name, how, by: removedBy, at: iso(removedAt), daysLeft }));
		const more = removed.length > rows.length ? [`and ${removed.length - rows.length} older.`] : [];
		return ["Removed applets (an admin can restore them in the app, you cannot):", JSON.stringify(rows), ...more];
	}

	const list = defineTool({
		name: "applet_list",
		deferred: true,
		description: "List the applets (whether each is on, its versions, triggers and last run), the removed ones, and Home Assistant's notify services.",
		parameters: obj({}),
		replay: "safe",
		async execute() {
			const found = applets.list(NOBODY) as AppletDetail[];
			if (found.length === 0) return { output: text(["There are no applets.", ...removedNote(), notifyNote()].join("\n")) };
			const rows = found.map(({ id, name, on, activeVersion, draftVersion, draftRejectedAt, nextVersion, personal, running, waiting, dropped, triggers, lastRun }) => ({
				id, name, on, activeVersion, draftVersion, lastDraftRejected: iso(draftRejectedAt), nextVersion, personal, running, waiting, dropped, triggers: triggers.map(namedTrigger),
				lastRun: lastRun === undefined ? undefined : { startedAt: iso(lastRun.startedAt), ok: lastRun.ok },
			}));
			const broken = found.flatMap((a) => a.notConnected.map(({ trigger, reason }) => ({ applet: a.id, trigger: namedTrigger(trigger), reason })));
			return { output: text([JSON.stringify(rows), ...(broken.length === 0 ? [] : ["Triggers that cannot fire now:", fenced("applet-triggers", broken)]), ...removedNote(), notifyNote()].join("\n")) };
		},
	});

	const read = defineTool({
		name: "applet_read",
		deferred: true,
		description: "Read one applet: its state, its versions, and the settings and bodies of the active version and the draft (or of the version you name).",
		parameters: obj({ id: appletId(), version: opt(int({ minimum: 1, description: "Show this version's settings and bodies" })) }),
		replay: "safe",
		async execute(args) {
			const found = detail(args.id);
			const { id, name, on, activeVersion, draftVersion, draftRejectedAt, nextVersion, running, waiting, dropped, ownModel, ownThinking, dailyAiTokens, aiTokensToday, filledIn, personalStore } = found;
			const wanted = args.version === undefined ? [activeVersion ?? found.versions.find((v) => v.approvedAt !== undefined)?.version, draftVersion] : [args.version];
			const shown = found.versions.filter((v) => wanted.includes(v.version));
			if (shown.length === 0) throw new Error(`there is no v${args.version}`);
			const state = {
				id, name, on, activeVersion, draftVersion, lastDraftRejected: iso(draftRejectedAt), nextVersion, running, waiting, dropped,
				model: ownModel?.name ?? "default", thinking: ownThinking ?? "default", dailyAiTokens, aiTokensToday,
				versions: found.versions.map((v) => ({ version: v.version, approved: v.approvedAt !== undefined, pinned: v.pinned, change: v.settings.change })),
				followUps: found.followUps.map(({ key, ...f }) => ({ followUp: key, ...f, dueAt: iso(f.dueAt) })),
				peopleWhoFilledIn: filledIn,
				personalStore,
			};
			const versions = shown.map((v) => {
				const notSet = secretsNotSet(v);
				const lines = [
					`## v${v.version} (${v.approvedAt === undefined ? "draft" : v.version === activeVersion ? "active" : "approved"})`,
					`settings: ${JSON.stringify(v.settings)}`,
					...(notSet.length === 0 ? [] : [`Secrets not set yet: ${notSet.join(", ")}.`]),
					`run:\n\`\`\`js\n${v.run}\n\`\`\``,
					...(v.forPerson === undefined ? [] : [`forPerson:\n\`\`\`js\n${v.forPerson}\n\`\`\``]),
				];
				return codeText(`\n\n${lines.join("\n")}`);
			});
			const produced = [
				["applet-entities", found.entities],
				["applet-inputs", found.inputs],
				["applet-store-keys", found.store.map(({ key, ...entry }) => ({ name: key, ...entry }))],
				["applet-triggers-not-connected", found.notConnected.map(({ trigger, reason }) => ({ trigger: namedTrigger(trigger), reason }))],
			] as const;
			// Only the settings and bodies are the server's code to the redaction; the rest keeps the full one.
			return { output: [...text(JSON.stringify(state)), ...versions, ...text(produced.map(([source, value]) => `\n\n${fenced(source, value)}`).join(""))] };
		},
	});

	const runs = defineTool({
		name: "applet_runs",
		deferred: true,
		description: `Read an applet's runs, the newest first (${RUN_PAGE} at a time; before pages back), or with run one run with its steps, calls and log, the newest log lines first.`,
		parameters: obj({ id: appletId(), before: opt(int({ minimum: 1, description: "Runs older than this run id" })), run: opt(int({ minimum: 1, description: "One run id" })) }),
		replay: "safe",
		async execute(args) {
			detail(args.id);
			if (args.run !== undefined) {
				const found = applets.readRun(args.run, NOBODY);
				if (found === undefined || found.appletId !== args.id) throw new Error("there is no such run");
				const { id, version, trigger, test, startedAt, finishedAt, ok, totalAiCalls, totalAiTokens, parts, steps, callsLeftOut } = found;
				// Never what a call sent or was answered: that is for the admin's page only.
				const calls = found.calls.map((c) => `${c.name}${c.step === undefined ? "" : ` [${steps[c.step]?.name}]`} at ${c.at} ms, ${c.ms} ms, ${c.ok ? "ok" : "failed"}`);
				const head = {
					run: id, version, trigger: trigger.kind, test, startedAt: iso(startedAt), finishedAt: iso(finishedAt), ok, totalAiCalls, totalAiTokens, callsLeftOut,
					personalParts: parts.map((p) => ({ ok: p.ok, ms: p.ms })),
				};
				// One fence each, so that a large one does not push out the others.
				const output = [
					JSON.stringify(head),
					fenced("applet-run-error", found.error ?? null),
					fenced("applet-run-steps", steps),
					fenced("applet-run-calls", calls),
					fenced("applet-run-log-newest-first", found.log.toReversed()),
					fenced("applet-run-data", { trigger: trigger.data, returned: found.value }),
				];
				return { output: text(output.join("\n")) };
			}
			const page = applets.runs(args.id, NOBODY, { ...(args.before === undefined ? {} : { before: args.before }), limit: RUN_PAGE });
			if (page.runs.length === 0) return { output: text("No runs.") };
			const rows = page.runs.map(({ id, version, trigger, test, startedAt, ok, stepCount, parts }) => ({ run: id, version, trigger: trigger.kind, test, startedAt: iso(startedAt), ok, steps: stepCount, personalParts: parts }));
			const produced = page.runs.map(({ id, trigger, value, error }) => ({ run: id, error, data: trigger.data, returned: value }));
			return { output: text([JSON.stringify(rows), fenced("applet-runs", produced), ...(page.more ? ["There are older runs."] : [])].join("\n")) };
		},
	});

	return [draft, trying, list, read, runs] as unknown as ToolRegistration[];
}

export function createAppletExtension(options: AppletToolOptions): Extension {
	return defineExtension({ name: "jeffi-applets", tools: createAppletTools(options) });
}
