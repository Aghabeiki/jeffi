/**
 * What Home Assistant has of each applet: one device with the entities of its active version, the values they show and
 * the problem sensor. Nothing here is a person's.
 */
import type { AppletSettings, AppletTrigger, Json } from "@jeffi/shared/protocol";
import { entitiesOf, inputValues } from "./model.ts";
import type { ViewDeps } from "./views.ts";

/** Home Assistant takes no longer state. */
const STATE_MAX = 255;

export interface HaEntity {
	id: string;
	key: string;
	/** The Home Assistant platform. */
	kind: string;
	name: string;
	/** A number or a text; a boolean for a binary sensor; null for a button and for a sensor never written. */
	value: string | number | boolean | null;
	attributes?: Record<string, Json>;
	unit?: string;
	options?: string[];
}

export interface HaApplet {
	id: number;
	slug: string;
	name: string;
	on: boolean;
	/** Of the active version. */
	triggers: AppletTrigger[];
	entities: HaEntity[];
}

function stateOf(value: Json, attributes: Json | undefined): Pick<HaEntity, "value" | "attributes"> {
	const more = typeof attributes === "object" && attributes !== null && !Array.isArray(attributes) ? attributes : {};
	const withMore = (state: string | number | null, extra = more) => ({ value: state, ...(Object.keys(extra).length === 0 ? {} : { attributes: extra }) });
	if (value === null || typeof value === "number") return withMore(value);
	const text = typeof value === "string" ? value : JSON.stringify(value);
	// Counted as Home Assistant counts: by character, so none is cut in half.
	const characters = [...text];
	return characters.length <= STATE_MAX ? withMore(text) : withMore(characters.slice(0, STATE_MAX).join(""), { ...more, full: text });
}

export function haApplets(deps: ViewDeps): HaApplet[] {
	return deps.applets.list().flatMap((applet) => {
		if (applet.activeVersion === undefined) return [];
		const { settings } = deps.applets.version(applet.id, applet.activeVersion)!;
		const written = deps.kept.entities(applet.id);
		const inputs = inputValues(settings, deps.kept.inputs(applet.id));
		const run = deps.kept.lastOrdinaryRun(applet.id);
		const reason = run?.ok === false ? run.error : deps.triggers.notConnected(applet.id)[0]?.reason;
		const problem = { value: reason !== undefined || run?.ok === false, ...(reason === undefined ? {} : { attributes: { reason } }) };
		const entities = entitiesOf(applet.slug, settings).map(({ id, domain, key, name }): HaEntity => {
			const entity = { id, key, kind: domain, name };
			if (domain === "button") return { ...entity, value: null };
			if (domain === "number" || domain === "text" || domain === "select") return { ...entity, ...inputOf(settings, key, inputs[key]!) };
			const found = written.get(`${domain}/${key}`);
			// A declared binary sensor and the problem sensor share the platform, never the key.
			if (domain === "binary_sensor") return key === "problem" ? { ...entity, ...problem } : { ...entity, ...stateOf(null, found?.attributes), value: typeof found?.value === "boolean" ? found.value : null };
			return { ...entity, ...stateOf(found?.value ?? null, found?.attributes) };
		});
		return [{ id: applet.id, slug: applet.slug, name: settings.name, on: applet.on, triggers: settings.triggers, entities }];
	});
}

function inputOf(settings: AppletSettings, key: string, value: Json): Pick<HaEntity, "value" | "attributes" | "unit" | "options"> {
	const { unit, options } = settings.inputs.find((i) => i.key === key)!;
	return { ...stateOf(value, undefined), ...(unit === undefined ? {} : { unit }), ...(options === undefined ? {} : { options }) };
}
