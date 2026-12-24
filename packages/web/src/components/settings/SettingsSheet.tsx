/** The one pane + labelled field of every Settings screen (Settings dialog); `Section` and the save bar live in owner-ui.tsx. */
import type { ReactNode } from "react";
import { Pane, type Trail } from "./Pane.tsx";
import "./agents.css";

/** The note a Settings screen shows while the server is away; `stale`: the screen keeps showing what it last had (the others turn their buttons off). */
export function OfflineNote({ connected, stale = false }: { connected: boolean; stale?: boolean }) {
	if (connected) return null;
	return <p className="settings-offline amber">{stale ? "Not connected to Jeffi — showing the last known settings." : "Not connected to Jeffi — changes are off until it is back."}</p>;
}

/** The body of a settings screen, with a trail back to the list while an editor is open and a note while the server is away. */
export function SettingsSheet({ testId, trail, offline = false, children }: { testId: string; trail?: Trail | undefined; offline?: boolean; children: ReactNode }) {
	return (
		<Pane testId={testId} bodyClass="sheet-body" trail={trail}>
			<div className="settings-main">
				<OfflineNote connected={!offline} />
				{children}
			</div>
		</Pane>
	);
}

/**
 * A labelled field. With `id` the label points at the control (`htmlFor`); `group` is for several controls (no wrapping
 * label); otherwise the label wraps the control.
 */
export function Field({ label, hint, error, narrow, group, id, children }: { label: string; hint?: string; error?: string | undefined; narrow?: boolean; group?: boolean; id?: string; children: ReactNode }) {
	const note = error ? (
		<span className="red small" role="alert">
			{error}
		</span>
	) : hint ? (
		<span className="dim small">{hint}</span>
	) : null;
	const cls = `field${narrow ? " narrow" : ""}`;
	if (id !== undefined) {
		return (
			<div className={cls}>
				<label className="field-label" htmlFor={id}>
					{label}
				</label>
				{children}
				{note}
			</div>
		);
	}
	const body = (
		<>
			<span className="field-label">{label}</span>
			{children}
			{note}
		</>
	);
	return group ? <div className={cls}>{body}</div> : <label className={cls}>{body}</label>;
}
