/**
 * Removed applets: rejected before any approval, or deleted. They stay for `KEPT_DAYS` with everything under them, so
 * that an admin can bring one back. What is older goes at boot and at each removal; there is no timer for it.
 */
import type { RemovedApplet } from "@jeffi/shared/protocol";
import { entityClash, freeSlug } from "./slugs.ts";
import type { AppletStore, Removal } from "./store.ts";
import { currentVersion } from "./views.ts";

const DAY_MS = 86_400_000;
const KEPT_DAYS = 30;

/** A clock that jumped back makes nothing older, so nothing goes early. */
export function purgeExpired(applets: AppletStore, now: number): void {
	applets.purgeRemovedUntil(now - KEPT_DAYS * DAY_MS);
}

const nameOf = (applets: AppletStore, { applet }: Removal) => currentVersion(applet, applets.versions(applet.id)).settings.name;

/** The newest first. */
export function removedApplets(applets: AppletStore, now: number): RemovedApplet[] {
	return applets.removed().map((removal) => ({
		id: removal.applet.id,
		name: nameOf(applets, removal),
		removedAt: removal.at,
		removedBy: removal.by,
		how: removal.how,
		daysLeft: Math.min(KEPT_DAYS, Math.max(0, Math.ceil((removal.at - now) / DAY_MS) + KEPT_DAYS)),
	}));
}

export function removedOne(applets: AppletStore, id: number): { removal: Removal; name: string } {
	const removal = applets.removed().find((r) => r.applet.id === id);
	if (removal === undefined) throw new Error("there is no such removed applet");
	return { removal, name: nameOf(applets, removal) };
}

/** Bring it back, off. `slug`: the new one, when the old name was taken meanwhile and the entity ids change with it. */
export function bringBack(applets: AppletStore, id: number): { slug?: string } {
	const { applet } = removedOne(applets, id).removal;
	const versions = applets.versions(id);
	const slug = freeSlug(applets, applet.slug, (candidate) => versions.every((v) => entityClash(applets, id, candidate, v.settings) === undefined));
	applets.bringBack(id, slug);
	return slug === applet.slug ? {} : { slug };
}
