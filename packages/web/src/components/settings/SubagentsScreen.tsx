/**
 * Settings → Sub-agents: the roles the main agent can delegate to. Built-in roles are shown read-only (what they can
 * use, whether they can change anything, which model they run on); your own roles are stored by the server and apply from
 * the next delegation, no restart. Add one from scratch, or duplicate a built-in and change it. Giving a custom role
 * a built-in's name replaces that built-in. A role that is already running keeps what it started with.
 */
import { ConfirmButton } from "./ConfirmButton.tsx";
import type { RoleFields, RoleView, RolesMeta, RolesValues, SettingsView } from "@jeffi/shared/protocol";
import { useRef, useState } from "react";
import { useAppState, useController } from "../../hooks.ts";
import { accessHint, accessLabel, COMMON_TOOLS, copyName, emptyRoleForm, modelLabel, parseTools, roleBadge, type RoleErrors, type RoleForm, roleForm, toggleTool, toRole, validateRoleForm } from "./agents-lib.ts";
import { LoadState, useSectionLoad } from "./owner-ui.tsx";
import { Field, SettingsSheet } from "./SettingsSheet.tsx";

type View = { kind: "list" } | { kind: "builtin"; name: string } | { kind: "edit"; name: string } | { kind: "add"; from?: RoleView };

/** What the list screens show: the section's meta (built-ins, customs, limits) with the view's revision. */
type RolesData = RolesMeta & { revision: number };

export function SubagentsScreen() {
	const connected = useAppState((s) => s.conn.phase === "connected");
	const loaded = useAppState((s) => s.settingsViews.roles) as (SettingsView<RolesValues> & { meta?: RolesMeta }) | undefined;
	const roles: RolesData | undefined = loaded === undefined || loaded.meta === undefined ? undefined : { ...(loaded.meta as RolesMeta), revision: loaded.revision };
	const load = useSectionLoad("roles", roles !== undefined, connected);
	const [view, setView] = useState<View>({ kind: "list" });
	const back = () => setView({ kind: "list" });
	const crumb = view.kind === "add" ? "add role" : view.kind === "list" ? "sub-agents" : view.name;

	return (
		<SettingsSheet testId="agents-screen" {...(view.kind === "list" ? {} : { trail: { label: "sub-agents", onClick: back, here: crumb, testId: "agents-back" } })} offline={!connected}>
			{roles === undefined || loaded === undefined ? (
				<LoadState what="the sub-agent roles" error={load.error} onRetry={load.retry} />
			) : view.kind === "list" ? (
				<RoleList roles={roles} onOpen={setView} />
			) : view.kind === "builtin" ? (
				<BuiltinRole role={roles.builtin.find((r) => r.name === view.name)} roles={roles} onDuplicate={(r) => setView({ kind: "add", from: r })} onBack={back} />
			) : view.kind === "edit" ? (
				<RoleEditor key={`edit:${view.name}`} roles={roles} saved={loaded} original={loaded.values.roles.find((r) => r.name === view.name)} onDone={back} />
			) : (
				<RoleEditor key={`add:${view.from?.name ?? ""}`} roles={roles} saved={loaded} {...(view.from ? { from: view.from } : {})} onDone={back} />
			)}
		</SettingsSheet>
	);
}

function RoleRow({ role, onOpen }: { role: RoleView; onOpen: () => void }) {
	const badge = roleBadge(role);
	return (
		<li>
			<button type="button" className="agents-row" onClick={onOpen} data-testid={`role-row-${role.source}-${role.name}`} aria-label={`${role.source === "custom" ? "Edit" : "View"} ${role.name}`}>
				<span className="agents-row-line">
					<span className="agents-row-name">{role.name}</span>
					<span className={`src-badge ${role.access === "read-only" ? "" : "agents-badge-op"}`}>{accessLabel(role.access)}</span>
					{badge && <span className="src-badge">{badge}</span>}
					<span className="agents-row-chev dim" aria-hidden="true">
						›
					</span>
				</span>
				<span className="agents-row-sub dim">{role.description}</span>
			</button>
		</li>
	);
}

