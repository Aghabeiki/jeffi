/**
 * Settings → System prompt. "Your instructions" (owner-editable, capped, optionally given to sub-agents) on top, then
 * the exact assembled system prompt the server sends right now, per variant (main agent, each sub-agent
 * role), split into collapsible sections, with a copy button. The built-in prompt is read-only.
 */
import type { PromptView } from "@jeffi/shared/protocol";
import { useEffect, useState } from "react";
import { useAppState, useController } from "../../hooks.ts";
import { OfflineNote } from "./SettingsSheet.tsx";
import { LoadState, useSectionLoad } from "./owner-ui.tsx";
import { Pane } from "./Pane.tsx";
import "./settings.css";
import "./prompt.css";
import { nextTabIndex } from "../../lib/focus.ts";
import { copyText } from "../../lib/clipboard.ts";
import { changedRoles, counter, instructionsDirty, normalizeInstructions, ORIGIN_LABEL, openByDefault, variantLabel, type InstructionsSettings } from "./prompt-lib.ts";


export function PromptScreen() {
	const connected = useAppState((s) => s.conn.phase === "connected");
	const loaded = useAppState((s) => s.settingsViews.instructions !== undefined);
	const load = useSectionLoad("instructions", loaded, connected);

	return (
		<Pane testId="prompt-screen" bodyClass="prompt-body">
			<div className="settings-main">
				<OfflineNote connected={connected} stale />
				{!loaded && load.error !== null ? (
					<LoadState what="the system prompt" error={load.error} onRetry={load.retry} />
				) : (
					<>
						<InstructionsSection />
						<AssembledSection />
					</>
				)}
			</div>
		</Pane>
	);
}

