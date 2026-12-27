/**
 * The mock's applets: the five of the approved frames, as an admin, a member and a restricted account get them.
 * `?applets=empty` has none, `long` gives long and odd values, `noresult` takes the results away, and see
 * `removed` has two recently removed ones, see `applets-data.ts` for the header and run states; `failLoad=applets` makes the list fail. It refuses with the server's
 * own words (`server/src/applets/service.ts`). `unset` has a value for no applet secret.
 */
import type { AppletRunSummary, AppletSecretView, AppletSummary, ClientFrame, Json, MemberApplet, RemovedApplet } from "@jeffi/shared/protocol";
import { lastRunOf } from "../state/applets-state.ts";
import { DRAFT_CHANGED } from "../state/applets-state.ts";
import { changedDraft, type MockDraftsKnob, withDrafts } from "./applets-drafts.ts";
import { at, BRIEF, BRIEF_FIELDS, type MockApplet, type MockAppletsKnob, mockApplets, OWN } from "./applets-data.ts";

export type { MockAppletsKnob } from "./applets-data.ts";
export type { MockDraftsKnob } from "./applets-drafts.ts";

function memberApplets(): MemberApplet[] {
	const none = { personalFields: [], fields: {} };
	return [
		{
			id: 5,
			name: "Morning brief",
			description: "A short morning brief for the family, with a part for each person.",
			sensors: [{ name: "Brief", value: BRIEF, at: at(7, 0) }],
			personalFields: BRIEF_FIELDS,
			fields: { station: "Mill Road", gym: ["mon", "fri"], note: "Remind me to take my lunch from the fridge." },
			result: { value: OWN, at: at(7, 0) },
		},
		{ ...none, id: 2, name: "Bin day", description: "Which bin goes out next.", sensors: [{ name: "Next bin", value: "Paper · Wed 23 Dec", at: at(11, 2) }] },
		{ ...none, id: 3, name: "Cheapest power hours", description: "When power is cheapest today.", sensors: [{ name: "Cheapest hours", value: "02:00 to 05:00", at: at(19, 0) }] },
	];
}

const PARAGRAPH = `${BRIEF} `.repeat(4).trim();
const LINES = "Monday\n- Dentist at 10:30\n- School run at 15:00\n\nTake your bag.";
const WORD = `https://example.org/a/very/long/address/${"abcdefghij".repeat(14)}`;
const JSON_VALUE: Json = { bins: [{ type: "paper", date: "2026-12-23" }, { type: "plastic", date: "2026-12-30" }], note: "x".repeat(60) };

/** Long values, one of each kind the result pages have to hold. */
function long(applets: MemberApplet[]): MemberApplet[] {
	return applets.map((a, i) => ({
		...a,
		sensors: a.sensors.map((s) => ({ ...s, value: [PARAGRAPH, WORD, JSON_VALUE][i % 3]! })),
		...(a.result ? { result: { ...a.result, value: LINES } } : {}),
	}));
}

function summaryOf({ detail, runs }: MockApplet): AppletSummary {
	const { id, slug, name, on, activeVersion, draftVersion, nextVersion, personal, ai, hasFollowUps, running, waiting, dropped, triggers, notConnected } = detail;
	const last = lastRunOf(runs);
	return {
		...{ id, slug, name, on, activeVersion, draftVersion, nextVersion, personal, ai, hasFollowUps, running, waiting, dropped, triggers, notConnected },
		...(last ? { lastRun: { startedAt: last.startedAt, ...(last.finishedAt === undefined ? {} : { finishedAt: last.finishedAt, ok: last.ok }) } } : {}),
	};
}

function runSummary({ steps, calls: _calls, callsLeftOut: _left, log: _log, aiCalls: _aiCalls, aiTokens: _aiTokens, parts, ...run }: MockApplet["runs"][number]): AppletRunSummary {
	return { ...run, stepCount: steps.length, parts: { total: parts.length, failed: parts.filter((p) => !p.ok).length } };
}

type Answer = { data?: Json; error?: string; changed?: boolean };
const data = (value: unknown): Answer => ({ data: value as Json });

