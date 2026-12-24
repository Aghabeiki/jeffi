/** What Settings → Applet secrets says of each name, without React. */
import type { AppletSecretView } from "@jeffi/shared/protocol";

type Use = AppletSecretView["usedBy"][number];

/** A version that is not the active one has not been started. */
const useText = (use: Use): string => (use.active ? use.name : `${use.name} · v${use.version}, not started`);

export const usedByText = ({ usedBy }: AppletSecretView): string => (usedBy.length ? usedBy.map(useText).join(", ") : "not used");

const listed = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** What deleting it asks. Only an applet's active version is sure to run without it. */
export function deleteQuestion({ name, usedBy }: AppletSecretView): string {
	const running = usedBy.filter((use) => use.active).map((use) => use.name);
	if (running.length === 1) return `${running[0]} uses this. Its next run will fail.`;
	if (running.length) return `${listed(running)} use this. Their next runs will fail.`;
	if (usedBy.length) return `${listed(usedBy.map(useText))} asks for this. Delete ${name}?`;
	return `Delete ${name}? You cannot undo this.`;
}

/**
 * Why the form does not send, if it does not. `target`: the listed name the form is for; without one the name is typed,
 * and a name that has a value is never overwritten from there: nothing brings the old one back.
 */
export function entryError(list: readonly AppletSecretView[] | undefined, target: string | undefined, name: string, value: string): string | undefined {
	if (!name) return "Enter a name.";
	if (!value) return "Enter the key or password.";
	if (target === undefined && list?.some((s) => s.name === name && s.set)) return `${name} is already set. Use Replace in the list.`;
	return undefined;
}

/** The form after `saved` got its value: an answer that comes late does not close the form of another name. */
export const targetAfterSave = (open: string | undefined, saved: string | undefined): string | undefined => (open === saved ? undefined : open);

/** The line in the Settings menu. */
export function secretsSummary(list: readonly AppletSecretView[] | undefined): { text: string; tone?: "amber" } {
	if (!list) return { text: "…" };
	const missing = list.filter((s) => !s.set).length;
	if (missing) return { text: `${missing} not set`, tone: "amber" };
	return { text: list.length ? String(list.length) : "none" };
}
