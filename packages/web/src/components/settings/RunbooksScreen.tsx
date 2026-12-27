/**
 * Settings → Runbooks: step-by-step procedures the agent loads when a task matches (the `skill_read` tool). Built-in
 * runbooks ship with the server and are read-only here; your own are stored by the server (a name, a one-line description,
 * markdown text up to 256 KiB). A runbook of yours with a built-in's name replaces it. The agent's prompt lists them
 * from the next message on, no restart. The agent can save one of yours when you ask; you read and approve it first.
 */
import { ConfirmButton } from "./ConfirmButton.tsx";
import type { CustomRunbookFields, RunbookView, RunbooksMeta, RunbooksValues, SettingsView } from "@jeffi/shared/protocol";
import { useEffect, useRef, useState } from "react";
import { useAppState, useController } from "../../hooks.ts";
import { formatBytes } from "../../lib/format.ts";
import { byteLength, emptyRunbookForm, MAX_RUNBOOK_BYTES, runbookBadge, type RunbookErrors, type RunbookForm, validateRunbookForm } from "./agents-lib.ts";
import { LoadState, useSectionLoad } from "./owner-ui.tsx";
import { Field, SettingsSheet } from "./SettingsSheet.tsx";

type View = { kind: "list" } | { kind: "builtin"; name: string } | { kind: "edit"; name: string } | { kind: "add"; from?: { name: string; description: string; body: string } };

/** What the list screens show: the section's meta (built-ins, customs, limits) with the view's revision. */
type RunbooksData = RunbooksMeta & { revision: number };

export function RunbooksScreen() {
	const connected = useAppState((s) => s.conn.phase === "connected");
	const loaded = useAppState((s) => s.settingsViews.runbooks) as (SettingsView<RunbooksValues> & { meta?: RunbooksMeta }) | undefined;
	const books: RunbooksData | undefined = loaded === undefined || loaded.meta === undefined ? undefined : { ...(loaded.meta as RunbooksMeta), revision: loaded.revision };
	const load = useSectionLoad("runbooks", books !== undefined, connected);
	const [view, setView] = useState<View>({ kind: "list" });
	const back = () => setView({ kind: "list" });
	const crumb = view.kind === "add" ? "add runbook" : view.kind === "list" ? "runbooks" : view.name;

	return (
		<SettingsSheet testId="runbooks-screen" {...(view.kind === "list" ? {} : { trail: { label: "runbooks", onClick: back, here: crumb, testId: "runbooks-back" } })} offline={!connected}>
			{books === undefined || loaded === undefined ? (
				<LoadState what="the runbooks" error={load.error} onRetry={load.retry} />
			) : view.kind === "list" ? (
				<RunbookList books={books} onOpen={setView} />
			) : view.kind === "builtin" ? (
				<BuiltinRunbook key={view.name} book={books.builtin.find((b) => b.name === view.name)} onOverride={(from) => setView({ kind: "add", from })} onBack={back} />
			) : view.kind === "edit" ? (
				<RunbookEditor key={`edit:${view.name}`} books={books} saved={loaded} originalName={view.name} onDone={back} />
			) : (
				<RunbookEditor key={`add:${view.from?.name ?? ""}`} books={books} saved={loaded} {...(view.from ? { from: view.from } : {})} onDone={back} />
			)}
		</SettingsSheet>
	);
}

function Row({ book, onOpen }: { book: RunbookView; onOpen: () => void }) {
	const badge = runbookBadge(book);
	return (
		<li>
			<button type="button" className="agents-row" onClick={onOpen} data-testid={`runbook-row-${book.source}-${book.name}`} aria-label={`${book.source === "custom" ? "Edit" : "View"} ${book.name}`}>
				<span className="agents-row-line">
					<span className="agents-row-name">{book.name}</span>
					{badge && <span className="src-badge">{badge}</span>}
					<span className="agents-row-chev dim" aria-hidden="true">
						›
					</span>
				</span>
				<span className="agents-row-sub dim">{book.description}</span>
			</button>
		</li>
	);
}

