/**
 * The applet frames (shared/src/applets-protocol.ts) and the pushes about applets. That a frame outside MEMBER_FRAMES
 * comes from an admin is checked before it gets here; who is asking is the socket's account, never the frame's word.
 * Admin changes are audited by applet name and version. A secret's value goes in and is named nowhere.
 */
import { APPLET_FRAME_TYPES, type AppletClientFrame, type AppletServerFrame, type ClientFrame, type Json } from "@jeffi/shared/protocol";
import { ModelThinkingLevelSchema } from "@earendil-works/pi-ai/providers/model-schema";
import { bool, compile, int, map, nul, num, obj, opt, str, union, unknown, type Validator } from "@earendil-works/pi-schema";
import { seesWholeHome } from "../auth/household.ts";
import type { Actor } from "../auth/store.ts";
import { type AppletService, NO_APPLET } from "./service.ts";
import type { Viewer } from "./views.ts";

const CHANGE_DELAY_MS = 250;
const MAX_PAGE = 100;

const id = int({ minimum: 1 });
/** Fields nobody asked for (`reqId`, a `userId`) are ignored. */
const frame = <P extends Parameters<typeof obj>[0]>(properties: P) => compile(obj(properties, { open: true }));
const versioned = frame({ id, version: id });
const applet = frame({ id });
const secretName = str({ minLength: 1, maxLength: 64 });

const SHAPES: Record<AppletClientFrame["type"], Validator<unknown>> = {
	applet_list: frame({}),
	applet_read: applet,
	applet_fields: frame({ id, fields: map(unknown()) }),
	applet_approve: frame({ id, revision: id, hash: str({ maxLength: 64 }) }),
	applet_reject: applet,
	applet_start: versioned,
	applet_stop: applet,
	applet_switch: versioned,
	applet_test: versioned,
	applet_pin: frame({ id, version: id, pinned: bool() }),
	applet_restore: versioned,
	applet_delete: applet,
	applet_removed_list: frame({}),
	applet_undelete: applet,
	applet_purge: applet,
	applet_clear_store: applet,
	applet_model: frame({ id, model: opt(union([obj({ provider: str(), modelId: str() }), nul()])), thinking: opt(union([ModelThinkingLevelSchema, nul()])) }),
	applet_limit: frame({ id, dailyAiTokens: int() }),
	applet_input: frame({ id, key: str(), value: union([num(), str({ maxLength: 10_000 })]) }),
	applet_runs: frame({ id, before: opt(id), limit: opt(int({ minimum: 1, maximum: MAX_PAGE })) }),
	applet_run: frame({ runId: id }),
	applet_secret_list: frame({}),
	applet_secret_set: frame({ name: secretName, value: str() }),
	applet_secret_delete: frame({ name: secretName }),
};

export function isAppletFrame(clientFrame: ClientFrame): clientFrame is AppletClientFrame {
	return APPLET_FRAME_TYPES.has(clientFrame.type);
}

export interface AppletApiDeps {
	applets: AppletService;
	/** The account of the socket that sent the frame, as it is now. */
	actor: Actor;
	audit: (note: string) => void;
	toAdmins: (serverFrame: AppletServerFrame) => void;
}

