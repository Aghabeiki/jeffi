/**
 * Settings → Memory: what the agent remembers across conversations (the `memory_*` tools). A list with search and
 * filters (kind, subject, status); open an entry to read it, edit it (your save marks it reviewed), archive or restore
 * it, approve one an unattended run wrote, or delete it for good (asks first). Stored by the server; never holds secrets
 * (every save that looks like one is refused). Lists again whenever memory changes (`memory_changed`).
 */
import { ConfirmButton } from "./ConfirmButton.tsx";
import type { MemoryEntryView, MemoryKind, MemoryListView } from "@jeffi/shared/protocol";
import { useEffect, useRef, useState } from "react";
import { useAppState, useController } from "../../hooks.ts";
import { Markdown } from "../Markdown.tsx";
import { byteLength } from "./agents-lib.ts";
import { emptyFilter, emptyMemoryForm, entryMeta, fieldsOf, formOf, GENERAL_MEMORY_KINDS, KIND_HINTS, KIND_LABELS, listFrame, type MemoryFilter, type MemoryForm, type MemoryFormErrors, NOTE_BODY_MAX_BYTES, SOURCE_LABELS, STATUS_FILTERS, validateMemoryForm } from "./memory-lib.ts";
import { LoadState } from "./owner-ui.tsx";
import { Field, SettingsSheet } from "./SettingsSheet.tsx";
import "./memory.css";

/** An opened entry is kept as it was last seen (an ack or the list), so a refresh that filters it out does not lose it. */
type View = { kind: "list" } | { kind: "entry"; entry: MemoryEntryView } | { kind: "edit"; entry: MemoryEntryView } | { kind: "add" };

export function MemoryScreen() {
	const ctl = useController();
	const connected = useAppState((s) => s.conn.phase === "connected");
	const revision = useAppState((s) => s.memoryInfo?.revision ?? 0);
	const [view, setView] = useState<View>({ kind: "list" });
	const [filter, setFilter] = useState<MemoryFilter>(emptyFilter);
	const [query, setQuery] = useState("");
	const [list, setList] = useState<MemoryListView | undefined>();
	const [error, setError] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	const seq = useRef(0);

	// The search box waits for a pause in typing.
	useEffect(() => {
		const t = setTimeout(() => setFilter((f) => (f.query === query ? f : { ...f, query })), 250);
		return () => clearTimeout(t);
	}, [query]);

	useEffect(() => {
		if (!connected) return;
		const mine = ++seq.current;
		void ctl.memoryRequest(listFrame(filter)).then((r) => {
			if (mine !== seq.current) return;
			if (r.ok) {
				setList(r.data);
				setError(null);
			} else setError(r.error);
		});
	}, [ctl, connected, filter, revision, attempt]);

	const back = () => setView({ kind: "list" });
	const opened = view.kind === "entry" || view.kind === "edit" ? view.entry : undefined;
	const fresh = opened === undefined ? undefined : list?.entries.find((e) => e.id === opened.id);
	const entry = fresh !== undefined && opened !== undefined && fresh.updatedAt >= opened.updatedAt ? fresh : opened;
	const crumb = view.kind === "list" ? "memory" : view.kind === "add" ? "add" : (entry?.title ?? "");

	return (
		<SettingsSheet testId="memory-screen" {...(view.kind === "list" ? {} : { trail: { label: "memory", onClick: back, here: crumb, testId: "memory-back" } })} offline={!connected}>
			{error && list !== undefined && (
				<p className="red small" role="alert" data-testid="memory-error">
					✗ {error}
				</p>
			)}
			{list === undefined ? (
				<LoadState what="the memory" error={error} onRetry={() => setAttempt((n) => n + 1)} />
			) : view.kind === "list" ? (
				<MemoryList list={list} filter={filter} query={query} onQuery={setQuery} onFilter={(f) => setFilter((old) => ({ ...old, ...f }))} onOpen={setView} />
			) : view.kind === "add" ? (
				<MemoryEditor key="add" list={list} onDone={(saved) => (saved ? setView({ kind: "entry", entry: saved }) : back())} />
			) : entry === undefined ? null : view.kind === "edit" ? (
				<MemoryEditor key={`edit:${entry.id}`} list={list} original={entry} onDone={(saved) => setView({ kind: "entry", entry: saved ?? entry })} />
			) : (
				<MemoryEntry key={entry.id} entry={entry} onEdit={() => setView({ kind: "edit", entry })} onChanged={(e) => setView({ kind: "entry", entry: e })} onGone={back} />
			)}
		</SettingsSheet>
	);
}

