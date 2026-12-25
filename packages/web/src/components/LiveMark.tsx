/**
 * Jeffi's icon as it shows the open chat's mood. Every moving part is its own `<svg>` layer moved with `transform` and
 * `opacity` only (live-mark.css), so a mood runs on the compositor: no script, no repaint and no re-render while it lasts.
 */
import { useEffect, useState } from "react";
import { useAppState, useController } from "../hooks.ts";
import { DONE_MS, iconMood, LONG_RUN_MS, type Mood, watchRun } from "../lib/mood.ts";
import { approvalsFor, type AppState } from "../state/store.ts";
import "./live-mark.css";

const SHELL =
	"M28 112C14 103 7 90 9 74C13 48 33 33 59 31C67 30 75 31 82 34V28L79 27Q77 23 81 22L99 20Q104 21 102 25L99.5 26C99 33 100 38 101 44C110 52 115 63 116 76C116 91 110 103 99 111C101 118 101 124 93 125C84 126 79 123 77 118Q64 122 51 118C50 123 45 126 36 125C27 124 26 118 28 112Z";
const FRAME = "M29 96C25 80 26 68 30 60C35 45 48 38 63 38C80 38 92 46 96 61C99 72 98 84 96 96L101 98Q103 105 96 106H30Q23 105 25 98Z";
const WINDOW = "M35 97C31 82 32 71 36 62C41 50 51 44 63 44C78 44 87 51 90 63C93 74 92 85 90 97Z";
const FIRE = "M42 98C41 88 46 82 53 81C60 79 70 79 76 81C83 83 85 89 84 97Z";

function Layer({ part, children }: { part: string; children: React.ReactNode }) {
	return (
		<svg className={`lm-${part}`} viewBox="0 0 128 128">
			{children}
		</svg>
	);
}

function Eyes({ mood }: { mood: Mood }) {
	if (mood === "done") return <path className="lm-line" d="M43 73q8-11 16 0M67 73q8-11 16 0" />;
	if (mood === "failed") return <path className="lm-line" d="M44 74h14M68 74h14" />;
	return (
		<g className="lm-ink">
			<ellipse cx="51.5" cy="72" rx="8.6" ry="14.5" />
			<ellipse cx="75.5" cy="72" rx="8.6" ry="14.5" />
		</g>
	);
}

/** What the smoke pipe says. */
function Sign({ mood }: { mood: Mood }) {
	switch (mood) {
		case "idle":
			return (
				<Layer part="dot">
					<circle cx="104" cy="13" r="7" />
				</Layer>
			);
		case "working":
		case "long":
			return (
				<>
					{["puff", "puff lm-second"].map((part) => (
						<Layer key={part} part={part}>
							<circle cx="101" cy="14" r="9" />
						</Layer>
					))}
				</>
			);
		case "waiting":
			return (
				<Layer part="call">
					<circle cx="103" cy="20" r="20" />
					<path d="M103 9v13" strokeWidth="7" />
					<circle cx="103" cy="31" r="4" />
				</Layer>
			);
		case "done":
			return (
				<Layer part="tick">
					<circle cx="103" cy="20" r="20" />
					<path d="M94 20l7 7 12-13" strokeWidth="6.5" />
				</Layer>
			);
		case "failed":
			return null;
	}
}

/** The drawing alone. Decoration: the status is said in words elsewhere. */
export function MoodMark({ mood }: { mood: Mood }) {
	return (
		<span className="live-mark" data-mood={mood} aria-hidden="true">
			<span className="lm-body">
				<Layer part="shell">
					<path className="lm-teal" d={SHELL} />
					<path className="lm-ink" d={FRAME} />
					<path className="lm-window" d={WINDOW} />
				</Layer>
				{mood !== "failed" && (
					<Layer part="fire">
						<path d={FIRE} />
					</Layer>
				)}
				<Layer part="eyes">
					<Eyes mood={mood} />
				</Layer>
			</span>
			<Sign mood={mood} />
		</span>
	);
}

const asked = (s: AppState) => approvalsFor(s.conv, s.approvals, s.currentId ?? undefined).length > 0;

/** True for `DONE_MS` after the open chat's run ended while the person was looking. */
function useSeenEnd(): boolean {
	const ctl = useController();
	const currentId = useAppState((s) => s.currentId);
	// A new object for every end: a second run that ends soon after gets its own full moment.
	const [ended, setEnded] = useState<{ id: string }>();
	useEffect(() => {
		let watched: string | undefined;
		const look = () => {
			const conv = ctl.state.conv;
			const chat = conv && { id: conv.id, loaded: conv.loaded, status: conv.live.status, cut: conv.live.failure !== undefined };
			const next = watchRun(watched, chat, document.visibilityState === "visible");
			watched = next.watched;
			if (next.ended && chat) setEnded({ id: chat.id });
		};
		look();
		const unsubscribe = ctl.store.subscribe(look);
		document.addEventListener("visibilitychange", look);
		return () => {
			unsubscribe();
			document.removeEventListener("visibilitychange", look);
		};
	}, [ctl]);
	useEffect(() => {
		if (ended === undefined) return;
		const t = setTimeout(() => setEnded(undefined), DONE_MS);
		return () => clearTimeout(t);
	}, [ended]);
	return ended !== undefined && ended.id === currentId;
}

/** One timer for the moment a run becomes a long one. */
function useLongRun(startedAt: number | undefined): boolean {
	const offset = useAppState((s) => s.clockOffset);
	const [long, setLong] = useState<number>();
	useEffect(() => {
		if (startedAt === undefined) return;
		const t = setTimeout(() => setLong(startedAt), Math.max(0, startedAt + LONG_RUN_MS - (Date.now() + offset)));
		return () => clearTimeout(t);
	}, [startedAt, offset]);
	return startedAt !== undefined && long === startedAt;
}

/** The icon of the open chat: the one place on screen that moves. */
export function LiveMark() {
	const status = useAppState((s) => s.conv?.live.status ?? "idle");
	const compacting = useAppState((s) => s.conv?.live.compacting === true);
	const startedAt = useAppState((s) => s.conv?.live.startedAt);
	const asks = useAppState(asked);
	const long = useLongRun(startedAt);
	const ended = useSeenEnd();
	return <MoodMark mood={iconMood({ status, compacting, asked: asks, long, ended })} />;
}
