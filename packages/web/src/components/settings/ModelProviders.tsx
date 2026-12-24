/** Settings → Models, "Providers": built-in providers with their keys. */
import { useEffect, useId, useRef, useState } from "react";
import type { ModelsView } from "@jeffi/shared/protocol";
import { useController } from "../../hooks.ts";
import {
	errorKind,
	keySourceLabel,
	maskedKey,
} from "./models-lib.ts";
import { SourceBadge, TestResult, useTest } from "./ModelShared.tsx";
import { Section } from "./owner-ui.tsx";

// ------------------------------------------------------------------ providers

export function ProvidersSection({ view }: { view: ModelsView }) {
	const [adding, setAdding] = useState<{ id: string; label: string } | "menu" | null>(null);
	return (
		<Section
			id="sec-providers"
			title="Providers"
			hint="Built-in providers that take an API key. A key saved here overrides the environment variable."
			action={
				view.addable.length > 0 && adding === null ? (
					<button type="button" className="btn btn-small btn-primary" onClick={() => setAdding("menu")} data-testid="add-provider">
						+ Add key
					</button>
				) : undefined
			}
		>
			{adding === "menu" && <ProviderMenu addable={view.addable} onPick={(p) => setAdding(p)} onCancel={() => setAdding(null)} />}
			{adding !== null && adding !== "menu" && (
				<div className="prov prov-new">
					<KeyEditor provider={adding.id} label={adding.label} onDone={() => setAdding(null)} isNew />
				</div>
			)}
			{view.providers.length === 0 && adding === null ? (
				<p className="settings-empty dim">No provider has a key yet. Add one, or set its environment variable for Jeffi.</p>
			) : (
				<ul className="provs">
					{view.providers.map((p) => (
						<ProviderRowView key={p.id} row={p} />
					))}
					{view.devFaux && (
						<li className="prov">
							<div className="prov-line">
								<span className="prov-name">faux</span>
								<span className="dim">scripted dev model (AGENT_DEV_FAUX=1)</span>
							</div>
						</li>
					)}
				</ul>
			)}
		</Section>
	);
}

function ProviderMenu({ addable, onPick, onCancel }: { addable: ModelsView["addable"]; onPick: (p: ModelsView["addable"][number]) => void; onCancel: () => void }) {
	const [q, setQ] = useState("");
	const [active, setActive] = useState(0);
	const listId = useId();
	const list = addable.filter((a) => `${a.id} ${a.label}`.toLowerCase().includes(q.toLowerCase().trim()));
	return (
		<div className="picker picker-providers">
			<input
				autoFocus
				className="picker-input"
				role="combobox"
				aria-expanded="true"
				aria-controls={listId}
				aria-activedescendant={list[active] ? `${listId}-${active}` : undefined}
				aria-label="Provider to add"
				placeholder={`Filter ${addable.length} providers…`}
				value={q}
				onChange={(e) => {
					setQ(e.target.value);
					setActive(0);
				}}
				onKeyDown={(e) => {
					if (e.key === "ArrowDown") (e.preventDefault(), setActive((a) => Math.min(list.length - 1, a + 1)));
					else if (e.key === "ArrowUp") (e.preventDefault(), setActive((a) => Math.max(0, a - 1)));
					else if (e.key === "Enter" && list[active]) (e.preventDefault(), onPick(list[active]!));
					else if (e.key === "Escape") (e.preventDefault(), e.nativeEvent.preventDefault(), onCancel());
				}}
			/>
			<div className="picker-list picker-list-short" role="listbox" id={listId} aria-label="Providers">
				{list.map((a, i) => (
					<div
						key={a.id}
						id={`${listId}-${i}`}
						role="option"
						aria-selected={i === active}
						className={`picker-option ${i === active ? "active" : ""}`}
						onMouseDown={(e) => e.preventDefault()}
						onMouseEnter={() => setActive(i)}
						onClick={() => onPick(a)}
					>
						<span className="picker-id">{a.label}</span>
						<span className="picker-meta dim">{a.id}</span>
					</div>
				))}
				{list.length === 0 && <div className="picker-empty dim">No provider matches. For anything OpenAI-compatible, add a custom endpoint.</div>}
			</div>
			<div className="picker-foot dim">
				<span>↑↓ move · enter pick · esc close</span>
				<button type="button" className="link-btn" onClick={onCancel}>
					Cancel
				</button>
			</div>
		</div>
	);
}