export class MockApplets {
	#member: MemberApplet[];
	#admin: MockApplet[];
	/** What "Recently removed" holds, with what Restore puts back; the seeded ones have nothing to put back. */
	#removed: (RemovedApplet & { applet?: MockApplet })[];
	/** The names that have a value. The value itself is dropped, as nothing ever reads it here. */
	#secrets: Set<string>;

	/** `changes`: the draft is saved again as Approve is pressed, once. */
	#changes: boolean;

	constructor(knob?: MockAppletsKnob, drafts?: MockDraftsKnob) {
		this.#admin = drafts ? withDrafts(mockApplets(knob), drafts) : mockApplets(knob);
		this.#changes = drafts === "changes";
		this.#removed =
			knob === "removed"
				? [
						{ id: 91, name: "Dishwasher reminder", removedAt: at(9, 20, 1), removedBy: "Alex", how: "deleted", daysLeft: 29 },
						{ id: 92, name: "Weekly shopping summary for the whole household, with prices", removedAt: at(18, 5, 12), removedBy: "Sam", how: "rejected", daysLeft: 18 },
					]
				: [];
		this.#secrets = new Set(knob === "unset" || knob === "empty" ? [] : ["city_api_key", "school_password"]);
		this.#member = knob === "empty" ? [] : memberApplets();
		if (knob === "long") {
			this.#member = long(this.#member);
			// Each of the admin's applets ends every finished run well, with one kind of long result.
			const values: Json[] = [JSON_VALUE, WORD, PARAGRAPH, LINES, PARAGRAPH];
			this.#admin = this.#admin.map((a) => ({
				...a,
				detail: {
					...a.detail,
					versions: a.detail.versions.map((v) => ({ ...v, settings: { ...v.settings, change: PARAGRAPH, reads: [`sensor.${"very_long_entity_name_".repeat(8)}`] } })),
					store: a.detail.store.map((entry) => ({ ...entry, key: WORD })),
				},
				runs: a.runs.map(({ error: _error, ...r }) => (r.finishedAt === undefined ? r : { ...r, ok: true, value: values[a.detail.id - 1]!, parts: r.parts.map((p) => (p.own ? { ...p, value: LINES } : p)) })),
			}));
		}
		if (knob === "noresult") {
			this.#member = this.#member.map(({ result: _result, ...a }) => ({ ...a, sensors: a.sensors.map((s) => ({ name: s.name, value: null })) }));
			// And what is off was never started.
			this.#admin = this.#admin.map((a) => ({ detail: a.detail.on ? a.detail : { ...a.detail, activeVersion: undefined }, runs: [] }));
		}
	}

	#remove(applet: MockApplet, how: RemovedApplet["how"]): Answer {
		const { id, name } = applet.detail;
		this.#removed = [{ id, name, removedAt: Date.now(), removedBy: "Alex", how, daysLeft: 30, applet }, ...this.#removed];
		this.#admin = this.#admin.filter((a) => a !== applet);
		this.#member = this.#member.filter((a) => a.id !== id);
		return { changed: true };
	}

	/** Answer one applet frame for person `userId` (1 admin, 2 member, 3 restricted). `changed`: tell everyone to read again. */
	handle(frame: ClientFrame, userId: number): Answer | undefined {
		if (frame.type === "applet_fields") {
			this.#member = this.#member.map((a) => (a.id === frame.id ? { ...a, fields: frame.fields } : a));
			this.#admin = this.#admin.map((a) => (a.detail.id === frame.id ? { ...a, detail: { ...a.detail, ownFields: frame.fields } } : a));
			return { changed: true };
		}
		if (userId !== 1) {
			const seen = userId === 2 ? this.#member : this.#member.filter((a) => a.personalFields.length > 0).map((a) => ({ ...a, sensors: [] }));
			if (frame.type === "applet_list") return data(seen);
			if (frame.type !== "applet_read") return undefined;
			const found = seen.find((a) => a.id === frame.id);
			return found ? data(found) : { error: "there is no such applet" };
		}
		return this.#adminFrame(frame);
	}

	/** The agent saved, or the draft went: what a test does behind the app's back. */
	redraft(id: number, versions: MockApplet["detail"]["versions"]): void {
		const applet = this.#admin.find((a) => a.detail.id === id)!;
		applet.detail = { ...applet.detail, versions, draftVersion: versions.find((v) => v.approvedAt === undefined)?.version };
	}

	/** As the server lists them: of each applet the version in use and the newer ones. */
	#secretList(): AppletSecretView[] {
		const using = this.#admin.map(({ detail }) => {
			const from = detail.activeVersion ?? Math.max(...detail.versions.map((v) => v.version));
			return { detail, versions: detail.versions.filter((v) => v.version >= from).toSorted((a, b) => a.version - b.version) };
		});
		const names = new Set([...this.#secrets, ...using.flatMap((u) => u.versions.flatMap((v) => v.settings.secrets))]);
		return [...names].sort().map((name) => ({
			name,
			set: this.#secrets.has(name),
			usedBy: using.flatMap(({ detail, versions }) => {
				const first = versions.find((v) => v.settings.secrets.includes(name));
				return first ? [{ id: detail.id, name: first.settings.name, version: first.version, active: first.version === detail.activeVersion }] : [];
			}),
		}));
	}

	#adminFrame(frame: ClientFrame): Answer | undefined {
		if (frame.type === "applet_list") return data(this.#admin.map(summaryOf));
		if (frame.type === "applet_run") {
			const run = this.#admin.flatMap((a) => a.runs).find((r) => r.id === frame.runId);
			return run ? data(run) : { error: "there is no such run" };
		}
		if (frame.type === "applet_secret_list") return data(this.#secretList());
		if (frame.type === "applet_secret_set") {
			if (!/^[a-z][a-z0-9_]{0,63}$/.test(frame.name)) return { error: "A secret name has lower-case letters, digits and _, and starts with a letter." };
			if (frame.value.length < 4) return { error: "A secret has at least 4 characters: a shorter one cannot be hidden in logs." };
			this.#secrets.add(frame.name);
			return { changed: true };
		}
		if (frame.type === "applet_secret_delete") return this.#secrets.delete(frame.name) ? { changed: true } : { error: "there is no such secret" };
		if (frame.type === "applet_removed_list") return data(this.#removed.map(({ applet: _kept, ...removed }) => removed));
		if (frame.type === "applet_undelete" || frame.type === "applet_purge") {
			const found = this.#removed.find((r) => r.id === frame.id);
			if (!found) return { error: "there is no such removed applet" };
			this.#removed = this.#removed.filter((r) => r !== found);
			if (frame.type === "applet_purge") return { changed: true };
			if (found.applet) this.#admin = [...this.#admin, { ...found.applet, detail: { ...found.applet.detail, on: false, running: false, waiting: 0, followUps: [] } }];
			return { data: {}, changed: true };
		}
		if (!("id" in frame) || !frame.type.startsWith("applet_")) return undefined;
		const applet = this.#admin.find((a) => a.detail.id === frame.id);
		if (!applet) return { error: "there is no such applet" };
		const { detail } = applet;
		const set = (change: Partial<typeof detail>): Answer => {
			applet.detail = { ...detail, ...change };
			return { changed: true };
		};
		switch (frame.type) {
			case "applet_approve": {
				const draft = detail.versions.find((v) => v.approvedAt === undefined);
				if (!draft) return { error: "there is no draft to approve" };
				if (this.#changes) {
					this.#changes = false;
					set({ versions: changedDraft(detail.versions) });
					return { error: DRAFT_CHANGED, changed: true };
				}
				if (draft.revision !== frame.revision || draft.hash !== frame.hash) return { error: DRAFT_CHANGED };
				return set({ draftVersion: undefined, versions: detail.versions.map((v) => (v === draft ? { ...v, approvedAt: Date.now() } : v)) });
			}
			case "applet_reject": {
				const versions = detail.versions.filter((v) => v.approvedAt !== undefined);
				if (versions.length === detail.versions.length) return { error: "there is no draft to reject" };
				if (versions.length === 0) return this.#remove(applet, "rejected");
				return set({ draftVersion: undefined, versions });
			}
			case "applet_read":
				return data({ ...detail, secrets: detail.secrets.map(({ name }) => ({ name, set: this.#secrets.has(name) })) });
			case "applet_runs": {
				const older = applet.runs.filter((r) => frame.before === undefined || r.id < frame.before);
				const limit = frame.limit ?? 30;
				return data({ runs: older.slice(0, limit).map(runSummary), more: older.length > limit });
			}
			case "applet_start": {
				if (detail.nextVersion !== undefined) return { error: `v${detail.nextVersion} starts when the current run ends.` };
				if (!detail.on && detail.aiTokensToday >= detail.dailyAiTokens) return { error: "The applet reached its daily AI limit. Raise the limit, or start it tomorrow." };
				if (detail.running) return { error: `v${detail.activeVersion} is running now. Wait for it to finish, then start v${frame.version}.` };
				if (detail.waiting > 0) return { error: `${detail.waiting === 1 ? "1 run is waiting. Wait for it" : `${detail.waiting} runs are waiting. Wait for them`} to finish, then start v${frame.version}.` };
				return set({ activeVersion: frame.version, on: true });
			}
			case "applet_switch":
				return detail.running ? set({ nextVersion: frame.version, waiting: 0 }) : set({ activeVersion: frame.version, on: true, waiting: 0 });
			case "applet_stop":
				return set({ on: false, waiting: 0, nextVersion: undefined, followUps: [] });
			case "applet_test": {
				if (detail.running) {
					set({ waiting: detail.waiting + 1 });
					return { data: { requested: "waiting" }, changed: true };
				}
				const id = Math.max(0, ...applet.runs.map((r) => r.id)) + 1;
				const empty = { steps: [], calls: [], callsLeftOut: 0, log: [], parts: [], aiCalls: 0, aiTokens: 0, totalAiCalls: 0, totalAiTokens: 0 };
				applet.runs = [{ ...empty, id, appletId: detail.id, version: frame.version, trigger: { kind: "manual", data: null }, test: true, startedAt: Date.now() - 300, finishedAt: Date.now(), ok: true, value: "Done." }, ...applet.runs];
				return { data: { requested: "started" }, changed: true };
			}
			case "applet_pin":
			{
				// As the server prunes: the 3 newest approved ones, the active one, the pinned ones and the tested ones stay.
				const versions = detail.versions.map((v) => (v.version === frame.version ? { ...v, pinned: frame.pinned } : v));
				const newest = versions.filter((v) => v.approvedAt !== undefined).map((v) => v.version).toSorted((a, b) => b - a).slice(0, 3);
				const tested = (n: number) => detail.followUps.some((f) => f.testVersion === n);
				return set({ versions: versions.filter((v) => v.approvedAt === undefined || v.pinned || newest.includes(v.version) || v.version === detail.activeVersion || v.version === detail.nextVersion || tested(v.version)) });
			}
			case "applet_restore": {
				const old = detail.versions.find((v) => v.version === frame.version)!;
				const number = detail.draftVersion ?? Math.max(...detail.versions.map((v) => v.version)) + 1;
				const { approvedAt: _approved, ...content } = old;
				const draft = { ...content, version: number, pinned: false, settings: { ...old.settings, change: `Restored from v${frame.version}` } };
				set({ versions: [draft, ...detail.versions.filter((v) => v.approvedAt !== undefined)], draftVersion: number });
				return { data: { id: detail.id, version: number }, changed: true };
			}
			case "applet_clear_store":
				if (detail.running) return { error: "the applet is running: wait for the run to finish, then clear what it stored" };
				return set({ store: [] });
			case "applet_model": {
				const own = frame.model === undefined ? detail.ownModel : frame.model === null ? undefined : { ...frame.model, name: frame.model.modelId };
				const thinking = frame.thinking === undefined ? detail.ownThinking : (frame.thinking ?? undefined);
				return set({ ownModel: own, ownThinking: thinking });
			}
			case "applet_limit":
				return set({ dailyAiTokens: frame.dailyAiTokens });
			case "applet_delete":
				if (detail.running) return { error: "the applet is running: wait for the run to finish, then delete it" };
				return this.#remove(applet, "deleted");
			default:
				return undefined;
		}
	}
}
