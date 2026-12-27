/**
 * Applets: the one owner of drafting, approving, versions, starting and stopping, running, what a viewer is shown and
 * what a run leaves behind. A run starts when `trigger` or `testRun` is called, and after `listen` also by itself. That
 * the admin's calls come from an admin is the caller's to check; what a member reads or saves takes the viewer.
 */
import type { AppletDetail, AppletRunPage, AppletRunView, AppletSecretView, AppletSummary, AppletVersion, MemberApplet, ModelPick, RemovedApplet, ThinkingLevelName } from "@jeffi/shared/protocol";
import { arr, compile, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { holdsKey, redactJson } from "../guard/redact.ts";
import { agentModel, pickOwnModel } from "../models/chat-model.ts";
import type { SettingsStore } from "../store/settings.ts";
import { SecretMask } from "../vault/mask.ts";
import type { AppletModels } from "./ai.ts";
import type { AppletHa } from "./calls.ts";
import type { Timer } from "./clock.ts";
import { acceptsInput, type AppletContent, type AppletSettings, dayIn, hashOf, inputValues, parseContent, slugOf, WEEKDAYS } from "./model.ts";
import { bringBack, purgeExpired, removedApplets, removedOne } from "./removed.ts";
import type { AppletExecution, AppletResult, AppletState, RunnerDeps } from "./runner.ts";
import { AppletQueue, type BegunRun, executeRun, type PartResult, type Requested, type RunRequest } from "./runs.ts";
import { type HaApplet, haApplets } from "./ha-entities.ts";
import { AppletSecrets } from "./secrets.ts";
import { entityClash, freeSlug } from "./slugs.ts";
import { AppletStateStore, type OrdinaryRun, type RunOutcome } from "./state-store.ts";
import { appletState } from "./state.ts";
import { type Applet, AppletStore } from "./store.ts";
import { AppletTriggers } from "./triggers.ts";
import { currentVersion, detailOf, memberViewOf, runViewOf, summaryOf, type ViewDeps, type Viewer } from "./views.ts";

const VERSIONS_KEPT = 3;
const INTERRUPTED = "Interrupted by a restart";
/** Also the answer about an applet the viewer may not see. */
export const NO_APPLET = "there is no such applet";
const PAGE = 30;
const PERSONAL_TEXT_MAX = 10_000;

/** An ordinary run that ended, as its listeners are told of it. */
export type FinishedRun = Omit<OrdinaryRun, "appletId"> & { applet: string };

/** An applet reached its daily AI limit. `stopped`: it was on, and is off now. */
export interface DailyLimit {
	id: number;
	name: string;
	stopped: boolean;
}

export class DraftChanged extends Error {
	override name = "DraftChanged";
	constructor() {
		super("The agent changed this draft while you were reading it. Read the new one.");
	}
}

export interface AppletServiceOptions {
	settings: SettingsStore;
	/** The daemon's redaction (`Guard.redact`). */
	redact: (text: string) => string;
	ha: AppletHa;
	models: AppletModels;
	/** Every active account: who `forPerson` runs for. */
	people: () => { userId: number; name: string }[];
	now?: () => number;
	timer?: Timer;
	fetch?: typeof fetch;
}

export class AppletService {
	readonly secrets: AppletSecrets;
	readonly #settings: SettingsStore;
	readonly #applets: AppletStore;
	readonly #kept: AppletStateStore;
	readonly #redact: (text: string) => string;
	readonly #now: () => number;
	readonly #runner: RunnerDeps;
	readonly #queue: AppletQueue;
	readonly #triggers: AppletTriggers;
	readonly #people: AppletServiceOptions["people"];
	readonly #limitListeners = new Set<(limit: DailyLimit) => void>();
	readonly #changeListeners = new Set<() => void>();
	readonly #runListeners = new Set<(run: FinishedRun) => void>();
	#closed = false;

	/** Created once at boot: a run still unfinished was cut off. */
	constructor(options: AppletServiceOptions) {
		this.#settings = options.settings;
		this.#redact = options.redact;
		this.#now = options.now ?? Date.now;
		const changed = () => this.#changed();
		this.secrets = new AppletSecrets(options.settings.secrets, changed);
		this.#applets = new AppletStore(options.settings.db);
		this.#kept = new AppletStateStore(options.settings.db, this.#now);
		this.#kept.failUnfinished(INTERRUPTED);
		purgeExpired(this.#applets, this.#now());
		const { ha, models, redact, fetch } = options;
		this.#runner = { ha, models, redact, now: this.#now, ...(fetch === undefined ? {} : { fetch }) };
		this.#queue = new AppletQueue(async (request, began) => {
			let run: BegunRun | undefined;
			try {
				run = this.#begin(request);
			} catch (error) {
				const { appletId, followUp, testVersion } = request;
				request.began?.();
				if (followUp !== undefined) this.#triggers.retryLater(appletId, { ...followUp, ...(testVersion === undefined ? {} : { testVersion }) });
				throw error;
			}
			if (run === undefined) return;
			began(run.version);
			await executeRun(this.#runner, run);
		}, redact, changed);
		const { timer } = options;
		this.#triggers = new AppletTriggers({ ha, applets: this.#applets, kept: this.#kept, queue: this.#queue, now: this.#now, changed, ...(timer === undefined ? {} : { timer }) });
		this.#people = options.people;
	}

	/** Start the triggers: schedules, state and event triggers and follow-ups start runs from now on. */
	listen(): void {
		this.#triggers.listen();
	}

	/**
	 * Shut down, without waiting for a run: nothing starts any more, what waits is forgotten, and a run that ends from
	 * now on is not recorded (the next start says it was interrupted). Call it while the database is open.
	 */
	close(): void {
		this.#closed = true;
		this.#triggers.close();
		this.#queue.close();
		this.#changeListeners.clear();
		this.#limitListeners.clear();
		this.#runListeners.clear();
	}

	/** Called, often several times in a row, when something a view shows changed. The answer stops it. */
	onChange(listener: () => void): () => void {
		this.#changeListeners.add(listener);
		return () => this.#changeListeners.delete(listener);
	}

	onDailyLimit(listener: (limit: DailyLimit) => void): () => void {
		this.#limitListeners.add(listener);
		return () => this.#limitListeners.delete(listener);
	}

	/** Called for every run that ends, but for test runs and people's follow-ups. */
	onRunFinished(listener: (run: FinishedRun) => void): () => void {
		this.#runListeners.add(listener);
		return () => this.#runListeners.delete(listener);
	}

	// ---- versions ----

	/** A new applet, or the draft of an existing one (replacing the draft it has). */
	draft(input: unknown, id?: number): { id: number; version: number; revision: number; hash: string } {
		const content = parseContent(input);
		this.#refuseKeys(content);
		const drafted = this.#settings.transaction(() => {
			const applet = id === undefined ? this.#create(content.settings.name) : this.#applet(id);
			this.#refuseTakenEntities(applet, content.settings);
			const current = this.#applets.versions(applet.id).find((v) => v.approvedAt === undefined);
			const numbers = { version: current?.version ?? applet.lastVersion + 1, revision: applet.lastRevision + 1, hash: hashOf(content) };
			this.#applets.putDraft(applet.id, { ...content, ...numbers });
			return { id: applet.id, ...numbers };
		});
		this.#changed();
		return drafted;
	}

	/** Approve the draft as it was read. It changes neither what is active nor whether the applet is on. */
	approve(id: number, read: { revision: number; hash: string }): number {
		const version = this.#settings.transaction(() => {
			this.#applet(id);
			const draft = this.#applets.versions(id).find((v) => v.approvedAt === undefined);
			if (draft === undefined) throw new Error("there is no draft to approve");
			if (draft.revision !== read.revision || draft.hash !== read.hash) throw new DraftChanged();
			this.#applets.approve(id, draft.version, this.#now());
			this.#prune(id);
			return draft.version;
		});
		this.#changed();
		return version;
	}

	/** Discard the draft. An applet that never had an approved version is removed instead, and keeps it. */
	reject(id: number, by: string): number {
		let removed = false;
		const version = this.#settings.transaction(() => {
			this.#applet(id);
			const versions = this.#applets.versions(id);
			const draft = versions.find((v) => v.approvedAt === undefined);
			if (draft === undefined) throw new Error("there is no draft to reject");
			removed = versions.length === 1;
			if (removed) this.#remove(id, by, "rejected");
			else {
				this.#applets.removeVersion(id, draft.version);
				this.#applets.draftRejected(id, this.#now());
			}
			return draft.version;
		});
		if (removed) this.#forget(id);
		this.#changed();
		return version;
	}

	pin(id: number, version: number, pinned: boolean): void {
		this.#settings.transaction(() => {
			this.#approved(id, version);
			this.#applets.pin(id, version, pinned);
			this.#prune(id);
		});
		this.#changed();
	}

	/** An old version as a new draft, which needs approval like any other. */
	restore(id: number, version: number) {
		const { settings, run, forPerson } = this.#approved(id, version);
		return this.draft({ settings: { ...settings, change: `Restored from v${version}` }, run, forPerson }, id);
	}

	/** Make `version` the active one and turn the applet on, in one transaction. Refused while a run goes or waits. */
	start(id: number, version: number): void {
		this.#settings.transaction(() => {
			const { settings, forPerson } = this.#startable(id, version);
			this.#refuseBusy(id, version);
			this.#applets.setActive(id, version);
			this.#applets.setOn(id, true);
			this.#kept.keepFollowUps(id, settings.followUps.map((f) => f.key), forPerson !== undefined);
			this.#prune(id);
		});
		this.#triggers.sync(id);
		this.#changed();
	}

	/**
	 * Drop what waits, let the run that goes finish, then start `version`. The applet stays on meanwhile, but new runs are
	 * refused. Stop and the daily limit cancel the switch, and a restart forgets it: the old version stays active.
	 * Throws what is known at once; returns the switch if it has to wait, which rejects as soon as it is cancelled or if
	 * the start fails, and never settles once the service is closed.
	 */
	stopThenStart(id: number, version: number): Promise<void> | undefined {
		this.#startable(id, version);
		this.#refuseSwitching(id);
		this.#queue.clear(id);
		if (this.#queue.runningVersion(id) === undefined) {
			this.start(id, version);
			return undefined;
		}
		return new Promise((resolve, reject) => {
			const mine = { version, cancel: () => reject(new Error(`v${version} was not started: the applet was stopped.`)) };
			this.#queue.switching.set(id, mine);
			this.#changed();
			void this.#queue
				.whenIdle(id)
				.then(() => {
					if (this.#queue.switching.get(id) !== mine) return;
					this.#queue.switching.delete(id);
					this.#changed();
					this.start(id, version);
					resolve();
				})
				.catch(reject);
		});
	}

	/** Turn the applet off: no follow-ups, nothing waiting, no waiting switch. A run that goes finishes. */
	stop(id: number): void {
		this.#settings.transaction(() => {
			this.#applet(id);
			this.#applets.setOn(id, false);
			this.#kept.cancelFollowUps(id);
		});
		this.#queue.clear(id);
		this.#triggers.sync(id);
		this.#changed();
	}

	/** Remove the applet: it stays for a while (removed.ts), and until then only the three calls below reach it. */
	delete(id: number, by: string): void {
		this.#applet(id);
		if (this.#queue.runningVersion(id) !== undefined) throw new Error("the applet is running: wait for the run to finish, then delete it");
		this.#settings.transaction(() => this.#remove(id, by, "deleted"));
		this.#forget(id);
		this.#changed();
	}

	removed(): RemovedApplet[] {
		return removedApplets(this.#applets, this.#now());
	}

	/** A removed applet is there again, off; see `bringBack`. */
	undelete(id: number): { name: string; slug?: string } {
		const back = this.#settings.transaction(() => ({ name: removedOne(this.#applets, id).name, ...bringBack(this.#applets, id) }));
		this.#changed();
		return back;
	}

	/** Delete a removed applet and everything under it, now. */
	purge(id: number): string {
		const { name } = removedOne(this.#applets, id);
		this.#applets.purge(id);
		this.#changed();
		return name;
	}

	// ---- runs ----

	/**
	 * Something happened that the applet reacts to. `dropped`: too much waits already. Follow-ups are not taken here: they
	 * come from their table. Refused while the applet is off or a version switch waits.
	 */
	trigger(id: number, kind: Exclude<AppletExecution["trigger"]["kind"], "manual" | "follow_up">, data?: unknown, watch: Pick<RunRequest, "began" | "lost"> = {}): Requested {
		this.requireReady(id);
		// A press keeps the form as it is now: it may be filled in again before this run begins.
		const form = kind === "button" || kind === "input" ? { inputs: this.#kept.inputs(id) } : {};
		return this.#queue.add({ appletId: id, trigger: { kind, data }, ...form, ...watch });
	}

	/** Throws while nothing can start a run: the applet is off, or a version switch waits. */
	requireReady(id: number): void {
		if (!this.#applet(id).on) throw new Error("the applet is stopped");
		this.#refuseSwitching(id);
	}

	/** "Run now": any approved version, on or off. */
	testRun(id: number, version: number): Requested {
		this.#approved(id, version);
		this.#refuseSwitching(id);
		return this.#queue.add({ appletId: id, trigger: { kind: "manual" }, testVersion: version });
	}

	// ---- settings of the applet, not of a version: they count from the next run ----

	/** The applet's own model and effort, by the rules of a chat's (null: back to Default). Throws ModelError. */
	async setModel(id: number, pick: { model?: ModelPick | null; thinking?: ThinkingLevelName | null }): Promise<void> {
		this.#applets.setModel(id, await pickOwnModel(this.#runner.models, this.#applet(id), pick));
		this.#changed();
	}

	setDailyAiTokens(id: number, limit: number): void {
		if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("the daily limit is a whole number of tokens, at least 1");
		this.#counting(id, () => this.#applets.setDailyAiTokens(id, limit));
	}

	/** Delete everything `run` stored. Refused while a run goes: it could write old values back. */
	clearStore(id: number): void {
		this.#applet(id);
		if (this.#queue.runningVersion(id) !== undefined) throw new Error("the applet is running: wait for the run to finish, then clear what it stored");
		this.#kept.clearValues(id);
		this.#changed();
	}

	// ---- what people type in ----

	setInput(id: number, key: string, value: unknown): void {
		const input = this.#active(id).settings.inputs.find((i) => i.key === key);
		if (input === undefined) throw new Error(`there is no input "${key}"`);
		if (!acceptsInput(input, value)) throw new Error(`"${input.name}" does not take this value`);
		this.#kept.setInput(id, key, value);
		this.#changed();
	}

	/** The viewer's own fields; they count from the next run. */
	savePersonal(id: number, viewer: Viewer, fields: Record<string, unknown>): void {
		if (!viewer.admin && this.read(id, viewer) === undefined) throw new Error(NO_APPLET);
		const { forPerson, settings } = this.#active(id);
		if (forPerson === undefined) throw new Error("the applet has no personal part");
		const declared = settings.personalFields;
		const schema = obj(Object.fromEntries(declared.map((f) => [f.key, opt(f.type === "text" ? str({ maxLength: PERSONAL_TEXT_MAX }) : arr(oneOf(WEEKDAYS), { maxItems: WEEKDAYS.length }))])));
		if (!compile(schema).check(fields)) throw new Error("these are not the applet's personal fields");
		this.#kept.setFields(id, viewer.userId, fields);
		this.#changed();
	}

	// ---- what a run uses and leaves ----

	/** `store`, `later`, `expose` and `secrets` of one execution of `version`; with `userId`, of that person's part. */
	state(id: number, version: number, run: { test: boolean; kind: string; userId?: number } = { test: false, kind: "manual" }): AppletState {
		const { settings } = this.#approved(id, version);
		const deps = { applets: this.#applets, kept: this.#kept, secrets: this.secrets, now: this.#now, followUpScheduled: () => this.#triggers.followUpsChanged(), changed: () => this.#changed() };
		return appletState(deps, id, settings, { version, ...run });
	}

	/** Record that a run began; `finishRun` ends it. */
	beginRun(run: { appletId: number; version: number; trigger: { kind: string; data?: unknown }; test: boolean }): number {
		const mask = new SecretMask();
		mask.add(this.state(run.appletId, run.version).secrets.values());
		const data = redactJson(mask.applyDeep(run.trigger.data ?? null), this.#redact);
		return this.#kept.startRun({ ...run, trigger: { kind: run.trigger.kind, data } });
	}

	/** `parts` are the `forPerson` results. Only what the runner redacted is stored. */
	finishRun(runId: number, result: AppletResult, parts: readonly PartResult[] = []): void {
		const outcome = ({ ok, steps, calls, callsLeftOut, log, aiCalls, aiTokens, ...rest }: AppletResult): RunOutcome => ({
			ok,
			steps,
			calls,
			callsLeftOut,
			log,
			aiCalls,
			aiTokens,
			value: "value" in rest ? rest.value : null,
			...("error" in rest ? { error: rest.error } : {}),
		});
		const appletId = this.#closed ? undefined : this.#kept.run(runId)?.appletId;
		if (appletId === undefined) return;
		this.#counting(appletId, () => {
			this.#kept.finishRun(runId, outcome(result), parts.map((p) => ({ userId: p.userId, ms: p.ms, ...outcome(p.result) })));
			this.#applets.addAiTokens(appletId, this.#today(), parts.reduce((total, p) => total + p.result.aiTokens, result.aiTokens));
		});
		const ended = this.#finishedRun(runId);
		if (ended === undefined) return;
		this.#triggers.finished(ended);
		for (const listener of this.#runListeners) listener(ended);
	}

	// ---- views ----

	list(viewer: Viewer): AppletSummary[] | MemberApplet[] {
		const applets = this.#applets.list();
		if (viewer.admin) return applets.map((applet) => summaryOf(this.#views(), applet));
		return applets.flatMap((applet) => memberViewOf(this.#views(), applet, viewer) ?? []);
	}

	/** Every applet with an active version, as Home Assistant has it: nothing of any person. */
	haApplets(): HaApplet[] {
		return haApplets(this.#views());
	}

	read(id: number, viewer: Viewer): AppletDetail | MemberApplet | undefined {
		const applet = this.#applets.get(id);
		if (applet === undefined) return undefined;
		return viewer.admin ? detailOf(this.#views(), applet, viewer.userId) : memberViewOf(this.#views(), applet, viewer);
	}

	/** What the applet is called. */
	name(id: number): string {
		return currentVersion(this.#applet(id), this.#applets.versions(id)).settings.name;
	}

	/** A page of runs, the newest first, older than the run `before`. Runs and their logs are for admins. */
	runs(id: number, viewer: Viewer, { before, limit = PAGE }: { before?: number; limit?: number } = {}): AppletRunPage {
		const found = viewer.admin && this.#applets.get(id) !== undefined ? this.#kept.runSummaries(id, before, limit + 1) : [];
		return { runs: found.slice(0, limit), more: found.length > limit };
	}

	readRun(runId: number, viewer: Viewer): AppletRunView | undefined {
		const run = viewer.admin ? this.#kept.run(runId) : undefined;
		return run === undefined || this.#applets.get(run.appletId) === undefined ? undefined : runViewOf(this.#views(), run, viewer.userId);
	}

	/** Every secret name that is set or that an applet declares, for Settings → Applet secrets. Never a value. */
	secretList(): AppletSecretView[] {
		// Of each applet the version in use and the newer ones: a secret is filled in before its version is started.
		const using = this.#applets.list().map((applet) => {
			const versions = this.#applets.versions(applet.id);
			const { version } = currentVersion(applet, versions);
			return { applet, versions: versions.filter((v) => v.version >= version).reverse() };
		});
		const names = new Set([...this.secrets.names(), ...using.flatMap((u) => u.versions.flatMap((v) => v.settings.secrets))]);
		return [...names].sort().map((name) => ({
			name,
			set: this.secrets.isSet(name),
			usedBy: using.flatMap(({ applet, versions }) => {
				const first = versions.find((v) => v.settings.secrets.includes(name));
				return first === undefined ? [] : [{ id: applet.id, name: first.settings.name, version: first.version, active: first.version === applet.activeVersion }];
			}),
		}));
	}

	// ---- inside ----

	/** The result of a run that ended; undefined for a run that still goes, a test run and a person's follow-up. */
	#finishedRun(runId: number): FinishedRun | undefined {
		const run = this.#kept.ordinaryRun(runId);
		if (run === undefined) return undefined;
		const { appletId, ...rest } = run;
		return { applet: this.#applet(appletId).slug, ...rest };
	}

	#changed(): void {
		for (const listener of this.#changeListeners) listener();
	}

	#views(): ViewDeps {
		return { applets: this.#applets, kept: this.#kept, secrets: this.secrets, queue: this.#queue, triggers: this.#triggers, usedToday: (applet) => this.#usedToday(applet) };
	}

	/**
	 * Read all a run needs, then record that it began: nothing after the record can fail. A follow-up's row goes with the
	 * record; undefined if it was replaced or cancelled while it waited. A person's follow-up whose account is gone or
	 * disabled is dropped, with no run. Its data is personal, so the record names only the follow-up.
	 */
	#begin({ appletId: id, trigger, inputs, testVersion, followUp, began }: RunRequest): BegunRun | undefined {
		const applet = this.#applet(id);
		// A real run belongs to an applet that was started: one that is on, or a follow-up the daily limit kept.
		const version = testVersion ?? applet.activeVersion!;
		// Turned off by the daily limit: the follow-ups it kept still run, without AI.
		const noAi = followUp !== undefined && testVersion === undefined && !applet.on;
		const forUser = followUp?.userId;
		let people = this.#people();
		if (forUser !== undefined) {
			people = people.filter((p) => p.userId === forUser);
			if (people.length === 0) {
				this.#kept.takeFollowUp(id, { ...followUp!, testVersion });
				return undefined;
			}
		}
		const content = this.#approved(id, version);
		const { models } = this.#runner;
		const { model, thinkingLevel } = agentModel(models, applet);
		const name = applet.ownModel?.name ?? models.models.getModel(model.provider, model.modelId)?.name ?? model.modelId;
		const how = { test: testVersion !== undefined, kind: trigger.kind };
		const run = {
			version,
			content,
			trigger,
			test: how.test,
			model: { provider: model.provider, modelId: model.modelId, name, ...(thinkingLevel === undefined ? {} : { thinking: thinkingLevel }) },
			inputs: inputValues(content.settings, inputs ?? this.#kept.inputs(id)),
			state: this.state(id, version, how),
			personal: forUser !== undefined,
			tokensLeft: noAi ? 0 : Math.max(0, applet.dailyAiTokens - this.#usedToday(applet)),
			people: content.forPerson === undefined ? [] : people.map((p) => ({ ...p, fields: this.#kept.fields(id, p.userId), state: this.state(id, version, { ...how, userId: p.userId }) })),
		};
		const runId = this.#settings.transaction(() => {
			if (followUp !== undefined && !this.#kept.takeFollowUp(id, { ...followUp, testVersion })) return undefined;
			const recorded = forUser === undefined ? trigger : { kind: trigger.kind, data: { followUp: followUp!.key } };
			return this.beginRun({ appletId: id, version, trigger: recorded, test: run.test });
		});
		if (runId === undefined) return undefined;
		began?.(runId);
		return { ...run, finish: (result, parts) => this.finishRun(runId, result, parts) };
	}

	#today(): string {
		return dayIn(this.#runner.ha.homeConfig().time_zone ?? "UTC", new Date(this.#now()));
	}

	#usedToday({ aiDay, aiDayTokens }: Applet): number {
		return aiDay === this.#today() ? aiDayTokens : 0;
	}

	#atLimit(id: number): boolean {
		const applet = this.#applet(id);
		return this.#usedToday(applet) >= applet.dailyAiTokens;
	}

	/**
	 * Make a change to the tokens used or to the limit; if it brings the applet to its limit, turn it off and say so once.
	 * Unlike `stop`, this keeps its follow-ups.
	 */
	#counting(id: number, change: () => void): void {
		const reached = this.#settings.transaction(() => {
			const before = this.#atLimit(id);
			change();
			if (before || !this.#atLimit(id)) return undefined;
			const stopped = this.#applet(id).on;
			this.#applets.setOn(id, false);
			return { stopped };
		});
		if (reached !== undefined) {
			this.#queue.clear(id);
			this.#triggers.sync(id);
			const limit = { id, name: this.name(id), stopped: reached.stopped };
			for (const listener of this.#limitListeners) listener(limit);
		}
		this.#changed();
	}

	/** The approved version, if the daily limit lets the applet be started. */
	#startable(id: number, version: number): AppletVersion {
		const found = this.#approved(id, version);
		if (this.#atLimit(id)) throw new Error("The applet reached its daily AI limit. Raise the limit, or start it tomorrow.");
		return found;
	}

	#refuseSwitching(id: number): void {
		const next = this.#queue.switching.get(id);
		if (next !== undefined) throw new Error(`v${next.version} starts when the current run ends.`);
	}

	#refuseBusy(id: number, version: number): void {
		this.#refuseSwitching(id);
		const running = this.#queue.runningVersion(id);
		if (running !== undefined) throw new Error(`v${running} is running now. Wait for it to finish, then start v${version}.`);
		const waiting = this.#queue.waiting(id);
		if (waiting > 0) throw new Error(`${waiting === 1 ? "1 run is waiting. Wait for it" : `${waiting} runs are waiting. Wait for them`} to finish, then start v${version}.`);
	}

	#applet(id: number): Applet {
		const applet = this.#applets.get(id);
		if (applet === undefined) throw new Error(NO_APPLET);
		return applet;
	}

	#approved(id: number, version: number): AppletVersion {
		this.#applet(id);
		const found = this.#applets.version(id, version);
		if (found?.approvedAt === undefined) throw new Error(`v${version} is not an approved version`);
		return found;
	}

	#active(id: number): AppletVersion {
		const { activeVersion } = this.#applet(id);
		if (activeVersion === undefined) throw new Error("the applet was never started");
		return this.#approved(id, activeVersion);
	}

	#create(name: string): Applet {
		return this.#applet(this.#applets.create(freeSlug(this.#applets, slugOf(name))));
	}

	#remove(id: number, by: string, how: RemovedApplet["how"]): void {
		this.#applets.remove(id, { at: this.#now(), by, how });
		this.#kept.cancelFollowUps(id);
		purgeExpired(this.#applets, this.#now());
	}

	/** Drop what is in memory of an applet that was removed: what waits and what it listens to. */
	#forget(id: number): void {
		this.#queue.clear(id);
		this.#triggers.sync(id);
	}

	#refuseTakenEntities(applet: Applet, settings: AppletSettings): void {
		const clash = entityClash(this.#applets, applet.id, applet.slug, settings);
		if (clash !== undefined) throw new Error(clash);
	}

	#refuseKeys({ settings, run, forPerson }: AppletContent): void {
		const mask = new SecretMask();
		// Short values are left out: a PIN such as 1000 is in every draft.
		mask.setKnown(this.secrets.values());
		if ([JSON.stringify(settings), run, forPerson ?? ""].some((text) => holdsKey(text) || mask.apply(text) !== text)) {
			throw new Error("The draft holds what looks like a key or password. Declare a secret in the settings, ask the admin to fill it in under Settings, and read it with secrets.get.");
		}
	}

	/** Keep the last 3 approved versions, the active one and the pinned ones. The draft is apart. */
	#prune(id: number): void {
		const { activeVersion } = this.#applet(id);
		const approved = this.#applets.versions(id).filter((v) => v.approvedAt !== undefined);
		for (const old of approved.slice(VERSIONS_KEPT)) {
			const tested = this.#kept.followUps(id).some((f) => f.testVersion === old.version);
			const wanted = old.pinned || old.version === activeVersion || tested || this.#queue.needs(id, old.version);
			if (!wanted) this.#applets.removeVersion(id, old.version);
		}
	}
}
