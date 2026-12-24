/** What the header of an applet's page says and offers in each state, without React. */
import { type AppletDetail, type AppletVersion, missingModelText } from "@jeffi/shared/protocol";
import { formatTokens } from "../../lib/format.ts";
import type { OpenApplet } from "../../state/applets-state.ts";
import type { AppletsRpc } from "../../state/applets-rpc.ts";
import { triggerChips } from "./applets-lib.ts";

/** The version that describes the applet: the active one, else the newest approved, else the draft (server `views.ts`). */
export function currentVersion(detail: Pick<AppletDetail, "versions" | "activeVersion">): AppletVersion {
	const { versions, activeVersion } = detail;
	return versions.find((v) => v.version === activeVersion) ?? newestApproved(versions) ?? versions[0]!;
}

const newestApproved = (versions: readonly AppletVersion[]) => versions.filter((v) => v.approvedAt !== undefined).sort((a, b) => b.version - a.version)[0];

/** Off, with today's AI limit used up. */
export const atDailyLimit = (detail: Pick<AppletDetail, "on" | "aiTokensToday" | "dailyAiTokens">): boolean => !detail.on && detail.aiTokensToday >= detail.dailyAiTokens;

/** Do what a button of the header says. */
export function pressHeader(applets: Pick<AppletsRpc, "show" | "start" | "switchTo" | "testRun" | "openReview">, id: number, button: HeaderButton, stop: () => void): void {
	if (button.do === "stop") stop();
	else if (button.do === "review") applets.openReview(id);
	else if (button.do === "start") void applets.start(id, button.version);
	else if (button.do === "switch") void applets.switchTo(id, button.version);
	else if (button.do === "limit") applets.show({ kind: "applet", id, tab: "settings", at: "limit" });
	else void applets.testRun(id, button.version);
}

/** Stopping asks first only when it cancels follow-ups. */
export const stopAsks = (detail: Pick<AppletDetail, "followUps">): boolean => detail.followUps.length > 0;

export interface HeaderButton {
	/** `limit`: go to the daily AI limit. */
	do: "start" | "stop" | "test" | "switch" | "limit" | "review";
	version: number;
	label: string;
	primary?: boolean;
	disabled?: boolean;
}

export interface HeaderBar {
	kind: "info" | "warn";
	text: string;
	buttons: HeaderButton[];
	dismiss?: boolean;
}

export interface HeaderView {
	/** "v2 · active"; a phone shows only the version. */
	version?: { number: string; state?: string };
	on: boolean;
	/** "On", "Stopped", and what else there is to say. */
	status: string;
	more?: string;
	buttons: HeaderButton[];
	bars: HeaderBar[];
}

/** `goneModel`: the name of the applet's own model, when it cannot run any more. */
export function headerOf(detail: AppletDetail, open: Pick<OpenApplet, "notice" | "droppedWaiting"> = {}, goneModel?: string): HeaderView {
	const { on, activeVersion: active, nextVersion: next, running, waiting } = detail;
	const latest = newestApproved(detail.versions)?.version;
	const draft = detail.draftVersion;
	const draftBar: HeaderBar[] = draft === undefined ? [] : [{ kind: "info", text: `v${draft} is a draft. It needs approval.`, buttons: [{ do: "review", version: draft, label: "Review" }] }];
	if (latest === undefined) {
		const only = detail.versions[0]?.version;
		return { version: only === undefined ? undefined : { number: `v${only}`, state: "draft" }, on: false, status: "Not started", buttons: [], bars: draftBar };
	}
	const newer = active !== undefined && latest > active ? latest : undefined;
	const atLimit = atDailyLimit(detail);
	const switching = next !== undefined;
	const start = (version: number, label: string, primary?: boolean): HeaderButton => ({ do: "start", version, label, primary });
	const test = (version: number, label: string): HeaderButton => ({ do: "test", version, label, disabled: switching });
	const stop: HeaderButton = { do: "stop", version: active ?? latest, label: "Stop" };

	const more = [active === undefined ? "never started" : undefined, running ? "run in progress" : undefined, waiting ? `${waiting} queued` : undefined];

	const buttons: HeaderButton[] = [];
	if (on) buttons.push(stop, test(active ?? latest, "Run now"));
	else {
		// Stop is also how a waiting switch and pending follow-ups are cancelled while the applet is off.
		if (switching || detail.followUps.length) buttons.push(stop);
		if (!switching) {
			if (active === undefined) buttons.push(start(latest, "Start", !atLimit), test(latest, "Test run"));
			else if (newer !== undefined) buttons.push(start(active, `Start v${active}`));
			else buttons.push(start(active, "Start", !atLimit), test(active, "Test run"));
		}
	}

	const bars: HeaderBar[] = [];
	if (atLimit && !switching) bars.push({ kind: "warn", text: `Stopped: daily AI limit reached (${formatTokens(detail.dailyAiTokens)} tokens). Raise the limit, or start it again tomorrow.`, buttons: [{ do: "limit", version: active ?? latest, label: "Change limit", primary: true }] });
	if (goneModel !== undefined) bars.push({ kind: "warn", text: missingModelText(goneModel, true), buttons: [] });
	for (const { trigger, reason } of detail.notConnected) {
		const name = trigger.kind === "event" ? trigger.event : triggerChips({ triggers: [trigger], hasFollowUps: false })[0]!.text;
		bars.push({ kind: "warn", text: `Trigger not connected: ${name}. ${reason}${reason.endsWith(".") ? "" : "."}`, buttons: [] });
	}
	const refused = open.notice;
	if (switching) bars.push({ kind: "info", text: `v${next} starts when this run ends.${open.droppedWaiting ? " The waiting runs are dropped." : ""}`, buttons: [] });
	else if (refused) {
		const after = refused.after;
		const label = !on ? `Start v${after} after this run` : `Stop v${active}, then start v${after}`;
		bars.push({ kind: "warn", text: refused.text, buttons: after === undefined ? [] : [{ do: "switch", version: after, label }], dismiss: true });
	}
	// A refusal that says nothing about a run leaves the way to the new version.
	if (newer !== undefined && !switching && refused?.after === undefined) {
		bars.push(
			on
				? { kind: "info", text: `v${newer} is approved. v${active} is still active.`, buttons: [start(newer, `Start v${newer}`)] }
				: { kind: "info", text: `v${newer} is approved. Nothing runs now.`, buttons: [test(newer, `Test run v${newer}`), start(newer, `Start v${newer}`, !atLimit)] },
		);
	}
	if (switching && refused) bars.push({ kind: "warn", text: refused.text, buttons: [], dismiss: true });
	bars.push(...draftBar);

	return {
		version: active === undefined ? { number: `v${latest}`, state: "approved" } : { number: `v${active}`, state: on ? "active" : undefined },
		on,
		status: on ? "On" : "Stopped",
		more: more.filter(Boolean).join(" · ") || undefined,
		buttons,
		bars,
	};
}
