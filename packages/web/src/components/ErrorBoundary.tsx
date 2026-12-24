import { Component, type ErrorInfo, Fragment, type ReactNode, useState } from "react";
import { copyText } from "../lib/clipboard.ts";
import type { CaughtError } from "../lib/transcript-diag.ts";

interface Props {
	/** What the panel says failed ("this chat", "the live view"). */
	what: string;
	reloadLabel: string;
	/** A new key (another conversation) clears the failure. */
	resetKey: string;
	/** Runs before the remount: fetch fresh data, so a crash caused by what the view was fed does not come straight back. */
	refetch?: () => Promise<void>;
	/** The text "Copy details" puts on the clipboard. */
	describe: (error: CaughtError) => string;
	/** The panel stands in for a transcript (fills its area) rather than a strip above it. */
	fill?: boolean;
	children: ReactNode;
}

interface State {
	caught: CaughtError | null;
	/** Bumped by Reload: the children remount under a new key. */
	attempt: number;
	resetKey: string;
}

/** The state after a successful reload: only the chat whose Reload was clicked is remounted. */
export function afterReload(state: State, clickedKey: string): State | null {
	return state.resetKey === clickedKey ? { ...state, caught: null, attempt: state.attempt + 1 } : null;
}

/** Contains a render crash to one region of the app: the rest (sidebar, settings, other chats) stays usable. */
export class ErrorBoundary extends Component<Props, State> {
	state: State = { caught: null, attempt: 0, resetKey: this.props.resetKey };

	static getDerivedStateFromError(error: unknown): Partial<State> {
		const e = error instanceof Error ? error : new Error(String(error));
		return { caught: { message: e.message, stack: e.stack ?? "", componentStack: "" } };
	}

	static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
		return props.resetKey === state.resetKey ? null : { caught: null, resetKey: props.resetKey };
	}

	componentDidCatch(_error: Error, info: ErrorInfo): void {
		this.setState((s) => (s.caught ? { caught: { ...s.caught, componentStack: info.componentStack ?? "" } } : null));
	}

	render(): ReactNode {
		const { caught, attempt } = this.state;
		if (!caught) return <Fragment key={attempt}>{this.props.children}</Fragment>;
		return (
			<CrashPanel
				what={this.props.what}
				reloadLabel={this.props.reloadLabel}
				fill={this.props.fill === true}
				details={() => this.props.describe(caught)}
				onReload={async () => {
					const clicked = this.props.resetKey;
					await this.props.refetch?.();
					// The reader may have opened another chat while the fresh data was on its way: that one is not ours to remount.
					this.setState((s) => afterReload(s, clicked));
				}}
			/>
		);
	}
}

function CrashPanel({ what, reloadLabel, fill, details, onReload }: { what: string; reloadLabel: string; fill: boolean; details: () => string; onReload: () => Promise<void> }) {
	const [copied, setCopied] = useState<"idle" | "yes" | "no">("idle");
	const [text, setText] = useState("");
	const [reloading, setReloading] = useState(false);
	const copy = async () => {
		const body = details();
		setText(body);
		setCopied((await copyText(body)) ? "yes" : "no");
	};
	return (
		<div className={fill ? "transcript transcript-empty" : "crash-strip"} role="alert" data-testid="crash-panel">
			<div className="crash">
				<h2 className="crash-title">Something went wrong showing {what}.</h2>
				<p className="dim">The rest of the app still works. Reloading usually brings it back; if it keeps happening, copy the details and send them along.</p>
				<div className="crash-actions">
					<button
						type="button"
						className="btn btn-primary"
						disabled={reloading}
						onClick={() => {
							setReloading(true);
							void onReload().finally(() => setReloading(false));
						}}
					>
						{reloading ? "Reloading…" : reloadLabel}
					</button>
					<button type="button" className="btn" onClick={() => void copy()}>
						{copied === "yes" ? "Copied" : "Copy details"}
					</button>
				</div>
				{copied === "no" && (
					<textarea className="crash-details" readOnly value={text} aria-label="Crash details" onFocus={(e) => e.currentTarget.select()} />
				)}
			</div>
		</div>
	);
}