function InstructionsSection() {
	const ctl = useController();
	const view = useAppState((s) => s.settingsViews.instructions) as InstructionsSettings | undefined;
	const [text, setText] = useState<string>(view?.values.text ?? "");
	const [roles, setRoles] = useState<Record<string, boolean>>({});
	const [busy, setBusy] = useState(false);
	const [status, setStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
	const [loaded, setLoaded] = useState(view !== undefined);

	// Adopt the server's text once it arrives (and after another client saved, when nothing is being edited here).
	const savedText = view?.values.text;
	const savedAt = view?.values.updatedAt;
	const dirty = instructionsDirty(view, text, roles);
	useEffect(() => {
		if (savedText === undefined) return;
		if (!loaded || !dirty) {
			setText(savedText);
			setRoles({});
			setLoaded(true);
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [savedText, savedAt]);

	const max = view?.meta?.max ?? 8000;
	const count = counter(normalizeInstructions(text).length, max);
	const roleOn = (name: string, saved: boolean) => roles[name] ?? saved;

	const save = async () => {
		setBusy(true);
		setStatus(null);
		const r = await ctl.saveSettings("instructions", view?.revision ?? 0, { values: { text, roles: changedRoles(view?.meta?.roles, roles) } });
		setBusy(false);
		if (r.ok) {
			setRoles({});
			setStatus({ kind: "ok", text: "Saved. Applies from the next message in every conversation." });
		} else setStatus({ kind: "error", text: r.error });
	};

	return (
		<section className="settings-section" aria-labelledby="sec-instr-h" data-testid="instructions-section">
			<div className="settings-section-head">
				<h3 id="sec-instr-h">Your instructions</h3>
				<span className={`prompt-counter ${count.over ? "red" : count.near ? "amber" : "dim"}`} data-testid="instructions-counter" aria-live="polite">
					{count.text}
				</span>
			</div>
			<p className="settings-hint">
				Markdown, added to the system prompt as a labelled owner section after the built-in rules. It cannot loosen the guard or the policy: approvals and
				refusals still apply. Applies from the next message in every conversation, no restart. The agent has no tool to change it; saves are audited.
			</p>
			<textarea
				className="prompt-textarea"
				aria-label="Your instructions"
				data-testid="instructions-text"
				value={text}
				spellCheck={false}
				placeholder={"e.g.\n- Answer in British English.\n- Our change window is Tue/Thu 18:00–20:00 UTC; propose prod changes for then.\n- Prefer journalctl over /var/log files."}
				rows={8}
				onChange={(e) => {
					setText(e.target.value);
					setStatus(null);
				}}
			/>
			{view && (view.meta?.roles.length ?? 0) > 0 && (
				<fieldset className="prompt-roles">
					<legend className="dim">Also give to sub-agents</legend>
					{(view.meta?.roles ?? []).map((r) => (
						<label key={r.name} className="prompt-role">
							<input
								type="checkbox"
								checked={roleOn(r.name, r.enabled)}
								data-testid={`instructions-role-${r.name}`}
								onChange={(e) => {
									setRoles((prev) => ({ ...prev, [r.name]: e.target.checked }));
									setStatus(null);
								}}
							/>
							<span>{r.name}</span>
							{r.source === "custom" && <span className="src-badge">custom</span>}
							{!r.defaultEnabled && <span className="dim small">off by default: works on untrusted web pages</span>}
						</label>
					))}
				</fieldset>
			)}
			<div className="prompt-actions">
				<button type="button" className="btn btn-small btn-primary" disabled={busy || !dirty || count.over} onClick={() => void save()} data-testid="instructions-save">
					{busy ? "Saving…" : "Save"}
				</button>
				<button
					type="button"
					className="btn btn-small btn-ghost"
					disabled={busy || !dirty}
					onClick={() => {
						setText(view?.values.text ?? "");
						setRoles({});
						setStatus(null);
					}}
				>
					Revert
				</button>
				{status && (
					<span className={status.kind === "ok" ? "green small" : "red small"} role={status.kind === "error" ? "alert" : "status"} data-testid="instructions-status">
						{status.kind === "ok" ? "✓ " : "✗ "}
						{status.text}
					</span>
				)}
				{count.over && !status && <span className="red small">Over the limit by {(normalizeInstructions(text).length - max).toLocaleString("en-US")} characters.</span>}
			</div>
		</section>
	);
}

function AssembledSection() {
	const ctl = useController();
	const [variant, setVariant] = useState("main");
	const [view, setView] = useState<PromptView | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);
	const [copied, setCopied] = useState<string | null>(null);
	// Refetch when what feeds the prompt changes: your instructions, hosts, MCP servers.
	const instr = useAppState((s) => `${(s.settingsViews.instructions as InstructionsSettings | undefined)?.values.updatedAt ?? 0}`);
	const hosts = useAppState((s) => s.hosts.map((h) => `${h.name}:${h.tier}`).join(","));
	const mcp = useAppState((s) => s.mcp.map((m) => `${m.name}:${m.status}:${m.instructions ? 1 : 0}`).join(","));
	// Sub-agent roles and runbooks you add or remove (Settings → Sub-agents / Runbooks) change the tabs and sections.
	const library = useAppState((s) => `${(s.settingsViews.instructions as InstructionsSettings | undefined)?.meta?.roles.map((r) => r.name).join(",") ?? ""}|${s.settingsViews.roles?.revision ?? 0}|${s.settingsViews.runbooks?.revision ?? 0}`);
	const connected = useAppState((s) => s.conn.phase === "connected");
	const [tick, setTick] = useState(0);

	useEffect(() => {
		if (!connected) return;
		let live = true;
		setLoading(true);
		void ctl.promptGet(variant).then((r) => {
			if (!live) return;
			setLoading(false);
			if (r.ok) {
				setView(r.view);
				setError(null);
			} else setError(r.error);
		});
		return () => {
			live = false;
		};
	}, [ctl, variant, instr, hosts, mcp, library, connected, tick]);

	const variants = view?.variants ?? [{ id: "main", label: "Main agent", kind: "main" as const }];
	const copy = async (text: string, what: string) => {
		const ok = await copyText(text);
		setCopied(ok ? what : "failed");
		setTimeout(() => setCopied(null), 2000);
	};

	return (
		<section className="settings-section" aria-labelledby="sec-prompt-h" data-testid="assembled-section">
			<div className="settings-section-head">
				<h3 id="sec-prompt-h">Assembled prompt</h3>
				<span className="prompt-head-actions">
					<button type="button" className="btn btn-small btn-ghost" onClick={() => setTick((t) => t + 1)} disabled={loading} aria-label="Refresh the prompt">
						{loading ? "…" : "↻"}
					</button>
					<button type="button" className="btn btn-small" disabled={!view} onClick={() => view && void copy(view.text, "all")} data-testid="prompt-copy">
						{copied === "all" ? "✓ Copied" : copied === "failed" ? "Copy failed" : "Copy all"}
					</button>
				</span>
			</div>
			<p className="settings-hint" data-testid="prompt-readonly-note">
				Read-only: the built-in prompt carries the safety and tool-use rules, so it can't be edited here (the guard enforces the policy in code either way). Add
				your own above.
			</p>
			<div className="prompt-tabs" role="tablist" aria-label="Whose prompt">
				{variants.map((v) => (
					<button
						key={v.id}
						type="button"
						role="tab"
						aria-selected={v.id === variant}
						tabIndex={v.id === variant ? 0 : -1}
						onKeyDown={(e) => {
							const to = nextTabIndex(e.key, variants.findIndex((x) => x.id === variant), variants.length);
							if (to === undefined) return;
							e.preventDefault();
							setVariant(variants[to]!.id);
							(e.currentTarget.parentElement?.children[to] as HTMLElement | undefined)?.focus();
						}}
						className={`prompt-tab ${v.id === variant ? "on" : ""}`}
						onClick={() => setVariant(v.id)}
						data-testid={`prompt-tab-${v.id}`}
					>
						{variantLabel(v)}
					</button>
				))}
			</div>
			{error && <p className="red small" role="alert">✗ {error}</p>}
			{!view ? (
				error === null && <p className="dim settings-loading">Loading…</p>
			) : (
				<div role="tabpanel" data-testid="prompt-view" data-variant={view.variant}>
					<p className="prompt-meta dim">
						{view.sections.length} sections · {view.text.length.toLocaleString("en-US")} characters · {view.tools.length} tools · as of {new Date(view.generatedAt).toLocaleTimeString()}
					</p>
					{view.notes.map((n) => (
						<p key={n} className="prompt-note small">
							{n}
						</p>
					))}
					<ul className="prompt-sections">
						{view.sections.map((s) => (
							<li key={`${view.variant}:${s.key}`}>
								<details className={`prompt-section prompt-origin-${s.origin}`} open={openByDefault(s)} data-testid={`prompt-section-${s.key}`}>
									<summary>
										<span className="prompt-section-label">{s.label}</span>
										<code className="prompt-section-key dim">{s.key}</code>
										<span className={`src-badge prompt-badge-${s.origin}`}>{ORIGIN_LABEL[s.origin]}</span>
										<span className="prompt-section-size dim">{s.text.length.toLocaleString("en-US")}</span>
									</summary>
									<pre className="prompt-pre">{s.text}</pre>
									<button type="button" className="link-btn link-quiet prompt-copy-one" onClick={() => void copy(s.text, s.key)}>
										{copied === s.key ? "✓ copied" : "copy section"}
									</button>
								</details>
							</li>
						))}
					</ul>
					<details className="prompt-section prompt-tools">
						<summary>
							<span className="prompt-section-label">Tools offered</span>
							<span className="prompt-section-size dim">{view.tools.length}</span>
						</summary>
						<p className="prompt-tool-list">
							{view.tools.map((t) => (
								<code key={t}>{t}</code>
							))}
						</p>
					</details>
				</div>
			)}
		</section>
	);
}