function RoleList({ roles, onOpen }: { roles: RolesData; onOpen: (v: View) => void }) {
	return (
		<>
			<section className="settings-section" aria-label="Your roles">
				<div className="settings-section-head">
					<h3>
						Your roles <span className="dim">{roles.custom.length}</span>
					</h3>
					<button type="button" className="btn btn-small btn-primary" onClick={() => onOpen({ kind: "add" })} data-testid="agents-add">
						+ Add role
					</button>
				</div>
				<p className="settings-hint">
					Specialists the main agent can hand a task to (the <code>subagent</code> tool). Stored by Jeffi and available from the next delegation. The agent cannot change
					this list.
				</p>
				{roles.custom.length === 0 ? (
					<p className="settings-empty dim" data-testid="agents-custom-empty">
						No roles of your own yet. Add one, or open a built-in role and duplicate it.
					</p>
				) : (
					<ul className="agents-list" data-testid="agents-custom-list">
						{roles.custom.map((r) => (
							<RoleRow key={r.name} role={r} onOpen={() => onOpen({ kind: "edit", name: r.name })} />
						))}
					</ul>
				)}
			</section>
			<section className="settings-section" aria-label="Built-in roles">
				<div className="settings-section-head">
					<h3>
						Built-in roles <span className="dim">{roles.builtin.length}</span>
					</h3>
				</div>
				<p className="settings-hint">Part of Jeffi, read-only here. A role of yours with the same name replaces the built-in.</p>
				<ul className="agents-list" data-testid="agents-builtin-list">
					{roles.builtin.map((r) => (
						<RoleRow key={r.name} role={r} onOpen={() => onOpen({ kind: "builtin", name: r.name })} />
					))}
				</ul>
			</section>
		</>
	);
}

function BuiltinRole({ role, roles, onDuplicate, onBack }: { role: RoleView | undefined; roles: RolesData; onDuplicate: (r: RoleView) => void; onBack: () => void }) {
	if (role === undefined)
		return (
			<p className="settings-empty dim">
				That role is gone.{" "}
				<button type="button" className="link-btn" onClick={onBack}>
					Back
				</button>
			</p>
		);
	const badge = roleBadge(role);
	return (
		<section className="settings-section" aria-label={`Built-in role ${role.name}`} data-testid="role-builtin">
			<p className="settings-hint">
				Built-in, read-only. {badge && <span className="src-badge">{badge}</span>} Duplicate it to make your own version.
			</p>
			<dl className="agents-meta">
				<dt>Description</dt>
				<dd>{role.description}</dd>
				<dt>Access</dt>
				<dd>
					{accessLabel(role.access)} <span className="dim">— {accessHint(role.access)}</span>
				</dd>
				<dt>Tools</dt>
				<dd>{role.tools.join(", ")}</dd>
				<dt>Model</dt>
				<dd>{modelLabel(role)}</dd>
				<dt>Max steps</dt>
				<dd>{role.maxTurns ?? "no limit"}</dd>
			</dl>
			<div className="field">
				<span className="field-label">Instructions</span>
				<pre className="agents-readonly">{role.instructions}</pre>
			</div>
			<div className="agents-actions" style={{ marginTop: 14 }}>
				<button type="button" className="btn btn-primary" onClick={() => onDuplicate(role)} disabled={roles.custom.length >= roles.limits.maxRoles} data-testid="role-duplicate">
					Duplicate as my own
				</button>
			</div>
		</section>
	);
}