function StatusBadge({ entry }: { entry: MemoryEntryView }) {
	if (entry.status === "active") return null;
	return <span className={`src-badge mem-badge-${entry.status}`}>{entry.status}</span>;
}

function MemoryList({ list, filter, query, onQuery, onFilter, onOpen }: { list: MemoryListView; filter: MemoryFilter; query: string; onQuery: (q: string) => void; onFilter: (f: Partial<MemoryFilter>) => void; onOpen: (v: View) => void }) {
	const filtered = filter.query !== "" || filter.kind !== "" || filter.subject !== "" || filter.status !== "current";
	return (
		<section className="settings-section" aria-label="Memory">
			<div className="settings-section-head">
				<h3>
					Memory{" "}
					<span className="dim" data-testid="memory-counts">
						{list.counts.active}
						{list.counts.unverified > 0 ? ` · ${list.counts.unverified} unverified` : ""}
						{list.counts.archived > 0 ? ` · ${list.counts.archived} archived` : ""}
					</span>
				</h3>
				<button type="button" className="btn btn-small btn-primary" onClick={() => onOpen({ kind: "add" })} data-testid="memory-add">
					+ Add
				</button>
			</div>
			<p className="settings-hint">
				What the agent remembers across conversations: about you, how you want it to work, facts about your environment, where to look. It saves entries with <code>memory_save</code> and sees their titles in every
				conversation. Entries from unattended runs stay <b>unverified</b> until you approve them. Never secrets: those belong in the vault.
			</p>
			<div className="mem-filters">
				<input type="search" className="mem-search" placeholder={list.fullText ? "Search memory…" : "Search (words)…"} value={query} onChange={(e) => onQuery(e.target.value)} aria-label="Search memory" data-testid="memory-search" />
				<select value={filter.kind} onChange={(e) => onFilter({ kind: e.target.value as MemoryKind | "" })} aria-label="Kind" data-testid="memory-kind">
					<option value="">All kinds</option>
					{GENERAL_MEMORY_KINDS.map((k) => (
						<option key={k} value={k}>
							{KIND_LABELS[k]}
						</option>
					))}
				</select>
				<select value={filter.subject} onChange={(e) => onFilter({ subject: e.target.value })} aria-label="Subject" data-testid="memory-subject">
					<option value="">All subjects</option>
					{list.subjects.map((s) => (
						<option key={s} value={s}>
							{s}
						</option>
					))}
				</select>
			</div>
			<div className="agents-chips mem-status" role="group" aria-label="Status">
				{STATUS_FILTERS.map((s) => (
					<button key={s.id} type="button" className={`agents-chip${filter.status === s.id ? " on" : ""}`} aria-pressed={filter.status === s.id} onClick={() => onFilter({ status: s.id })} data-testid={`memory-status-${s.id}`}>
						{s.label}
						{s.id === "unverified" && list.counts.unverified > 0 ? ` ${list.counts.unverified}` : ""}
					</button>
				))}
			</div>
			{list.entries.length === 0 ? (
				<p className="settings-empty dim" data-testid="memory-empty">
					{filtered ? "Nothing matches." : "Nothing remembered yet. Tell the agent “remember …”, or add an entry."}
				</p>
			) : (
				<ul className="agents-list" data-testid="memory-list">
					{list.entries.map((e) => (
						<li key={e.id}>
							<button type="button" className="agents-row" onClick={() => onOpen({ kind: "entry", entry: e })} data-testid={`memory-row-${e.id}`} aria-label={`Open ${e.title}`}>
								<span className="agents-row-line">
									<span className="agents-row-name">{e.title}</span>
									<StatusBadge entry={e} />
									<span className="agents-row-chev dim" aria-hidden="true">
										›
									</span>
								</span>
								<span className="agents-row-sub dim">{entryMeta(e)}</span>
							</button>
						</li>
					))}
				</ul>
			)}
			{list.total > list.entries.length && <p className="dim small">Showing {list.entries.length} of {list.total}; narrow the search to see the rest.</p>}
		</section>
	);
}

