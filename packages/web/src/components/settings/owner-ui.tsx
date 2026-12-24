/**
 * Pieces shared by the owner-settings forms (Settings → General, Web search, Browser, Notifications, Policy): the save
 * bar, the section frame, and a draft that follows the server's view while the owner has not edited it.
 */
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import { useAppState, useController } from "../../hooks.ts";
import type { AckResult } from "../../state/client.ts";
import type { Controller } from "../../state/controller.ts";

/** Save button, "saved" note and error line shared by the four forms. */
export function useSaver() {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | undefined>();
	const [saved, setSaved] = useState(false);
	const run = async (fn: () => Promise<AckResult>): Promise<boolean> => {
		setBusy(true);
		setError(undefined);
		setSaved(false);
		try {
			const r = await fn();
			if (r.ok) setSaved(true);
			else setError(r.error.startsWith("stale:") ? "This screen is out of date (changed elsewhere). The latest values are shown; make your change again." : r.error);
			return r.ok;
		} finally {
			setBusy(false);
		}
	};
	return { busy, error, saved, run, clear: () => setSaved(false) };
}

/** `{...saver}` carries the save state; Discard also clears the "saved" note before `onReset` puts the draft back. */
export function SaveBar({ busy, error, saved, clear, problem, onSave, onReset, dirty }: { busy: boolean; error: string | undefined; saved: boolean; clear: () => void; problem?: string | undefined; onSave: () => void; onReset: () => void; dirty: boolean }) {
	return (
		<div className="owner-savebar">
			{problem && dirty && <div className="red small" role="alert" data-testid="owner-problem">{problem}</div>}
			{error && <div className="red small" role="alert" data-testid="owner-error">✗ {error}</div>}
			{saved && !dirty && <div className="green small" role="status" data-testid="owner-saved">✓ Saved. Applied now, no restart.</div>}
			<div className="owner-actions">
				<button type="button" className="btn btn-primary" disabled={busy || !dirty || !!problem} onClick={onSave} data-testid="owner-save">
					{busy ? "Saving…" : "Save"}
				</button>
				<button type="button" className="btn btn-ghost" disabled={busy || !dirty} onClick={() => { clear(); onReset(); }}>
					Discard changes
				</button>
			</div>
		</div>
	);
}

/** A titled block of a Settings screen. With an `id` the heading is its anchor (`#id`, focusable) and names the section; `action` sits at the heading's right. */
export function Section({ title, hint, children, testId, id, action }: { title: string; hint?: ReactNode; children: ReactNode; testId?: string; id?: string; action?: ReactNode }) {
	return (
		<section className="settings-section" id={id} aria-labelledby={id === undefined ? undefined : `${id}-h`} data-testid={testId}>
			<div className="settings-section-head">
				<h3 id={id === undefined ? undefined : `${id}-h`} tabIndex={id === undefined ? undefined : -1}>
					{title}
				</h3>
				{action}
			</div>
			{hint && <p className="settings-hint">{hint}</p>}
			{children}
		</section>
	);
}

export function Loading() {
	return <p className="dim settings-loading">Loading…</p>;
}

/**
 * Load a section this screen needs while it is missing (sharing the load the dialog already started), and keep the
 * refusal: a failed load shows the error and Retry instead of "Loading…" forever.
 */
export function useSectionLoad(section: Parameters<Controller["loadSettings"]>[0], loaded: boolean, connected: boolean): { error: string | null; retry: () => void } {
	const ctl = useController();
	return useLoad(() => ctl.loadSettings(section), loaded, connected);
}

/** `useSectionLoad` for a screen whose view comes from another request (MCP servers, models). */
export function useLoad(load: () => Promise<AckResult>, loaded: boolean, connected: boolean): { error: string | null; retry: () => void } {
	const run = useEffectEvent(load);
	const [error, setError] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		if (loaded || !connected) return;
		let live = true;
		setError(null);
		void run().then((r) => {
			if (live && !r.ok) setError(r.error);
		});
		return () => {
			live = false;
		};
	}, [loaded, connected, attempt]);
	return { error: loaded ? null : error, retry: () => setAttempt((n) => n + 1) };
}

/** A screen's body once its section's view is there; until then the loading line, or the refusal with Retry. */
export function Loaded<V>({ section, what, view, children }: { section: Parameters<Controller["loadSettings"]>[0]; what: string; view: V | undefined; children: (view: V) => ReactNode }) {
	const connected = useAppState((s) => s.conn.phase === "connected");
	const load = useSectionLoad(section, view !== undefined, connected);
	return view === undefined ? <LoadState what={what} error={load.error} onRetry={load.retry} /> : <>{children(view)}</>;
}

/** The body of a settings screen whose section could not be loaded (yet). */
export function LoadState({ what, error, onRetry }: { what: string; error: string | null; onRetry: () => void }) {
	if (error === null) return <Loading />;
	return (
		<div className="settings-loading" data-testid="settings-load-error">
			<p className="red small" role="alert">
				Could not load {what}: {error}
			</p>
			<div className="owner-actions">
				<button type="button" className="btn btn-small" onClick={onRetry}>
					Retry
				</button>
			</div>
		</div>
	);
}

/** A draft that follows the server's view while the owner has not edited it (another tab saved, or a first load). */
/**
 * The fourth element, `adopt`, is called after a successful save: the server may normalise what was typed (lower-case
 * origins, trimmed lists), so the draft takes the saved view as it is, whether that view arrived before the ack or after.
 */
export function useDraft<V extends { revision: number }, D>(view: V, make: (v: V) => D, dirty: (v: V, d: D) => boolean): [D, (d: D | ((x: D) => D)) => void, () => void, (sentRevision: number) => void] {
	const [draft, setDraft] = useState<D>(() => make(view));
	const [base, setBase] = useState(view);
	const latest = useRef(view);
	latest.current = view;
	const adoptNext = useRef(false);
	if (base !== view) {
		const untouched = !dirty(base, draft);
		setBase(view);
		if (untouched || adoptNext.current) setDraft(make(view));
		adoptNext.current = false;
	}
	const edit = (d: D | ((x: D) => D)) => {
		adoptNext.current = false;
		setDraft(d);
	};
	/** `sentRevision` is the revision the save was made against; the saved view has a later one. */
	const adopt = (sentRevision: number) => {
		if (latest.current.revision > sentRevision) setDraft(make(latest.current));
		// Not here yet: the view is broadcast to every tab, the ack only to this one, so either may come first.
		else adoptNext.current = true;
	};
	return [draft, edit, () => setDraft(make(view)), adopt];
}

