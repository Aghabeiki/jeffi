/** An admin's applet: the shared header and its tabs. */
import type { AppletDetail } from "@jeffi/shared/protocol";
import { useState } from "react";
import { useAppState, useController } from "../../hooks.ts";
import type { AppletTab, OpenApplet } from "../../state/applets-state.ts";
import { DeleteDialog, StopDialog } from "./AppletDialogs.tsx";
import { AppletHeader } from "./AppletHeader.tsx";
import { CodeTab } from "./CodeTab.tsx";
import { stopAsks } from "./header-lib.ts";
import { Overview } from "./Overview.tsx";
import { Runs } from "./Runs.tsx";
import { SettingsTab } from "./SettingsTab.tsx";
import "./applet-page.css";

const TABS: [tab: AppletTab, label: string][] = [
	["overview", "Overview"],
	["runs", "Runs"],
	["code", "Code"],
	["settings", "Settings"],
];

export function AppletPage({ detail, open }: { detail: AppletDetail; open: OpenApplet }) {
	const ctl = useController();
	const tab = useAppState((s) => (s.applets.page?.kind === "applet" ? (s.applets.page.tab ?? "overview") : "overview"));
	const busy = useAppState((s) => !!s.applets.busy?.includes(detail.id));
	const [dialog, setDialog] = useState<"stop" | "delete">();
	const close = () => setDialog(undefined);
	const stop = () => (stopAsks(detail) ? setDialog("stop") : void ctl.applets.stop(detail.id));
	return (
		<article tabIndex={-1} data-focus-home>
			<AppletHeader detail={detail} open={open} busy={busy} onStop={stop} />
			<nav className="applet-tabs" aria-label="Sections">
				{TABS.map(([key, label]) => (
					<button key={key} type="button" className={`applet-tab${tab === key ? " on" : ""}`} aria-current={tab === key ? "page" : undefined} onClick={() => ctl.applets.show({ kind: "applet", id: detail.id, tab: key })}>
						{label}
					</button>
				))}
			</nav>
			{tab === "overview" && <Overview detail={detail} open={open} />}
			{tab === "runs" && <Runs detail={detail} open={open} />}
			{tab === "code" && <CodeTab detail={detail} open={open} busy={busy} />}
			{tab === "settings" && <SettingsTab detail={detail} busy={busy} onDelete={() => setDialog("delete")} />}
			{dialog === "stop" && <StopDialog detail={detail} busy={busy} onClose={close} />}
			{dialog === "delete" && <DeleteDialog detail={detail} busy={busy} onClose={close} />}
		</article>
	);
}