function RunbookList({ books, onOpen }: { books: RunbooksData; onOpen: (v: View) => void }) {
	return (
		<>
			<section className="settings-section" aria-label="Your runbooks">
				<div className="settings-section-head">
					<h3>
						Your runbooks <span className="dim">{books.custom.length}</span>
					</h3>
					<button type="button" className="btn btn-small btn-primary" onClick={() => onOpen({ kind: "add" })} data-testid="runbooks-add">
						+ Add runbook
					</button>
				</div>
				<p className="settings-hint">
					Procedures the agent loads when a task matches (<code>skill_read</code>): a one-line description it sees in its prompt, and the steps. Stored by Jeffi; applies from
					the next message. The agent can save one when you ask; you approve the text first.
				</p>
				{books.custom.length === 0 ? (
					<p className="settings-empty dim" data-testid="runbooks-custom-empty">
						No runbooks of your own yet.
					</p>
				) : (
					<ul className="agents-list" data-testid="runbooks-custom-list">
						{books.custom.map((b) => (
							<Row key={b.name} book={b} onOpen={() => onOpen({ kind: "edit", name: b.name })} />
						))}
					</ul>
				)}
			</section>
			<section className="settings-section" aria-label="Built-in runbooks">
				<div className="settings-section-head">
					<h3>
						Built-in runbooks <span className="dim">{books.builtin.length}</span>
					</h3>
				</div>
				<p className="settings-hint">Ship with Jeffi, read-only. A runbook of yours with the same name replaces the built-in.</p>
				<ul className="agents-list" data-testid="runbooks-builtin-list">
					{books.builtin.map((b) => (
						<Row key={b.name} book={b} onOpen={() => onOpen({ kind: "builtin", name: b.name })} />
					))}
				</ul>
			</section>
		</>
	);
}

/** Strips a SKILL.md's front matter for a copy (the description is its own field). */
function bodyOf(text: string): string {
	const m = /^---\n[\s\S]*?\n---[ \t]*\n?/.exec(text.replace(/\r\n/g, "\n"));
	return (m ? text.replace(/\r\n/g, "\n").slice(m[0].length) : text).trim();
}

function BuiltinRunbook({ book, onOverride, onBack }: { book: RunbookView | undefined; onOverride: (from: { name: string; description: string; body: string }) => void; onBack: () => void }) {
	const ctl = useController();
	const [text, setText] = useState<string | undefined>();
	const [error, setError] = useState<string | null>(null);
	const name = book?.name;
	useEffect(() => {
		if (name === undefined) return;
		let live = true;
		void ctl.runbookRead(name, "builtin").then((r) => {
			if (!live) return;
			if (r.ok) setText(r.data.text);
			else setError(r.error);
		});
		return () => {
			live = false;
		};
	}, [ctl, name]);
	if (book === undefined)
		return (
			<p className="settings-empty dim">
				That runbook is gone.{" "}
				<button type="button" className="link-btn" onClick={onBack}>
					Back
				</button>
			</p>
		);
	const badge = runbookBadge(book);
	return (
		<section className="settings-section" aria-label={`Built-in runbook ${book.name}`} data-testid="runbook-builtin">
			<p className="settings-hint">
				Built-in, read-only. {badge && <span className="src-badge">{badge}</span>} Make your own version to change it: yours replaces it while it exists.
			</p>
			<dl className="agents-meta">
				<dt>Description</dt>
				<dd>{book.description}</dd>
				<dt>Size</dt>
				<dd>{formatBytes(book.bytes)}</dd>
			</dl>
			{error && <p className="red small" role="alert">✗ {error}</p>}
			<pre className="agents-readonly" data-testid="runbook-builtin-text">{text ?? (error === null ? "Loading…" : "")}</pre>
			<div className="agents-actions" style={{ marginTop: 14 }}>
				<button type="button" className="btn btn-primary" disabled={text === undefined} onClick={() => text !== undefined && onOverride({ name: book.name, description: book.description, body: bodyOf(text) })} data-testid="runbook-override">
					Make my own version
				</button>
			</div>
		</section>
	);
}

