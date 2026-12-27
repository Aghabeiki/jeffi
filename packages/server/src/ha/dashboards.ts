/**
 * The dashboard entries of Home Assistant (not their contents, client.ts): which exist, which are YAML, and creating or
 * removing an empty storage dashboard. Core's rules (components/lovelace): the url path of a new dashboard needs a
 * hyphen, and the default dashboard is `lovelace` when an entry of that name exists, otherwise the one with no entry.
 */
import type { HaClient } from "./client.ts";

export const DASHBOARD_PATH = /^(?=.{3,64}$)[a-z0-9_]+(?:-[a-z0-9_]+)+$/;

export interface Dashboard {
	/** `default` for the default dashboard that has no entry. */
	urlPath: string;
	title: string;
	mode: "storage" | "yaml";
	/** The storage collection's id, needed to remove the entry. */
	id?: string;
	icon?: string;
	isDefault: boolean;
}

interface Entry { id?: string; url_path?: string; title?: string; icon?: string; mode?: string }

export async function listDashboards(ha: HaClient): Promise<Dashboard[]> {
	const raw = await ha.wsCommand<Entry[] | null>({ type: "lovelace/dashboards/list" });
	const list = (Array.isArray(raw) ? raw : []).flatMap((e): Dashboard[] =>
		typeof e.url_path !== "string" ? [] : [{ urlPath: e.url_path, title: e.title ?? e.url_path, mode: e.mode === "yaml" ? "yaml" : "storage", ...(e.id === undefined ? {} : { id: e.id }), ...(e.icon === undefined ? {} : { icon: e.icon }), isDefault: e.url_path === "lovelace" }],
	);
	return list.some((d) => d.isDefault) ? list : [{ urlPath: "default", title: "Default dashboard", mode: "storage", isDefault: true }, ...list];
}

/** The entry a `target_id` names (`default` is the default dashboard). */
export async function findDashboard(ha: HaClient, target: string): Promise<Dashboard | undefined> {
	return (await listDashboards(ha)).find((d) => (target === "default" ? d.isDefault : d.urlPath === target));
}

/** What a dashboard's creation is recorded and compared as; null when there is no such entry. */
export async function dashboardEntry(ha: HaClient, urlPath: string): Promise<{ url_path: string; title: string; icon?: string } | null> {
	const found = await findDashboard(ha, urlPath);
	return found === undefined ? null : { url_path: found.urlPath, title: found.title, ...(found.icon === undefined ? {} : { icon: found.icon }) };
}

export async function createDashboard(ha: HaClient, entry: { url_path: string; title: string; icon?: string }): Promise<void> {
	await ha.wsCommand({ type: "lovelace/dashboards/create", ...entry });
}

export async function removeDashboard(ha: HaClient, urlPath: string): Promise<void> {
	const id = (await findDashboard(ha, urlPath))?.id;
	if (id === undefined) throw new Error(`there is no dashboard entry ${urlPath}`);
	await ha.wsCommand({ type: "lovelace/dashboards/delete", dashboard_id: id });
}