function RoleEditor({ roles, saved, original, from, onDone }: { roles: RolesData; saved: SettingsView<RolesValues>; original?: RoleFields | undefined; from?: RoleView; onDone: () => void }) {
	const ctl = useController();
	const connected = useAppState((s) => s.conn.phase === "connected");
	const loadedRevision = useRef(saved.revision);
	const [form, setForm] = useState<RoleForm>(() => {
		if (original) return roleForm(original);
		if (from) return { ...roleForm(from), name: copyName(from.name, [...saved.values.roles.map((r) => r.name), ...roles.builtin.map((r) => r.name)]) };
		return emptyRoleForm();
	});
	const [touched, setTouched] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const taken = saved.values.roles.filter((r) => r.name !== original?.name).map((r) => r.name);
	const errors: RoleErrors = validateRoleForm(form, taken);
	const invalid = Object.keys(errors).length > 0;
	const set = <K extends keyof RoleForm>(key: K, value: RoleForm[K]) => {
		setForm((f) => ({ ...f, [key]: value }));
		setError(null);
	};
	const selected = new Set(parseTools(form.tools));
	const replacesBuiltin = roles.builtin.some((b) => b.name === form.name.trim());

	const save = async () => {
		setTouched(true);
		if (invalid) return;
		setBusy(true);
		setError(null);
		const role = toRole(form);
		const at = original === undefined ? -1 : saved.values.roles.findIndex((r) => r.name === original.name);
		const next = at === -1 ? [...saved.values.roles, role] : saved.values.roles.map((r, i) => (i === at ? role : r));
		const r = await ctl.saveSettings("roles", loadedRevision.current, { values: { roles: next } });
		setBusy(false);
		if (r.ok) onDone();
		else setError(r.error);
	};
	const remove = async () => {
		if (!original) return;
		setBusy(true);
		const next = saved.values.roles.filter((r) => r.name !== original.name);
		const r = await ctl.saveSettings("roles", saved.revision, { values: { roles: next } });
		setBusy(false);
		if (r.ok) onDone();
		else setError(r.error);
	};
	const shown = (k: keyof RoleForm) => (touched || form[k] !== "" ? errors[k] : undefined);

	return (
		<section className="settings-section" aria-label={original ? `Edit ${original.name}` : "Add a role"} data-testid="role-editor">
			{from && <p className="settings-hint">A copy of the built-in <b>{from.name}</b>. Keep the name to replace the built-in, or give it a new one to add a specialist next to it.</p>}
			<form
				className="agents-form"
				onSubmit={(e) => {
					e.preventDefault();
					if (!busy) void save();
				}}
			>
				<Field label="Name" id="role-name" error={shown("name")} hint="what the main agent calls it, e.g. dba">
					<input id="role-name" value={form.name} onChange={(e) => set("name", e.target.value)} autoCapitalize="off" autoCorrect="off" spellCheck={false} data-testid="role-name" disabled={busy} />
				</Field>
				{replacesBuiltin && <p className="amber small" data-testid="role-replaces">This name is a built-in role: yours replaces it while it exists.</p>}
				<Field label="Description" id="role-description" error={shown("description")} hint="when should the main agent use this role?">
					<input id="role-description" value={form.description} onChange={(e) => set("description", e.target.value)} placeholder="Read-only PostgreSQL checks on database hosts" data-testid="role-description" disabled={busy} maxLength={roles.limits.maxDescription} />
				</Field>
				<Field label="Access" error={undefined} hint={accessHint(form.access)}>
					<div className="agents-choices" role="radiogroup" aria-label="Access">
						{(["read-only", "inherit"] as const).map((a) => (
							<label key={a} className={`agents-choice ${form.access === a ? "on" : ""}`}>
								<input type="radio" name="role-access" value={a} checked={form.access === a} onChange={() => set("access", a)} disabled={busy} data-testid={`role-access-${a}`} />
								{accessLabel(a)}
							</label>
						))}
					</div>
				</Field>
				<Field label="Tools" id="role-tools" error={shown("tools")} hint="names or globs, e.g. mcp__postgres__*; only these exist for the role">
					<textarea id="role-tools" rows={2} value={form.tools} onChange={(e) => set("tools", e.target.value)} autoCapitalize="off" autoCorrect="off" spellCheck={false} data-testid="role-tools" disabled={busy} />
					<div className="agents-chips" aria-label="Common tools">
						{COMMON_TOOLS.map((t) => (
							<button key={t} type="button" className={`agents-chip ${selected.has(t) ? "on" : ""}`} aria-pressed={selected.has(t)} onClick={() => set("tools", toggleTool(form.tools, t))} disabled={busy} data-testid={`role-tool-${t}`}>
								{t}
							</button>
						))}
					</div>
				</Field>
				<div className="agents-pair">
					<Field label="Model" id="role-model" hint={`empty: ${modelLabel({})}`}>
						<input id="role-model" value={form.model} onChange={(e) => set("model", e.target.value)} autoCapitalize="off" autoCorrect="off" spellCheck={false} placeholder="claude-haiku-4-5" data-testid="role-model" disabled={busy} />
					</Field>
					<Field label="Max steps" id="role-turns" error={shown("maxTurns")}>
						<input id="role-turns" value={form.maxTurns} onChange={(e) => set("maxTurns", e.target.value)} inputMode="numeric" placeholder="30" data-testid="role-turns" disabled={busy} />
					</Field>
				</div>
				<Field label="Instructions" id="role-instructions" error={shown("instructions")} hint="given to the role as its instructions">
					<textarea id="role-instructions" className="mono" rows={8} value={form.instructions} onChange={(e) => set("instructions", e.target.value)} spellCheck={false} data-testid="role-instructions" disabled={busy} />
				</Field>
				{error && (
					<p className="red" role="alert" data-testid="role-error">
						✗ {error}
					</p>
				)}
				<div className="agents-actions">
					<button type="submit" className="btn btn-primary" disabled={busy || !connected || (touched && invalid)} data-testid="role-save">
						{busy ? "Saving…" : original ? "Save" : "Add role"}
					</button>
					<button type="button" className="btn btn-ghost" onClick={onDone} disabled={busy}>
						Cancel
					</button>
				</div>
			</form>
			{original && (
				<div className="agents-danger">
					<ConfirmButton
						question={`Delete ${original.name}? New delegations to it are refused; sub-agents running now carry on.`}
						verb="Yes, delete"
						cancelLabel="Keep"
						triggerClassName="btn btn-ghost link-danger"
						className="btn btn-danger"
						disabled={busy || !connected}
						onConfirm={() => void remove()}
						testId="role-delete"
					>
						Delete role
					</ConfirmButton>
				</div>
			)}
		</section>
	);
}
