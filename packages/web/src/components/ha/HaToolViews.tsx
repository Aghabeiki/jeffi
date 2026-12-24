/** Home Assistant tool results in the transcript: entity pills, a camera still, and a config change with 1-tap Undo. */
import "./ha.css";
import type { HaEntityPill, HaToolInfo, ToolResultItem } from "@jeffi/shared/protocol";
import { useState } from "react";
import { appPath } from "../../lib/base-url.ts";
import { onSignOut, useAuth } from "../../state/auth.ts";
import { DiffView, OutputBlock } from "../Output.tsx";

const ON_STATES = new Set(["on", "playing", "open", "unlocked", "heating", "cooling", "home"]);
const OFF_STATES = new Set(["off", "closed", "locked", "idle", "paused", "standby", "not_home"]);

/** How a state reads at a glance: lit, quiet, or a problem. */
export function pillTone(state: string): "on" | "off" | "bad" | "plain" {
	const s = state.toLowerCase();
	if (s === "unavailable" || s === "unknown") return "bad";
	if (ON_STATES.has(s)) return "on";
	if (OFF_STATES.has(s)) return "off";
	return "plain";
}

export function pillState(pill: Pick<HaEntityPill, "state" | "unit">): string {
	return pill.unit ? `${pill.state} ${pill.unit}` : pill.state;
}

function EntityPill({ pill }: { pill: HaEntityPill }) {
	return (
		<span className={`ha-pill ha-pill-${pillTone(pill.state)}`} data-testid="ha-entity-pill" title={pill.entityId}>
			<span className="ha-pill-dot" aria-hidden="true" />
			<span className="ha-pill-name">{pill.name}</span>
			{pill.areaName ? <span className="ha-pill-area">{pill.areaName}</span> : null}
			<span className="ha-pill-state">{pillState(pill)}</span>
		</span>
	);
}

function CameraStill({ info }: { info: HaToolInfo }) {
	const [full, setFull] = useState(false);
	const [failed, setFailed] = useState(false);
	if (!info.cameraUrl) return null;
	if (failed) return <div className="tool-note dim">Camera picture unavailable{info.cameraEntityId ? ` (${info.cameraEntityId})` : ""}.</div>;
	return (
		<button type="button" className="ha-camera-btn" aria-pressed={full} onClick={() => setFull((f) => !f)}>
			<img
				className={`ha-camera${full ? " ha-camera-full" : ""}`}
				src={appPath(info.cameraUrl as `/${string}`)}
				alt={info.cameraEntityId ?? "Camera snapshot"}
				data-testid="ha-camera-img"
				onError={() => setFailed(true)}
			/>
		</button>
	);
}

type UndoState = { phase: "ready" } | { phase: "working" } | { phase: "done" } | { phase: "error"; error: string };

/** Undone ids survive the card unmounting (switching chats, list virtualisation). */
const undoneCache = new Set<string>();
// They belong to whoever is signed in: the next person on this browser starts clean.
onSignOut(() => undoneCache.clear());

/** POST the undo; resolves with the refusal text, or undefined when the change was put back (now or before). */
export async function postUndo(undoId: string, mock: boolean): Promise<string | undefined> {
	if (mock) return undefined;
	try {
		const res = await fetch(appPath(`/api/ha/undo/${encodeURIComponent(undoId)}`), { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: "{}" });
		const body = res.ok ? {} : ((await res.json().catch(() => ({}))) as { error?: string });
		// A 409 is "done" only when the server says it was already undone; any other conflict is shown as the refusal it is.
		if (res.ok || (res.status === 409 && /already undone/i.test(body.error ?? ""))) {
			undoneCache.add(undoId);
			return undefined;
		}
		return body.error ?? `Jeffi answered ${res.status}`;
	} catch {
		return "Can't reach Jeffi";
	}
}

function UndoButton({ undoId, undone }: { undoId: string; undone: boolean }) {
	const auth = useAuth();
	const [state, setState] = useState<UndoState>(() => (undone || undoneCache.has(undoId) ? { phase: "done" } : { phase: "ready" }));
	const run = async () => {
		setState({ phase: "working" });
		const error = await postUndo(undoId, auth.mock);
		setState(error === undefined ? { phase: "done" } : { phase: "error", error });
	};
	return (
		<div className="ha-undo-row">
			<button type="button" className="btn btn-small" disabled={state.phase === "working" || state.phase === "done"} onClick={() => void run()} data-testid="ha-undo-btn">
				{state.phase === "done" ? "✓ Undone" : state.phase === "working" ? "Undoing…" : "↶ Undo"}
			</button>
			{state.phase === "error" && (
				<span className="red" role="alert">
					✗ {state.error}
				</span>
			)}
		</div>
	);
}

/** The card body of a Home Assistant tool call; the raw output stays one click away. */
export function HaToolBody({ result, info }: { result: ToolResultItem; info: HaToolInfo }) {
	const [raw, setRaw] = useState(false);
	const hasRaw = result.output.trim() !== "";
	return (
		<div className="ha-body" data-testid="ha-tool-body">
			{info.summary ? <div className="tool-note">{info.summary}</div> : null}
			{info.pills && info.pills.length > 0 ? (
				<div className="ha-pills">
					{info.pills.map((p) => (
						<EntityPill key={p.entityId} pill={p} />
					))}
				</div>
			) : null}
			{info.kind === "camera" ? <CameraStill info={info} /> : null}
			{result.diff ? <DiffView diff={result.diff} /> : null}
			{info.kind === "config" && info.undoId ? <UndoButton undoId={info.undoId} undone={info.undone === true} /> : null}
			{hasRaw && (
				<>
					<button type="button" className="link-btn ha-raw-toggle" onClick={() => setRaw((r) => !r)} aria-expanded={raw}>
						{raw ? "Hide details" : "Show details"}
					</button>
					{raw && <OutputBlock text={result.output} preview={12} />}
				</>
			)}
		</div>
	);
}