function MemoryEntry({ entry, onEdit, onChanged, onGone }: { entry: MemoryEntryView; onEdit: () => void; onChanged: (e: MemoryEntryView) => void; onGone: () => void }) {
	const ctl = useController();
	const connected = useAppState((s) => s.conn.phase === "connected");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const run = async (frame: Parameters<typeof ctl.memoryRequest>[0], after?: () => void) => {
		setBusy(true);
		const r = await ctl.memoryRequest(frame);
		setBusy(false);
		if (r.ok) {
			setError(null);
			// Every entry frame acks the entry; `memory_delete` acks nothing.
			if (r.data && typeof r.data === "object") onChanged(r.data as MemoryEntryView);
			after?.();
		} else setError(r.error);
	};
	return (
		<section className="settings-section" aria-label={entry.title} data-testid="memory-entry" data-status={entry.status}>
			{entry.status === "unverified" && (
				<p className="amber small mem-callout" data-testid="memory-unverified-note">
					Written by {SOURCE_LABELS[entry.source]}{entry.conversationId ? ` (conversation ${entry.conversationId})` : ""} and not reviewed yet: the agent sees it only as untrusted data. Approve it, edit it, or delete it.
				</p>
			)}
			<h3 className="mem-title">
				{entry.title} <StatusBadge entry={entry} />
			</h3>
			<dl className="agents-meta">
				<dt>Kind</dt>
				<dd>{KIND_LABELS[entry.kind]}</dd>
				{entry.subjects.length > 0 && (
					<>
						<dt>Subjects</dt>
						<dd>{entry.subjects.join(", ")}</dd>
					</>
				)}
				<dt>Written by</dt>
				<dd>{SOURCE_LABELS[entry.source]}</dd>
				<dt>Updated</dt>
				<dd>{new Date(entry.updatedAt).toLocaleString()}</dd>
				{entry.reason && (
					<>
						<dt>Archived</dt>
						<dd>{entry.reason}</dd>
					</>
				)}
				<dt>Id</dt>
				<dd>
					<code>{entry.id}</code>
				</dd>
			</dl>
			{entry.meta !== undefined && (
				<dl className="agents-meta" data-testid="memory-incident-meta">
					<dt>Status</dt>
					<dd>{entry.meta.incidentStatus}</dd>
					<dt>What</dt>
					<dd>{entry.meta.what}</dd>
					{entry.meta.cause !== undefined && (
						<>
							<dt>Cause</dt>
							<dd>{entry.meta.cause}</dd>
						</>
					)}
					{entry.meta.fix !== undefined && (
						<>
							<dt>Fix</dt>
							<dd>{entry.meta.fix}</dd>
						</>
					)}
					{entry.meta.related !== undefined && entry.meta.related.length > 0 && (
						<>
							<dt>Related</dt>
							<dd>{entry.meta.related.join(", ")}</dd>
						</>
					)}
				</dl>
			)}
			<div className="mem-body" data-testid="memory-body">
				<Markdown text={entry.body} />
			</div>
			{error && (
				<p className="red" role="alert" data-testid="memory-entry-error">
					✗ {error}
				</p>
			)}
			<div className="agents-actions" style={{ marginTop: 14 }}>
				{entry.status === "unverified" && (
					<button type="button" className="btn btn-primary" disabled={busy || !connected} onClick={() => void run({ type: "memory_approve", id: entry.id })} data-testid="memory-approve">
						Approve
					</button>
				)}
				<button type="button" className={`btn${entry.status === "unverified" ? "" : " btn-primary"}`} disabled={busy || !connected} onClick={onEdit} data-testid="memory-edit">
					Edit
				</button>
				{entry.status === "archived" ? (
					<button type="button" className="btn" disabled={busy || !connected} onClick={() => void run({ type: "memory_restore", id: entry.id })} data-testid="memory-restore">
						Restore
					</button>
				) : (
					<button type="button" className="btn" disabled={busy || !connected} onClick={() => void run({ type: "memory_archive", id: entry.id, reason: "archived by the owner" })} data-testid="memory-archive">
						Archive
					</button>
				)}
			</div>
			<div className="agents-danger">
				<ConfirmButton
					question={`Delete “${entry.title}” for good? Archive keeps it restorable.`}
					verb="Yes, delete"
					cancelLabel="Keep"
					triggerClassName="btn btn-ghost link-danger"
					className="btn btn-danger"
					disabled={busy || !connected}
					onConfirm={() => void run({ type: "memory_delete", id: entry.id }, onGone)}
					testId="memory-delete"
				>
					Delete permanently
				</ConfirmButton>
			</div>
		</section>
	);
}