/** Answer one applet frame; an error is for the person to read. */
export async function handleAppletFrame(deps: AppletApiDeps, message: AppletClientFrame): Promise<Json | undefined> {
	const shape = SHAPES[message.type];
	const given: unknown = message;
	if (!shape.check(given)) throw new Error(shape.errors(given).map((e) => `${e.path || message.type}: ${e.message}`).join("; "));
	const { applets, actor, audit } = deps;
	const viewer: Viewer = { userId: actor.userId, admin: actor.role === "admin", wholeHome: seesWholeHome(actor) };
	/** `applet "<name>"`, read while it is still there. */
	const named = (appletId: number) => `applet "${applets.name(appletId)}"`;
	const json = (value: unknown) => value as Json;
	switch (message.type) {
		case "applet_list":
			return json(applets.list(viewer));
		case "applet_read": {
			const found = applets.read(message.id, viewer);
			if (found === undefined) throw new Error(NO_APPLET);
			return json(found);
		}
		case "applet_fields":
			applets.savePersonal(message.id, viewer, message.fields);
			return undefined;
		case "applet_approve": {
			const version = applets.approve(message.id, message);
			audit(`approved ${named(message.id)} v${version}`);
			return undefined;
		}
		case "applet_reject": {
			const what = named(message.id);
			const version = applets.reject(message.id, actor.displayName);
			audit(`rejected the draft v${version} of ${what}`);
			return undefined;
		}
		case "applet_start":
			applets.start(message.id, message.version);
			audit(`started ${named(message.id)} v${message.version}`);
			return undefined;
		case "applet_stop":
			applets.stop(message.id);
			audit(`stopped ${named(message.id)}`);
			return undefined;
		case "applet_switch": {
			const appletId = message.id;
			const name = applets.name(appletId);
			const waiting = applets.stopThenStart(appletId, message.version);
			// The answer does not wait for the run: what happens to the switch later is its own frame.
			waiting?.catch((error: Error) => deps.toAdmins({ type: "applet_switch_failed", id: appletId, name, message: error.message }));
			audit(waiting === undefined ? `started applet "${name}" v${message.version}` : `asked to start applet "${name}" v${message.version} after its current run`);
			return undefined;
		}
		case "applet_test": {
			const requested = applets.testRun(message.id, message.version);
			if (requested !== "dropped") audit(`test run of ${named(message.id)} v${message.version}`);
			return { requested };
		}
		case "applet_pin":
			applets.pin(message.id, message.version, message.pinned);
			audit(`${message.pinned ? "pinned" : "unpinned"} ${named(message.id)} v${message.version}`);
			return undefined;
		case "applet_restore": {
			const draft = applets.restore(message.id, message.version);
			audit(`restored ${named(message.id)} v${message.version} as the draft v${draft.version}`);
			return draft;
		}
		case "applet_delete": {
			const what = named(message.id);
			applets.delete(message.id, actor.displayName);
			audit(`deleted ${what}`);
			return undefined;
		}
		case "applet_removed_list":
			return json(applets.removed());
		case "applet_undelete": {
			const { name, ...back } = applets.undelete(message.id);
			audit(`brought back the removed applet "${name}"`);
			return back;
		}
		case "applet_purge":
			audit(`deleted the removed applet "${applets.purge(message.id)}" for good`);
			return undefined;
		case "applet_clear_store":
			applets.clearStore(message.id);
			audit(`cleared the stored data of ${named(message.id)}`);
			return undefined;
		case "applet_model":
			await applets.setModel(message.id, message);
			audit(`changed the model of ${named(message.id)}`);
			return undefined;
		case "applet_limit":
			applets.setDailyAiTokens(message.id, message.dailyAiTokens);
			audit(`set the daily AI limit of ${named(message.id)} to ${message.dailyAiTokens} tokens`);
			return undefined;
		case "applet_input":
			applets.setInput(message.id, message.key, message.value);
			audit(`set the input ${message.key} of ${named(message.id)}`);
			return undefined;
		case "applet_runs":
			// Say so when there is no applet, rather than "no runs".
			applets.name(message.id);
			return json(applets.runs(message.id, viewer, message));
		case "applet_run": {
			const run = applets.readRun(message.runId, viewer);
			if (run === undefined) throw new Error("there is no such run");
			return json(run);
		}
		case "applet_secret_list":
			return json(applets.secretList());
		case "applet_secret_set":
			applets.secrets.set(message.name, message.value);
			audit(`set the applet secret ${message.name}`);
			return undefined;
		case "applet_secret_delete":
			if (!applets.secrets.delete(message.name)) throw new Error("there is no such secret");
			audit(`deleted the applet secret ${message.name}`);
			return undefined;
	}
}

/**
 * Tell the sockets that applets changed: one frame for a burst, `CHANGE_DELAY_MS` after its first change, and none while
 * nothing changes. The answer stops it.
 */
export function watchApplets(applets: Pick<AppletService, "onChange">, send: (serverFrame: AppletServerFrame) => void): () => void {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const off = applets.onChange(() => {
		timer ??= setTimeout(() => {
			timer = undefined;
			send({ type: "applets_changed" });
		}, CHANGE_DELAY_MS);
		timer.unref();
	});
	return () => {
		off();
		clearTimeout(timer);
	};
}
