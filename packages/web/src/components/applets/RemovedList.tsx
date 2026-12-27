/** "Recently removed" under the admin's list: what was rejected or deleted and can still be brought back. */
import type { RemovedApplet } from "@jeffi/shared/protocol";
import { useEffect, useState } from "react";
import { useAppState, useController, useServerNow } from "../../hooks.ts";
import { PurgeDialog } from "./AppletDialogs.tsx";
import { whenText } from "./applets-lib.ts";

export const removedText = ({ how, removedBy, removedAt, daysLeft }: RemovedApplet, now: number, timeZone?: string): string => {
	const left = daysLeft === 0 ? "goes soon" : `${daysLeft} ${daysLeft === 1 ? "day" : "days"} left`;
	return `${how === "rejected" ? "Rejected" : "Deleted"} by ${removedBy} · ${whenText(removedAt, now, timeZone)} · ${left}`;
};

export function RemovedList() {
	const ctl = useController();
	const now = useServerNow(60_000);
	const removed = useAppState((s) => s.applets.removed);
	const busy = useAppState((s) => s.applets.busy);
	const connected = useAppState((s) => s.conn.phase === "connected");
	const [asked, setAsked] = useState<RemovedApplet>();
	const [said, setSaid] = useState<{ text: string; failed?: true }>();
	useEffect(() => {
		if (connected) void ctl.applets.readRemoved();
	}, [ctl, connected]);
	const restore = async ({ id, name }: RemovedApplet) => {
		setSaid(undefined);
		const r = await ctl.applets.undelete(id);
		if (!r) return;
		if (!r.ok) return setSaid({ text: r.error, failed: true });
		const { slug } = r.data as { slug?: string };
		if (slug !== undefined) setSaid({ text: `${name} is back, off. Its name was taken, so its entity ids changed: they now start with applet_${slug}.` });
	};
	const list = removed?.list ?? [];
	const note = said ?? (removed?.error === undefined ? undefined : { text: removed.error, failed: true });
	if (list.length === 0 && !note) return null;
	return (
		<section className="applet-removed">
			<h2 className="side-h applet-label">Recently removed</h2>
			{note && (
				<p className={note.failed ? "red" : undefined} role={note.failed ? "alert" : "status"}>
					{note.text}
				</p>
			)}
			{list.length > 0 && (
				<ul>
					{list.map((applet) => (
						<li key={applet.id}>
							<div>
								<span className="applet-name">{applet.name}</span>
								<span className="dim">{removedText(applet, now)}</span>
							</div>
							<span className="applet-removed-actions">
								<button type="button" className="btn btn-small" disabled={busy?.includes(applet.id)} onClick={() => void restore(applet)}>
									Restore
								</button>
								<button type="button" className="btn btn-small" disabled={busy?.includes(applet.id)} onClick={() => setAsked(applet)}>
									Delete now
								</button>
							</span>
						</li>
					))}
				</ul>
			)}
			{asked && <PurgeDialog applet={asked} busy={!!busy?.includes(asked.id)} onClose={() => setAsked(undefined)} />}
		</section>
	);
}