function MemoryEditor({ list, original, onDone }: { list: MemoryListView; original?: MemoryEntryView; onDone: (saved?: MemoryEntryView) => void }) {
	const ctl = useController();
	const connected = useAppState((s) => s.conn.phase === "connected");
	const [form, setForm] = useState<MemoryForm>(() => (original ? formOf(original) : emptyMemoryForm()));
	const [touched, setTouched] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const errors: MemoryFormErrors = validateMemoryForm(form, list.limits);
	const invalid = Object.keys(errors).length > 0;
	const shown = (k: keyof MemoryForm) => (touched || (form[k] !== "" && k !== "kind") ? errors[k] : undefined);
	const set = <K extends keyof MemoryForm>(key: K, value: MemoryForm[K]) => {
		setForm((f) => ({ ...f, [key]: value }));
		setError(null);
	};
	const save = async () => {
		setTouched(true);
		if (invalid) return;
		setBusy(true);
		const r = await ctl.memoryRequest({ type: "memory_save", ...(original ? { id: original.id } : {}), entry: { ...fieldsOf(form), ...(original?.meta === undefined ? {} : { meta: original.meta }) } });
		setBusy(false);
		if (r.ok) onDone(r.data);
		else setError(r.error);
	};
	return (
		<section className="settings-section" aria-label={original ? `Edit ${original.title}` : "Add a memory entry"} data-testid="memory-editor">
			{original?.status === "unverified" && <p className="amber small">Saving marks this entry as reviewed: the agent trusts it from then on.</p>}
			<form
				className="agents-form"
				onSubmit={(e) => {
					e.preventDefault();
					if (!busy) void save();
				}}
			>
				<div className="field">
					<span className="field-label">Kind</span>
					<div className="agents-choices mem-kinds" role="radiogroup" aria-label="Kind">
						{GENERAL_MEMORY_KINDS.map((k) => (
							<label key={k} className={`agents-choice${form.kind === k ? " on" : ""}`} data-testid={`memory-kind-${k}`}>
								<input type="radio" name="memory-kind" value={k} checked={form.kind === k} onChange={() => set("kind", k)} disabled={busy} />
								{KIND_LABELS[k]}
							</label>
						))}
					</div>
					<span className="dim small">{KIND_HINTS[form.kind]}</span>
				</div>
				<Field label="Title" id="memory-title" error={shown("title")} hint="one short line the agent sees in every conversation">
					<input id="memory-title" value={form.title} onChange={(e) => set("title", e.target.value)} maxLength={list.limits.titleMax + 20} data-testid="memory-title" disabled={busy} />
				</Field>
				<Field label="What to remember" id="memory-body" error={shown("body")} hint={`markdown · ${byteLength(form.body.trim())} of ${form.kind === "note" ? NOTE_BODY_MAX_BYTES : list.limits.bodyMaxBytes} bytes · no secrets`}>
					<textarea id="memory-body" rows={8} value={form.body} onChange={(e) => set("body", e.target.value)} data-testid="memory-body-input" disabled={busy} />
				</Field>
				<Field label="Subjects" id="memory-subjects" error={shown("subjects")} hint="optional, comma-separated: host names, user@address, inventory devices, services">
					<input id="memory-subjects" value={form.subjects} onChange={(e) => set("subjects", e.target.value)} placeholder="nas, postgres" autoCapitalize="off" autoCorrect="off" spellCheck={false} data-testid="memory-subjects" disabled={busy} />
				</Field>
				{error && (
					<p className="red" role="alert" data-testid="memory-save-error">
						✗ {error}
					</p>
				)}
				<div className="agents-actions">
					<button type="submit" className="btn btn-primary" disabled={busy || !connected || (touched && invalid)} data-testid="memory-save">
						{busy ? "Saving…" : original ? "Save" : "Add"}
					</button>
					<button type="button" className="btn btn-ghost" onClick={() => onDone(original)} disabled={busy}>
						Cancel
					</button>
				</div>
			</form>
		</section>
	);
}
