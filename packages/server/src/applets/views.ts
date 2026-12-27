/**
 * What each viewer is shown of an applet. An admin gets the applet, its versions and its runs, with other people's
 * parts as "ok or failed, and how long", and of what parts stored or scheduled only how much and when; a member gets its
 * sensors and their own part, and nothing else.
 */
import type { AppletDetail, AppletPartView, AppletRun, AppletRunView, AppletSummary, AppletVersion, MemberApplet } from "@jeffi/shared/protocol";
import { SecretMask } from "../vault/mask.ts";
import { entitiesOf, inputValues, usesAi } from "./model.ts";
import type { AppletQueue } from "./runs.ts";
import type { AppletSecrets } from "./secrets.ts";
import type { AppletStateStore } from "./state-store.ts";
import type { Applet, AppletStore } from "./store.ts";
import type { AppletTriggers } from "./triggers.ts";

export interface Viewer {
	userId: number;
	admin: boolean;
	/** Not a restricted or room-limited account (auth/household.ts). */
	wholeHome: boolean;
}

export interface ViewDeps {
	applets: AppletStore;
	kept: AppletStateStore;
	secrets: AppletSecrets;
	queue: AppletQueue;
	triggers: AppletTriggers;
	/** AI tokens the applet used today, in Home Assistant's time zone. */
	usedToday: (applet: Applet) => number;
}

/** The version that describes the applet: the active one, else the newest approved, else the draft. */
export function currentVersion(applet: Applet, versions: readonly AppletVersion[]): AppletVersion {
	return versions.find((v) => v.version === applet.activeVersion) ?? versions.find((v) => v.approvedAt !== undefined) ?? versions[0]!;
}

export function summaryOf(deps: ViewDeps, applet: Applet, versions = deps.applets.versions(applet.id)): AppletSummary {
	const current = currentVersion(applet, versions);
	const draft = versions.find((v) => v.approvedAt === undefined);
	const lastRun = deps.kept.lastRun(applet.id);
	const next = deps.queue.switching.get(applet.id);
	return {
		id: applet.id,
		slug: applet.slug,
		name: current.settings.name,
		on: applet.on,
		...(applet.activeVersion === undefined ? {} : { activeVersion: applet.activeVersion }),
		...(draft === undefined ? {} : { draftVersion: draft.version }),
		...(applet.draftRejectedAt === undefined ? {} : { draftRejectedAt: applet.draftRejectedAt }),
		...(next === undefined ? {} : { nextVersion: next.version }),
		personal: current.forPerson !== undefined,
		ai: usesAi(current),
		hasFollowUps: current.settings.followUps.length > 0,
		running: deps.queue.runningVersion(applet.id) !== undefined,
		waiting: deps.queue.waiting(applet.id),
		dropped: deps.queue.dropped(applet.id),
		triggers: current.settings.triggers,
		notConnected: deps.triggers.notConnected(applet.id),
		...(lastRun === undefined ? {} : { lastRun }),
	};
}

export function detailOf(deps: ViewDeps, applet: Applet, userId: number): AppletDetail {
	const versions = deps.applets.versions(applet.id);
	const { settings } = currentVersion(applet, versions);
	const values = deps.kept.entities(applet.id);
	const inputs = deps.kept.inputs(applet.id);
	// Store keys are kept as the code wrote them, so a secret in one is masked here.
	const mask = new SecretMask();
	mask.add(deps.secrets.declaredBy(versions));
	return {
		...summaryOf(deps, applet, versions),
		versions,
		...(applet.ownModel === undefined ? {} : { ownModel: applet.ownModel }),
		...(applet.ownThinking === undefined ? {} : { ownThinking: applet.ownThinking }),
		dailyAiTokens: applet.dailyAiTokens,
		aiTokensToday: deps.usedToday(applet),
		entities: entitiesOf(applet.slug, settings).map(({ id, domain, key, name }) => ({ id, name, ...values.get(`${domain}/${key}`) })),
		inputs: inputValues(settings, inputs),
		store: deps.kept.keys(applet.id).map((entry) => ({ ...entry, key: mask.apply(entry.key) })),
		personalStore: deps.kept.personalStore(applet.id),
		followUps: deps.kept.followUps(applet.id).map(({ key, dueAt, testVersion, userId: person }) => {
			// A test's follow-up is named by the version that was tested.
			const declared = versions.find((v) => v.version === testVersion)?.settings ?? settings;
			const name = declared.followUps.find((f) => f.key === key)?.name ?? key;
			return { key, name, dueAt, ...(testVersion === undefined ? {} : { testVersion }), ...(person === undefined ? {} : { personal: true as const }) };
		}),
		filledIn: deps.kept.filledIn(applet.id),
		ownFields: deps.kept.fields(applet.id, userId),
		secrets: settings.secrets.map((name) => ({ name, set: deps.secrets.isSet(name) })),
	};
}

/**
 * What someone who is not an admin is shown. Undefined when the applet has nothing for them, which for them is the same
 * as no applet: nothing active, or neither a personal part nor (for someone with the whole home) a sensor.
 */
export function memberViewOf(deps: ViewDeps, applet: Applet, viewer: Viewer): MemberApplet | undefined {
	const active = applet.activeVersion === undefined ? undefined : deps.applets.version(applet.id, applet.activeVersion);
	if (active === undefined) return undefined;
	const sensors = viewer.wholeHome ? active.settings.sensors : [];
	if (sensors.length === 0 && active.forPerson === undefined) return undefined;
	const values = deps.kept.entities(applet.id);
	const result = active.forPerson === undefined ? undefined : deps.kept.ownResult(applet.id, viewer.userId);
	return {
		id: applet.id,
		name: active.settings.name,
		description: active.settings.description,
		sensors: sensors.map((s) => {
			const written = values.get(`${s.kind}/${s.key}`);
			return { name: s.name, value: written?.value ?? null, ...(written === undefined ? {} : { at: written.at }) };
		}),
		personalFields: active.settings.personalFields,
		fields: deps.kept.fields(applet.id, viewer.userId),
		...(result === undefined ? {} : { result }),
	};
}

export function runViewOf(deps: ViewDeps, run: AppletRun, userId: number): AppletRunView {
	const parts = deps.kept.parts(run.id);
	return {
		...run,
		totalAiCalls: parts.reduce((total, part) => total + part.aiCalls, run.aiCalls),
		totalAiTokens: parts.reduce((total, part) => total + part.aiTokens, run.aiTokens),
		parts: parts.map(({ userId: person, ...part }): AppletPartView => (person === userId ? { own: true, ...part } : { own: false, ok: part.ok, ms: part.ms })),
	};
}
