/** The head of an applet's page, on every tab: name, version, state, chips, what can be done and what stands in the way. */
import type { AppletDetail } from "@jeffi/shared/protocol";
import { useAppState, useController } from "../../hooks.ts";
import type { OpenApplet } from "../../state/applets-state.ts";
import { triggerChips } from "./applets-lib.ts";
import { type HeaderButton, headerOf, pressHeader } from "./header-lib.ts";
import { goneModel } from "./model-lib.ts";

export function AppletHeader({ detail, open, busy, onStop }: { detail: AppletDetail; open: OpenApplet; busy: boolean; onStop: () => void }) {
	const ctl = useController();
	const chatModels = useAppState((s) => s.chatModels);
	const view = headerOf(detail, open, goneModel(detail, chatModels));
	const { id } = detail;
	const button = (b: HeaderButton) => (
		<button key={`${b.do}-${b.version}`} type="button" className={`btn${b.primary ? " btn-primary" : ""}`} disabled={busy || b.disabled} onClick={() => pressHeader(ctl.applets, id, b, onStop)}>
			{b.label}
		</button>
	);
	return (
		<header>
			<div className="applet-header-top">
				<h1 className="applet-title">{detail.name}</h1>
				{view.version && (
					<span className="applet-chip">
						{view.version.number}
						{view.version.state && <span className="applet-version-state"> · {view.version.state}</span>}
					</span>
				)}
				<span className="applet-state" role="status">
					<span className={view.on ? "green" : "dim"}>
						<span className={`dot ${view.on ? "dot-connected" : "applet-dot-off"}`} aria-hidden="true" /> {view.status}
					</span>
					{view.more && <span className="dim"> · {view.more}</span>}
				</span>
				<span className="applet-actions">{view.buttons.map(button)}</span>
			</div>
			<div className="applet-header-chips">
				{triggerChips(detail).map((chip) => (
					<span key={chip.text} className={`applet-chip chip-${chip.kind}`}>
						{chip.text.startsWith("+") ? `${chip.text} triggers` : chip.text}
					</span>
				))}
				{detail.ai && <span className="applet-chip chip-ai">AI</span>}
				{detail.personal && <span className="applet-chip chip-ai">Personal</span>}
			</div>
			{view.bars.map((bar) => (
				<div key={bar.text} className={`applet-bar bar-${bar.kind}`} role={bar.kind === "warn" ? "alert" : "status"}>
					<span className="applet-bar-text">
						{bar.kind === "warn" && <span aria-hidden="true">▲ </span>}
						{bar.text}
					</span>
					{bar.buttons.map(button)}
					{bar.dismiss && (
						<button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => ctl.applets.dismissNotice(id)}>
							✕
						</button>
					)}
				</div>
			))}
		</header>
	);
}
