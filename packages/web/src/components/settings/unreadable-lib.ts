/** Saved settings the server cannot read (`GeneralMeta`): which page each belongs to and what the banners and notices say. */
import type { SettingsSectionId, SettingsView, UnreadableSettings } from "@jeffi/shared/protocol";
import { isSettingsSectionId } from "@jeffi/shared/protocol";
import type { SettingsSectionId as PageId } from "../../state/store.ts";
import { SETTINGS_GROUPS, sectionLabel } from "./pages.ts";

/** Sections whose page has another name than they do. */
const OTHER_PAGE: Record<string, PageId> = { instructions: "prompt", roles: "agents", diagnostics: "observability", access: "account" };

export const pageOf = (section: string): PageId => OTHER_PAGE[section] ?? (section as PageId);

/** What the owner calls a section: its page's name, or the card's for the one that shares a page. */
export const sectionName = (section: string): string => (section === "diagnostics" ? "Diagnostic logs" : sectionLabel(pageOf(section)));

const wordList = (words: readonly string[]): string => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`);

export interface Banner {
	id: "policy" | "others";
	/** The page its button opens. */
	page: PageId;
	text: string;
}

/** One banner for the safety rules, one for all other settings, each page named once and in the menu's order. */
export function banners(list: readonly UnreadableSettings[]): Banner[] {
	const out: Banner[] = [];
	if (list.some((u) => u.section === "policy")) out.push({ id: "policy", page: "policy", text: "Your safety rules can't be read, so Jeffi asks before every change." });
	const broken = new Set(list.filter((u) => u.section !== "policy").map((u) => pageOf(u.section)));
	const pages = SETTINGS_GROUPS.flatMap((g) => g.sections).filter((p) => broken.has(p.id));
	const first = pages[0];
	if (first) out.push({ id: "others", page: first.id, text: `Your saved ${wordList(pages.map((p) => p.label))} settings can't be read. Jeffi uses the defaults.` });
	return out;
}

/** What replacing an unreadable section loses for good. The log sources' saves also delete the sign-ins they no longer use. */
export function lossText(section: string, secrets: SettingsView["secrets"]): string {
	const signsIn = (section === "observability" || section === "diagnostics") && Object.values(secrets ?? {}).some((s) => s.set);
	return signsIn ? "Replacing them deletes the old values, and the stored passwords and tokens they used, for good." : "Saving replaces the old values for good.";
}

/** The section id a page can save as it is shown (`mcp`, `models` and `access` have forms of their own). */
export const savable = (section: string): SettingsSectionId | undefined => (isSettingsSectionId(section) ? section : undefined);
