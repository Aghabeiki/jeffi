/** The rows of an applet's versions: the state of each and what it offers, without React. */
import type { AppletDetail, AppletVersion } from "@jeffi/shared/protocol";
import type { HeaderView } from "./header-lib.ts";
import { VERSIONS_KEPT } from "./review-lib.ts";

export type VersionState = "draft" | "approved" | "active" | "old";

export interface VersionRow {
	version: AppletVersion;
	state: VersionState;
	/** The header offers to start it: so does its row. */
	start: boolean;
	/** Absent on a draft. */
	test?: { disabled: boolean };
	restore: boolean;
	/** What the Pin switch sends. */
	pinTo: boolean;
	/** Only its pin keeps it: unpinned, the server drops it. */
	unpinDeletes: boolean;
}

/** As the server's `#prune`: the newest approved versions are kept without a pin, and so is the active one. */
export function versionRows(detail: Pick<AppletDetail, "versions" | "activeVersion" | "nextVersion">, header: Pick<HeaderView, "buttons" | "bars">): VersionRow[] {
	const starts = new Set([...header.buttons, ...header.bars.flatMap((b) => b.buttons)].filter((b) => b.do === "start").map((b) => b.version));
	const versions = detail.versions.toSorted((a, b) => b.version - a.version);
	const approved = versions.filter((v) => v.approvedAt !== undefined).map((v) => v.version);
	const active = detail.activeVersion;
	return versions.map((version) => {
		const n = version.version;
		if (version.approvedAt === undefined) return { version, state: "draft", start: false, restore: false, pinTo: false, unpinDeletes: false };
		const state: VersionState = n === active ? "active" : n === approved[0] ? "approved" : "old";
		// A version that a waiting switch is for is kept as well.
		const unpinDeletes = version.pinned && n !== active && n !== detail.nextVersion && approved.indexOf(n) >= VERSIONS_KEPT;
		return { version, state, start: starts.has(n), test: { disabled: detail.nextVersion !== undefined }, restore: state === "old", pinTo: !version.pinned, unpinDeletes };
	});
}

export const editPrompt = ({ id, name }: Pick<AppletDetail, "id" | "name">): string => `Change the applet "${name}" (applet ${id}): `;
