/** The questions before something is lost or removed: stopping with follow-ups due, clearing the store, and deleting. */
import type { AppletDetail, RemovedApplet } from "@jeffi/shared/protocol";
import { useState } from "react";
import { useController, useServerNow } from "../../hooks.ts";
import { Dialog } from "../Overlays.tsx";
import { dueText, followUpKind } from "./overview-lib.ts";
import { sizeText } from "./settings-lib.ts";

export function StopDialog({ detail, busy, onClose }: { detail: AppletDetail; busy: boolean; onClose: () => void }) {
	const ctl = useController();
	const now = useServerNow(15_000);
	const [error, setError] = useState<string>();
	const stop = async () => {
		const r = await ctl.applets.stop(detail.id);
		if (r?.ok) onClose();
		else if (r) setError(r.error);
	};
	return (
		<Dialog title={`Stop ${detail.name}?`} onClose={onClose}>
			<p>It does not run again until you start it.</p>
			{detail.followUps.length > 0 && (
				<>
					<h3 className="side-h applet-label">This also cancels</h3>
					<ul className="applet-facts-list">
						{detail.followUps.map((f, i) => (
							<li key={i}>
								<span>
									{f.name}
									{followUpKind(f) && <span className="dim"> ({followUpKind(f)})</span>}
								</span>
								<span className="dim">{dueText(f.dueAt, now)}</span>
							</li>
						))}
					</ul>
					<p className="dim">These will not happen. Its Home Assistant entities stay.</p>
				</>
			)}
			<DialogActions error={error} onClose={onClose} busy={busy} label="Stop" onConfirm={() => void stop()} />
		</Dialog>
	);
}

export function ClearDialog({ detail, busy, onClose }: { detail: AppletDetail; busy: boolean; onClose: () => void }) {
	const ctl = useController();
	const [error, setError] = useState<string>();
	const clear = async () => {
		setError(undefined);
		const r = await ctl.applets.clearStore(detail.id);
		if (r?.ok) onClose();
		else if (r) setError(r.error);
	};
	return (
		<Dialog title="Clear the store?" onClose={onClose}>
			<p>The applet forgets what it saved. You cannot undo this.</p>
			<h3 className="side-h applet-label">This removes</h3>
			<ul className="applet-facts-list applet-scroll">
				{detail.store.map((entry) => (
					<li key={entry.key}>
						<span>{entry.key}</span>
						<span className="dim">{sizeText(entry.bytes)}</span>
					</li>
				))}
			</ul>
			<p className="dim">{detail.personalStore.people > 0 && "What it stored privately for each person stays. "}The next run starts without this.</p>
			<DialogActions error={error} onClose={onClose} busy={busy} label="Clear store" onConfirm={() => void clear()} />
		</Dialog>
	);
}

export function DeleteDialog({ detail, busy, onClose }: { detail: AppletDetail; busy: boolean; onClose: () => void }) {
	const ctl = useController();
	const [error, setError] = useState<string>();
	const remove = async () => {
		const r = await ctl.applets.remove(detail.id);
		if (r && !r.ok) setError(r.error);
	};
	// Home Assistant has entities only for an applet that was started.
	const rows: [string, number][] = [
		["Follow-ups", detail.followUps.length],
		["Home Assistant entities", detail.activeVersion === undefined ? 0 : detail.entities.length],
	];
	return (
		<Dialog title={`Delete ${detail.name}?`} onClose={onClose}>
			<p>The applet and the data people stored in it stay for 30 days, under Recently removed. “Delete now” there removes them at once.</p>
			<h3 className="side-h applet-label">This goes at once</h3>
			<ul className="applet-facts-list">
				{rows.map(([label, count]) => (
					<li key={label}>
						<span>{label}</span>
						<span className="dim">{count}</span>
					</li>
				))}
			</ul>
			<p className="dim">Secrets stay, because other applets can use them.</p>
			<DialogActions error={error} onClose={onClose} busy={busy} label="Delete applet" onConfirm={() => void remove()} />
		</Dialog>
	);
}

export function PurgeDialog({ applet, busy, onClose }: { applet: RemovedApplet; busy: boolean; onClose: () => void }) {
	const ctl = useController();
	const [error, setError] = useState<string>();
	const purge = async () => {
		const r = await ctl.applets.purge(applet.id);
		if (r?.ok) onClose();
		else if (r) setError(r.error);
	};
	return (
		<Dialog title={`Delete ${applet.name} now?`} onClose={onClose}>
			<p>This removes its code, its runs and the data people stored in it. You cannot undo this.</p>
			<DialogActions error={error} onClose={onClose} busy={busy} label="Delete now" onConfirm={() => void purge()} />
		</Dialog>
	);
}

function DialogActions({ error, busy, label, onClose, onConfirm }: { error?: string; busy: boolean; label: string; onClose: () => void; onConfirm: () => void }) {
	return (
		<>
			{error !== undefined && (
				<p className="red" role="alert">
					{error}
				</p>
			)}
			<div className="applet-dialog-actions">
				<button type="button" className="btn" onClick={onClose}>
					Cancel
				</button>
				<button type="button" className="btn btn-danger" disabled={busy} onClick={onConfirm}>
					{label}
				</button>
			</div>
		</>
	);
}
