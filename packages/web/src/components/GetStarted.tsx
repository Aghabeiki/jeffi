/**
 * "Get started": a short setup checklist driven by live state (model, MCP, vault, hosts, notifications), each item with
 * a button that opens the right screen. Shown in the empty main chat until everything is done (or hidden), and always
 * in the Get started dialog (sidebar). Words: tour/content.ts.
 */
import { useId, useSyncExternalStore } from "react";
import { useAppState, useController, usePushState } from "../hooks.ts";
import { CHECKLIST_COPY, GET_STARTED } from "../tour/content.ts";
import { type Checklist, type ChecklistAction, deriveChecklist, setSetupHidden, setupHidden } from "../tour/tour-lib.ts";
import { useShell } from "./shell-context.ts";
import "./tour.css";

const storage = () => (typeof localStorage === "undefined" ? null : localStorage);

// "Hidden from Main" is shared by the panel and the dialog (which can show it again).
const hiddenListeners = new Set<() => void>();
function useSetupHidden(): [boolean, (hidden: boolean) => void] {
	const hidden = useSyncExternalStore(
		(fn) => {
			hiddenListeners.add(fn);
			return () => hiddenListeners.delete(fn);
		},
		() => setupHidden(storage()),
	);
	const set = (h: boolean) => {
		setSetupHidden(storage(), h);
		for (const fn of hiddenListeners) fn();
	};
	return [hidden, set];
}

/** The checklist from live state. */
export function useChecklist(): Checklist {
	const agentKnown = useAppState((s) => s.agent !== undefined);
	const modelReady = useAppState((s) => s.agent?.modelReady);
	const mcp = useAppState((s) => s.mcp);
	const vault = useAppState((s) => s.vault?.state ?? s.agent?.vault);
	const hosts = useAppState((s) => s.hosts.length);
	const push = usePushState();
	return deriveChecklist({ agentKnown, modelReady, mcp, vault, hosts, push });
}

function useChecklistAction(): (target: ChecklistAction) => void {
	const ctl = useController();
	const shell = useShell();
	return (target) => {
		switch (target) {
			case "models":
				return ctl.settingsOpen("models");
			case "mcp":
				return ctl.settingsOpen("mcp");
			case "vault-setup":
				return ctl.settingsOpen("vault");
			case "vault-unlock":
				return ctl.vaultDialog(true);
			case "hosts":
				return shell.reveal("[data-tour=hosts]");
			case "notifications":
				return ctl.settingsOpen("notify");
		}
	};
}

function ChecklistList({ list, onAction }: { list: Checklist; onAction: (target: ChecklistAction) => void }) {
	return (
		<ul className="setup-list">
			{list.items.map((item) => (
				<li key={item.id} className={`setup-item ${item.done ? "setup-done" : "setup-todo"}`} data-testid={`setup-${item.id}`} data-done={item.done}>
					<span className={`setup-mark ${item.unavailable ? "dim" : item.done ? "green" : "amber"}`} aria-hidden="true">
						{item.unavailable ? "–" : item.done ? "✓" : "✗"}
					</span>
					<span className="setup-text">
						<span className="setup-title">
							{item.title}
							<span className="sr-only">{item.unavailable ? " (not available here)" : item.done ? " (done)" : " (to do)"}</span>
						</span>
						<span className="setup-desc dim">{item.text}</span>
					</span>
					{item.action && (
						<button
							type="button"
							className={`btn btn-small ${item.done ? "btn-ghost" : ""}`}
							onClick={() => onAction(item.action!.target)}
							aria-label={`${item.action.label} (${CHECKLIST_COPY[item.id].title})`}
						>
							{item.action.label}
						</button>
					)}
				</li>
			))}
		</ul>
	);
}

/** In the empty main chat: hides itself when everything is done or when hidden (reopen from Get started). */
export function SetupPanel() {
	const list = useChecklist();
	const act = useChecklistAction();
	const shell = useShell();
	const [hidden, setHidden] = useSetupHidden();
	const titleId = useId();
	if (hidden || list.allDone) return null;
	return (
		<section className="setup setup-panel" aria-labelledby={titleId} data-testid="setup-panel">
			<div className="setup-head">
				<h2 id={titleId} className="setup-h">
					{GET_STARTED.title}
				</h2>
				<span className="setup-count dim">
					{list.done}/{list.total} done
				</span>
								<span className="setup-actions">
				<button type="button" className="btn btn-small btn-ghost" onClick={() => shell.startTour()}>
					{GET_STARTED.takeTour}
				</button>
				<button
					type="button"
					className="btn btn-small btn-ghost"
					onClick={() => setHidden(true)}
					aria-label="Hide the Get started list (reopen it from Get started in the sidebar)"
				>
										{GET_STARTED.hide}
				</button>
				</span>
			</div>
			<ChecklistList list={list} onAction={act} />
		</section>
	);
}

/** The Get started dialog body (sidebar → Get started): the whole checklist and the tour, always available. */
export function GetStartedBody({ onClose }: { onClose: () => void }) {
	const list = useChecklist();
	const act = useChecklistAction();
	const shell = useShell();
	const [hidden, setHidden] = useSetupHidden();
	return (
		<div className="setup" data-testid="get-started">
			<p className="dim setup-intro">{list.allDone ? GET_STARTED.allDone : `${list.done} of ${list.total} done.`}</p>
			<ChecklistList
				list={list}
				onAction={(t) => {
					onClose();
					act(t);
				}}
			/>
			<div className="setup-foot">
				<button
					type="button"
					className="btn btn-small btn-primary"
					onClick={() => {
						onClose();
						shell.startTour();
					}}
				>
					{GET_STARTED.takeTour}
				</button>
				{hidden && !list.allDone && (
					<button
						type="button"
						className="btn btn-small btn-ghost"
						onClick={() => setHidden(false)}
					>
						Show it in Main again
					</button>
				)}
			</div>
		</div>
	);
}
