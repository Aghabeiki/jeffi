/**
 * The names an applet holds in Home Assistant: its slug, and the entity ids made from it. No two applets share either;
 * a removed applet holds none (store.ts).
 */
import { type AppletSettings, entitiesOf } from "./model.ts";
import type { AppletStore } from "./store.ts";

/** Why `settings` cannot be of the applet `id` under `slug`: `bin` + `day_next` is `bin_day` + `next`. */
export function entityClash(applets: AppletStore, id: number, slug: string, settings: AppletSettings): string | undefined {
	const wanted = new Set(entitiesOf(slug, settings).map((e) => e.id));
	const own = settings.triggers.find((t) => t.kind === "state" && wanted.has(t.entity));
	if (own?.kind === "state") return `triggers: ${own.entity} is the applet's own entity, it cannot start the applet`;
	for (const other of applets.list()) {
		if (other.id === id) continue;
		for (const version of applets.versions(other.id)) {
			const taken = entitiesOf(other.slug, version.settings).find((e) => wanted.has(e.id));
			if (taken !== undefined) return `${taken.id} already belongs to "${version.settings.name}": use another key`;
		}
	}
	return undefined;
}

/** `base`, or `base_2`, `base_3`, …: the first that no applet has and that `fits`. */
export function freeSlug(applets: AppletStore, base: string, fits: (slug: string) => boolean = () => true): string {
	const taken = new Set(applets.list().map((a) => a.slug));
	let slug = base;
	for (let n = 2; taken.has(slug) || !fits(slug); n++) slug = `${base}_${n}`;
	return slug;
}
