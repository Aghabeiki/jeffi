/** Small pieces the applet pages share. */
import { useController, useServerNow } from "../../hooks.ts";
import { runTime } from "./applets-lib.ts";
import { type RunStatus, STATUS_TEXT } from "./runs-lib.ts";

export function Failed({ error }: { error: string }) {
	const ctl = useController();
	return (
		<div className="applet-failure" role="alert">
			<span className="red">Could not load: {error}</span>
			<button type="button" className="btn btn-small" onClick={() => ctl.applets.retry()}>
				Retry
			</button>
		</div>
	);
}

export const Loading = () => (
	<p className="dim" role="status">
		Loading…
	</p>
);

/** The time since `since`, in its own component so that only it is drawn every second. */
export function Elapsed({ since }: { since: number }) {
	const now = useServerNow(1000);
	return <>{runTime(Math.max(0, now - since))}</>;
}

/** A dot and the word: never the colour alone. */
export function Status({ status }: { status: RunStatus }) {
	return (
		<span className={`run-status run-${status === "ok" || status === "running" ? status : "failed"}`}>
			<span className="dot" aria-hidden="true" /> {STATUS_TEXT[status]}
		</span>
	);
}

/** `ai.*` calls stand out. */
export function CallName({ name }: { name: string }) {
	const prefix = name.startsWith("ha.call ") ? "ha.call " : "";
	return (
		<span className={name.startsWith("ai.") ? "call-name call-ai" : "call-name"}>
			{prefix && <span className="call-prefix">{prefix}</span>}
			{name.slice(prefix.length)}
		</span>
	);
}
