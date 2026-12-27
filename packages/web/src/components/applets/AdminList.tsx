/** The admin's list of applets (rows; cards on a phone), and the page that stands for it while there is none. */
import type { AppletSummary } from "@jeffi/shared/protocol";
import { useState } from "react";
import { useAppState, useController, useServerNow } from "../../hooks.ts";
import type { MqttView } from "../settings/mqtt-lib.ts";
import { useSectionLoad } from "../settings/owner-ui.tsx";
import { isFailing, lastRunText, triggerChips } from "./applets-lib.ts";
import { PageHead } from "./PageHead.tsx";
import { RemovedList } from "./RemovedList.tsx";

const EXAMPLES: [prompt: string, hint: string][] = [
	["Show our family budget and let me add expenses", "web app"],
	["Brief me on the weather each morning", "daily · AI"],
	["Find the cheapest hours to run the dishwasher", "hourly"],
];

const STEPS: [title: string, text: string][] = [
	["Ask", "Say in chat what you want. The agent writes the code."],
	["Review the code", "You see all the code and what it says it does."],
	["Approve", "Only an admin can. It does not run yet."],
	["Start", "From now on it runs on its own, until you stop it."],
];

export function AdminList({ applets }: { applets: AppletSummary[] }) {
	const ctl = useController();
	const now = useServerNow(30_000);
	const [error, setError] = useState<string>();
	const [creating, setCreating] = useState(false);
	const create = async (prompt: string) => {
		setCreating(true);
		setError(undefined);
		const failed = await ctl.applets.createWithAgent(prompt);
		setCreating(false);
		if (failed !== undefined) setError(`Could not open a chat: ${failed}`);
	};
	const button = (
		<button type="button" className="btn btn-primary applet-create" disabled={creating} onClick={() => void create("Create an applet that ")}>
			+ Create with agent
		</button>
	);
	const failed = error && (
		<p className="red" role="alert">
			{error}
		</p>
	);
	const mqtt = useAppState((s) => s.settingsViews.mqtt) as MqttView | undefined;
	useSectionLoad("mqtt", mqtt !== undefined, useAppState((s) => s.conn.phase === "connected"));
	const lead = (
		<>
			Small programs the agent writes for your home. They run on their own.
			{mqtt?.values?.enabled === false && <span data-testid="applets-not-shown"> Not shown in Home Assistant.</span>}
		</>
	);

	if (applets.length === 0) {
		return (
			<>
				<PageHead count={0}>{lead}</PageHead>
				<section className="applet-box applet-empty">
					<h2>No applets yet</h2>
					<p>Applets are small programs the agent writes for your home. They run on a schedule or when something happens, use your tools, and can ask the AI to summarise or decide.</p>
					{button}
					{failed}
					<p className="dim">Opens a chat. Nothing runs until an admin approves it and starts it.</p>
				</section>
				<div className="applet-empty-grid">
					<section className="applet-box">
						<h2 className="side-h applet-label">How it works</h2>
						<ol className="applet-how">
							{STEPS.map(([title, text]) => (
								<li key={title}>
									<strong>{title}</strong>
									<span className="dim">{text}</span>
								</li>
							))}
						</ol>
					</section>
					<section>
						<h2 className="side-h applet-label">Try one of these</h2>
						<ul className="applet-cards">
							{EXAMPLES.map(([prompt, hint]) => (
								<li key={prompt}>
									<button type="button" className="applet-example" disabled={creating} onClick={() => void create(`Create an applet: ${prompt}`)}>
										<span>{prompt}</span>
										<span className="dim">{hint}</span>
										<span className="applet-chevron" aria-hidden="true">
											›
										</span>
									</button>
								</li>
							))}
						</ul>
						<p className="dim">Choosing one opens a chat with the prompt filled in.</p>
					</section>
				</div>
				<RemovedList />
			</>
		);
	}

	return (
		<>
			<PageHead count={applets.length} action={button}>
				{lead}
			</PageHead>
			{failed}
			<div className="applet-table">
				<div className="applet-row applet-row-head side-h" aria-hidden="true">
					<span>Name</span>
					<span>Triggers</span>
					<span>AI</span>
					<span>Last run</span>
					<span>Status</span>
				</div>
				<ul className="applet-cards">
					{applets.map((applet) => {
						const last = lastRunText(applet.lastRun, now);
						return (
							<li key={applet.id}>
								<button type="button" className={`applet-row applet-card${isFailing(applet) ? " failing" : ""}`} onClick={() => ctl.applets.show({ kind: "applet", id: applet.id })}>
									<span className="applet-c-name">
										<span className="applet-name">{applet.name}</span>
										{applet.waiting > 0 && <span className="applet-chip">queued {applet.waiting}</span>}
									</span>
									<span className="applet-c-triggers">
										{triggerChips(applet).map((chip) => (
											<span key={chip.text} className={`applet-chip chip-${chip.kind}`}>
												{chip.text}
											</span>
										))}
									</span>
									<span className="applet-c-ai">{applet.ai ? <span className="applet-chip chip-ai">AI</span> : <span className="dim applet-no-ai" aria-label="no AI">—</span>}</span>
									<span className="applet-c-last dim">
										<span className={last ? "sr-only applet-last-label" : "sr-only"}>Last run </span>
										{last ?? "—"}
										{applet.lastRun?.ok === false && <span className="red applet-failed">last run failed</span>}
									</span>
									<span className="applet-c-status">
										<span className={applet.on ? "green" : "dim"}>
											<span className={`dot ${applet.on ? "dot-connected" : "applet-dot-off"}`} aria-hidden="true" /> {applet.activeVersion === undefined ? "Not started" : applet.on ? "On" : "Stopped"}
										</span>
										{applet.running && <span className="dim applet-running">run in progress</span>}
									</span>
									<span className="applet-chevron" aria-hidden="true">
										›
									</span>
								</button>
							</li>
						);
					})}
				</ul>
			</div>
			<p className="dim small">Applets run the code an admin approved. Only admins create or change them, by chatting with the agent.</p>
			<RemovedList />
		</>
	);
}