function RunbookEditor({ books, saved, originalName, from, onDone }: { books: RunbooksData; saved: SettingsView<RunbooksValues>; originalName?: string; from?: { name: string; description: string; body: string }; onDone: () => void }) {
	const ctl = useController();
	const connected = useAppState((s) => s.conn.phase === "connected");
	const loadedRevision = useRef(saved.revision);
	const original = saved.values.runbooks.find((b) => b.name === originalName);
	const [form, setForm] = useState<RunbookForm>(() => (from ? { ...from } : original ? { name: original.name, description: original.description, body: "" } : emptyRunbookForm()));
	const [loaded, setLoaded] = useState(original === undefined);
	const [touched, setTouched] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (originalName === undefined) return;
		let live = true;
		void ctl.runbookRead(originalName, "custom").then((r) => {
			if (!live) return;
			if (r.ok) {
				const d = r.data;
				setForm({ name: d.name, description: d.description, body: d.text });
				setLoaded(true);
			} else setError(r.error);
		});
		return () => {
			live = false;
		};
	}, [ctl, originalName]);

	const taken = saved.values.runbooks.filter((b) => b.name !== originalName).map((b) => b.name);
	const errors: RunbookErrors = validateRunbookForm(form, taken);
	const invalid = Object.keys(errors).length > 0;
	const set = <K extends keyof RunbookForm>(key: K, value: RunbookForm[K]) => {
		setForm((f) => ({ ...f, [key]: value }));
		setError(null);
	};
	const size = byteLength(form.body.trim());
	const replacesBuiltin = books.builtin.some((b) => b.name === form.name.trim());
	const shown = (k: keyof RunbookForm) => (touched || form[k] !== "" ? errors[k] : undefined);

	const save = async () => {
		setTouched(true);
		if (invalid || !loaded) return;
		setBusy(true);
		setError(null);
		const book: CustomRunbookFields = { name: form.name.trim(), description: form.description.trim(), body: form.body };
		const at = originalName === undefined ? -1 : saved.values.runbooks.findIndex((b) => b.name === originalName);
		const next = at === -1 ? [...saved.values.runbooks, book] : saved.values.runbooks.map((b, i) => (i === at ? book : b));
		const r = await ctl.saveSettings("runbooks", loadedRevision.current, { values: { runbooks: next } });
		setBusy(false);
		if (r.ok) onDone();
		else setError(r.error);
	};
	const remove = async () => {
		if (originalName === undefined) return;
		setBusy(true);
		const next = saved.values.runbooks.filter((b) => b.name !== originalName);
		const r = await ctl.saveSettings("runbooks", saved.revision, { values: { runbooks: next } });
		setBusy(false);
		if (r.ok) onDone();
		else setError(r.error);
	};

	return (
		<section className="settings-section" aria-label={original ? `Edit ${original.name}` : "Add a runbook"} data-testid="runbook-editor">
			{from && <p className="settings-hint">A copy of the built-in <b>{from.name}</b>. Keep the name to replace it, or rename it to add a new runbook.</p>}
			<form
				className="agents-form"
				onSubmit={(e) => {
					e.preventDefault();
					if (!busy) void save();
				}}
			>
				<Field label="Name" id="runbook-name" error={shown("name")} hint="lowercase letters, digits, dashes — e.g. pg-vacuum">
					<input id="runbook-name" value={form.name} onChange={(e) => set("name", e.target.value)} autoCapitalize="off" autoCorrect="off" spellCheck={false} data-testid="runbook-name" disabled={busy} />
				</Field>
				{replacesBuiltin && <p className="amber small" data-testid="runbook-replaces">This name is a built-in runbook: yours replaces it while it exists.</p>}
				<Field label="Description" id="runbook-description" error={shown("description")} hint="one line the agent sees in its prompt: when to load this runbook">
					<input id="runbook-description" value={form.description} onChange={(e) => set("description", e.target.value)} placeholder="Vacuum bloated PostgreSQL tables" data-testid="runbook-description" disabled={busy} maxLength={books.limits.maxDescription} />
				</Field>
				<Field label="Runbook" id="runbook-body" error={shown("body")} hint={`markdown · ${formatBytes(size)} of ${formatBytes(MAX_RUNBOOK_BYTES)}`}>
					<textarea id="runbook-body" className="mono" rows={14} value={loaded ? form.body : error === null ? "Loading…" : ""} onChange={(e) => set("body", e.target.value)} spellCheck={false} data-testid="runbook-body" disabled={busy || !loaded} />
				</Field>
				{error && (
					<p className="red" role="alert" data-testid="runbook-error">
						✗ {error}
					</p>
				)}
				<div className="agents-actions">
					<button type="submit" className="btn btn-primary" disabled={busy || !connected || !loaded || (touched && invalid)} data-testid="runbook-save">
						{busy ? "Saving…" : original ? "Save" : "Add runbook"}
					</button>
					<button type="button" className="btn btn-ghost" onClick={onDone} disabled={busy}>
						Cancel
					</button>
				</div>
			</form>
			{original && (
				<div className="agents-danger">
					<ConfirmButton
						question={<>Delete {original.name}?{books.builtin.some((b) => b.name === original.name) ? " The built-in comes back." : ""}</>}
						verb="Yes, delete"
						cancelLabel="Keep"
						triggerClassName="btn btn-ghost link-danger"
						className="btn btn-danger"
						disabled={busy || !connected}
						onConfirm={() => void remove()}
						testId="runbook-delete"
					>
						Delete runbook
					</ConfirmButton>
				</div>
			)}
		</section>
	);
}