function ProviderRowView({ row }: { row: ModelsView["providers"][number] }) {
	const ctl = useController();
	const [editing, setEditing] = useState(false);
	const [test, runTest] = useTest();
	const [error, setError] = useState<string | null>(null);
	const remove = async () => {
		setError(null);
		const r = await ctl.setModelKey(row.id, null);
		if (!r.ok) setError(errorKind(r.error).text);
	};
	return (
		<li className="prov" data-testid={`provider-${row.id}`}>
			<div className="prov-line">
				<span className="prov-name">{row.label}</span>
				<code className="prov-key">{maskedKey(row.key)}</code>
				<SourceBadge source={row.key.source} label={keySourceLabel(row.key)} />
				<span className="dim prov-count hide-narrow">
					{row.models} model{row.models === 1 ? "" : "s"}
				</span>
				<span className="prov-actions">
					<button type="button" className="link-btn" disabled={test === "busy"} onClick={() => void runTest(row.id)}>
						Test
					</button>
					<button type="button" className="link-btn" aria-expanded={editing} onClick={() => setEditing((e) => !e)}>
						{row.key.source === "saved" ? "Replace" : "Save a key"}
					</button>
					{row.key.source === "saved" && (
						<button type="button" className="link-btn link-danger" onClick={() => void remove()} title="Remove the saved key">
							Remove
						</button>
					)}
				</span>
			</div>
			{(test !== undefined || error) && (
				<div className="prov-sub">
					<TestResult result={test} />
					{error && (
						<span className="red" role="alert">
							{error}
						</span>
					)}
				</div>
			)}
			{editing && <KeyEditor provider={row.id} label={row.label} onDone={() => setEditing(false)} />}
		</li>
	);
}

/** Password field for a built-in provider key: sent once, cleared at once, never shown again. */
function KeyEditor({ provider, label, onDone, isNew }: { provider: string; label: string; onDone: () => void; isNew?: boolean }) {
	const ctl = useController();
	const [key, setKey] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const ref = useRef<HTMLInputElement>(null);
	useEffect(() => ref.current?.focus(), []);
	useEffect(() => () => setKey(""), []);
	const save = async () => {
		if (!key.trim() || busy) return;
		const secret = key.trim();
		setKey("");
		setBusy(true);
		setError(null);
		const r = await ctl.setModelKey(provider, secret);
		setBusy(false);
		if (r.ok) onDone();
		else {
			setError(errorKind(r.error).text);
			ref.current?.focus();
		}
	};
	return (
		<form
			className="key-editor"
			onSubmit={(e) => {
				e.preventDefault();
				void save();
			}}
			onKeyDown={(e) => e.key === "Escape" && (e.preventDefault(), e.nativeEvent.preventDefault(), onDone())}
		>
			{isNew && <span className="prov-name">{label}</span>}
			<input
				ref={ref}
				type="password"
				autoComplete="off"
				spellCheck={false}
				value={key}
				onChange={(e) => setKey(e.target.value)}
				placeholder={`${label} API key`}
				aria-label={`${label} API key`}
				disabled={busy}
				data-testid={`key-input-${provider}`}
			/>
			<button type="submit" className="link-btn" disabled={busy || !key.trim()}>
				{busy ? "Saving…" : "Save"}
			</button>
			<button type="button" className="link-btn link-quiet" onClick={onDone} disabled={busy}>
				Cancel
			</button>
			<span className="key-editor-note dim">
				Stored in Jeffi's settings database (0600), never shown again.
			</span>
			{error && (
				<span className="red key-editor-error" role="alert">
					{error}
				</span>
			)}
		</form>
	);
}
