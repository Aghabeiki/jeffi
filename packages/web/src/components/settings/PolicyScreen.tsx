/**
 * Settings → Policy: what the guard does with each tool call. One form over the `policy` section (built on the view's
 * revision, saved whole, applied at once on the server). The built-in defaults are shown next to every rule the owner
 * changed; hard floors (unattended runs never change anything, the server's own tools, the built-in
 * protected paths) are locked rows. The tools table here is the one place a tool's class is set, MCP tools included.
 */
import { ConfirmButton } from "./ConfirmButton.tsx";
import type { CommandClass, GuardAction, HostTier, Json, PolicyDoc, PolicyMeta, SettingsView } from "@jeffi/shared/protocol";
import { useId, useState } from "react";
import { useAppState, useController } from "../../hooks.ts";
import { Loaded, SaveBar, Section, useDraft, useSaver } from "./owner-ui.tsx";
import {
	ACTIONS, advancedRuleCount, applyPolicyPreset, CLASS_HINTS, type CommandRow, defaultNote, detectPolicyPreset, COMMAND_CLASSES, type OverrideRow, type PolicyDraft, policyDirty, policyDraft, POLICY_PRESETS, policyProblems, policyValues, TIERS,
} from "./policy-lib.ts";
import { Field } from "./SettingsSheet.tsx";
import "./policy.css";

/** The policy view with its optional fields required (the generic settings RPC always sends them for this section). */
type PolicyViewLike = SettingsView<PolicyDoc> & { defaults: PolicyDoc; meta: PolicyMeta };

export function PolicyForm() {
	const view = useAppState((s) => s.settingsViews.policy as PolicyViewLike | undefined);
	return <Loaded section="policy" what="the Policy" view={view}>{(v) => <PolicyBody view={v} />}</Loaded>;
}

function PolicyBody({ view }: { view: PolicyViewLike }) {
	const ctl = useController();
	const saver = useSaver();
	const [d, setD, reset, adopt] = useDraft(view, (v) => policyDraft(v.values), (v, x) => policyDirty(v.values, x));
	const meta = view.meta;
	const locked = new Set(meta.locked.tools.map((t) => t.name));
	const problems = policyProblems(d, meta.limits, locked);
	const dirty = policyDirty(view.values, d);
	const set = (patch: Partial<PolicyDraft>) => setD((x) => ({ ...x, ...patch }));
	const atDefaults = JSON.stringify(view.values) === JSON.stringify(view.defaults);
	const preset = detectPolicyPreset(d);
	const advancedCount = advancedRuleCount(d);
	// A problem inside the advanced rules must not hide in a closed panel; grants problems show in the open section below it.
	const advancedProblem = Object.keys(problems).some((k) => !k.startsWith("grants."));
	return (
		<div className="policy-form">
			<p className="settings-hint">
				Every tool call is sorted into a class (read, write, destructive, dynamic, unknown), then these rules decide: <b>allow</b>, <b>ask</b> you, or <b>deny</b>. Saving applies at once to the next call; nothing restarts. Rows marked 🔒 are built in and cannot be changed.
			</p>

			<Section title="Posture" testId="policy-presets" hint="How much the agent may do before it asks you.">
				<div className="owner-choices" role="radiogroup" aria-label="Posture">
					{POLICY_PRESETS.map((p) => (
						<label key={p.id} className={`owner-choice ${preset === p.id ? "owner-choice-on" : ""}`}>
							<input type="radio" name="policy-preset" checked={preset === p.id} onChange={() => setD((x) => applyPolicyPreset(x, p.id))} data-testid={`policy-preset-${p.id}`} />
							<span className="owner-choice-label">{p.title}</span>
							<span className="dim small">{p.text}</span>
						</label>
					))}
				</div>
				{preset === "custom" && <p className="dim small" data-testid="policy-preset-custom">Custom matrix active in Advanced rules below.</p>}
			</Section>

			<Section title="Standing approvals" testId="policy-grants" hint="“Yes, and don't ask again” ends after this long, or when you have been away from that chat for the idle time, whichever comes first. Never for destructive calls.">
				<div className="owner-pair">
					<Field label="Lasts (minutes)" hint={`Default ${view.defaults.grants.minutes}.`} error={problems["grants.minutes"]} id="policy-grants-minutes">
						<input id="policy-grants-minutes" type="text" inputMode="numeric" value={d.grantsMinutes} onChange={(e) => set({ grantsMinutes: e.target.value })} data-testid="policy-grants-minutes" />
					</Field>
					<Field label="Idle (minutes)" hint={`Default ${view.defaults.grants.idleMinutes}.`} error={problems["grants.idleMinutes"]} id="policy-grants-idle">
						<input id="policy-grants-idle" type="text" inputMode="numeric" value={d.grantsIdleMinutes} onChange={(e) => set({ grantsIdleMinutes: e.target.value })} data-testid="policy-grants-idle" />
					</Field>
				</div>
			</Section>

			<details className="policy-advanced" data-testid="policy-advanced" open={advancedProblem || undefined}>
				<summary>
					Advanced rules
					{(advancedCount > 0 || preset === "custom") && <span className="policy-advanced-count" data-testid="policy-advanced-count">{preset === "custom" ? `${advancedCount} + custom matrix` : advancedCount}</span>}
				</summary>
				<MatrixSection d={d} view={view} set={set} />
				<OverridesSection d={d} set={set} problems={problems} />
				<CommandsSection d={d} set={set} problems={problems} />
				<ToolsSection d={d} view={view} set={set} problems={problems} />
				<Section title="Memory from unattended runs" testId="policy-memory" hint="Notes and incidents written by unattended runs wait for your review. Limits on those writes:">
					<div className="owner-pair">
						{(
							[
								["entryBytes", "Largest entry (bytes)"],
								["hostBytes", "Per host (bytes)"],
								["perRun", "Entries per run"],
								["perHour", "Entries per hour"],
							] as const
						).map(([key, label]) => (
							<Field key={key} label={label} hint={`Default ${view.defaults.memory[key]}.`} error={problems[`memory.${key}`]} id={`policy-memory-${key}`}>
								<input id={`policy-memory-${key}`} type="text" inputMode="numeric" value={d.memory[key]} onChange={(e) => set({ memory: { ...d.memory, [key]: e.target.value } })} data-testid={`policy-memory-${key}`} />
							</Field>
						))}
					</div>
				</Section>

				<PathsSection d={d} view={view} set={set} problems={problems} />

				<Section title="Reset" testId="policy-reset-section">
					<ConfirmButton
						question="Replace every rule with the built-in defaults?"
						verb="Reset"
						triggerClassName="btn btn-ghost"
						className="btn"
						disabled={atDefaults || saver.busy}
						onConfirm={() => {
							const rev = view.revision;
							void saver.run(() => ctl.saveSettings("policy", rev, { reset: true })).then((ok) => ok && adopt(rev));
						}}
						testId="policy-reset"
					>
						Reset to defaults
					</ConfirmButton>
					{atDefaults && <p className="dim small" data-testid="policy-at-defaults">This is the built-in policy.</p>}
				</Section>
			</details>

			<SaveBar
				{...saver}
				problem={Object.values(problems)[0]}
				dirty={dirty}
				onReset={reset}
				onSave={() => {
					const rev = view.revision;
					void saver.run(() => ctl.saveSettings("policy", rev, { values: policyValues(d) as unknown as Json })).then((ok) => ok && adopt(rev));
				}}
			/>
		</div>
	);
}

type Setter = (patch: Partial<PolicyDraft>) => void;

function ActionSelect({ value, onChange, options = ACTIONS, disabled, testId, label, note }: { value: GuardAction; onChange?: (a: GuardAction) => void; options?: readonly GuardAction[]; disabled?: boolean; testId: string; label: string; note?: string }) {
	return (
		<label className={`policy-cell ${note ? "policy-cell-changed" : ""}`}>
			<span className="dim small">{label}</span>
			<select value={value} disabled={disabled} onChange={(e) => onChange?.(e.target.value as GuardAction)} data-testid={testId} aria-label={`${testId.replace(/^policy-cell-/, "").replace(/-/g, " ")}`} className={`policy-action-${value}`}>
				{options.map((a) => (
					<option key={a} value={a}>
						{a}
					</option>
				))}
			</select>
			{note && <span className="policy-cell-note small">{note}</span>}
		</label>
	);
}

function MatrixSection({ d, view, set }: { d: PolicyDraft; view: { defaults: PolicyDoc }; set: Setter }) {
	return (
		<>
			<Section title="When you chat" testId="policy-interactive" hint="Runs you start, and their sub-agents. Per host tier.">
				{COMMAND_CLASSES.map((cls) => (
					<div key={cls} className="policy-row" data-testid={`policy-row-interactive-${cls}`}>
						<div className="policy-row-head">
							<b>{cls}</b> <span className="dim small">{CLASS_HINTS[cls]}</span>
						</div>
						<div className="policy-cells">
							{TIERS.map((tier) => (
								<ActionSelect
									key={tier}
									label={tier}
									value={d.interactive[cls][tier]}
									note={defaultNote(d.interactive[cls][tier], view.defaults.interactive[cls][tier])}
									onChange={(a) => set({ interactive: { ...d.interactive, [cls]: { ...d.interactive[cls], [tier]: a } } })}
									testId={`policy-cell-interactive-${cls}-${tier}`}
								/>
							))}
						</div>
					</div>
				))}
			</Section>
			<Section title="Unattended runs" testId="policy-unattended" hint="Nobody is there to answer, so nothing asks: a call that would change something is refused.">
				<div className="policy-row" data-testid="policy-row-unattended-read">
					<div className="policy-row-head">
						<b>read</b> <span className="dim small">{CLASS_HINTS.read}</span>
					</div>
					<div className="policy-cells">
						{TIERS.map((tier) => (
							<ActionSelect
								key={tier}
								label={tier}
								value={d.unattendedRead[tier]}
								options={["allow", "deny"]}
								note={defaultNote(d.unattendedRead[tier], view.defaults.unattended.read[tier])}
								onChange={(a) => set({ unattendedRead: { ...d.unattendedRead, [tier]: a as "allow" | "deny" } })}
								testId={`policy-cell-unattended-read-${tier}`}
							/>
						))}
					</div>
				</div>
				{(["write", "destructive", "dynamic", "unknown"] as const).map((cls) => (
					<LockedRow key={cls} cls={cls} origin="unattended" why="Unattended runs never change anything." />
				))}
			</Section>
		</>
	);
}

function LockedRow({ cls, origin, why }: { cls: CommandClass; origin: "interactive" | "unattended"; why: string }) {
	return (
		<div className="policy-row policy-locked" data-testid={`policy-row-${origin}-${cls}`}>
			<div className="policy-row-head">
				<span aria-hidden="true">🔒</span> <b>{cls}</b> <span className="dim small">{why}</span>
			</div>
			<div className="policy-cells">
				{TIERS.map((tier) => (
					<ActionSelect key={tier} label={tier} value="deny" options={["deny"]} disabled testId={`policy-cell-${origin}-${cls}-${tier}`} />
				))}
			</div>
		</div>
	);
}

function OverridesSection({ d, set, problems }: { d: PolicyDraft; set: Setter; problems: Record<string, string> }) {
	const update = (i: number, patch: Partial<OverrideRow>) => set({ overrides: d.overrides.map((r, j) => (j === i ? { ...r, ...patch } : r)) });
	return (
		<Section
			title="Per host, tag, tier or address"
			testId="policy-overrides"
			hint="Change one rule for some hosts only (e.g. ask before any write on hosts tagged database). An address or range (10.0.20.0/24, *.lab.example.com) also covers machines reached by user@address, which are otherwise treated like prod. Later rows win."
		>
			{d.overrides.length === 0 && <p className="dim small">None.</p>}
			{d.overrides.map((r, i) => (
				<div key={i} className="policy-card" data-testid={`policy-override-${i}`}>
					<div className="policy-grid3">
						<input type="text" placeholder="host" aria-label="Host" value={r.host} onChange={(e) => update(i, { host: e.target.value })} spellCheck={false} />
						<input type="text" placeholder="tag" aria-label="Tag" value={r.tag} onChange={(e) => update(i, { tag: e.target.value })} spellCheck={false} />
						<select aria-label="Tier" value={r.tier} onChange={(e) => update(i, { tier: e.target.value as HostTier | "" })}>
							<option value="">any tier</option>
							{TIERS.map((t) => (
								<option key={t} value={t}>
									{t}
								</option>
							))}
						</select>
					</div>
					<input type="text" placeholder="address, range or *.domain (optional)" aria-label="Address" value={r.address} onChange={(e) => update(i, { address: e.target.value })} spellCheck={false} data-testid={`policy-override-address-${i}`} />
					<div className="policy-grid3">
						<select aria-label="When" value={r.origin} onChange={(e) => update(i, { origin: e.target.value as OverrideRow["origin"], ...(e.target.value === "unattended" ? { cls: "read", action: r.action === "ask" ? "deny" : r.action } : {}) })}>
							<option value="interactive">chat</option>
							<option value="unattended">unattended</option>
						</select>
						<select aria-label="Class" value={r.cls} onChange={(e) => update(i, { cls: e.target.value as CommandClass })}>
							{(r.origin === "unattended" ? (["read"] as const) : COMMAND_CLASSES).map((c) => (
								<option key={c} value={c}>
									{c}
								</option>
							))}
						</select>
						<select aria-label="Action" value={r.action} onChange={(e) => update(i, { action: e.target.value as GuardAction })}>
							{(r.origin === "unattended" ? (["allow", "deny"] as const) : ACTIONS).map((a) => (
								<option key={a} value={a}>
									{a}
								</option>
							))}
						</select>
					</div>
					{problems[`overrides.${i}`] && <span className="red small" role="alert">{problems[`overrides.${i}`]}</span>}
					<button type="button" className="link-btn link-quiet small" onClick={() => set({ overrides: d.overrides.filter((_, j) => j !== i) })}>
						Remove
					</button>
				</div>
			))}
			<button type="button" className="btn btn-ghost" onClick={() => set({ overrides: [...d.overrides, { host: "", tag: "", tier: "", address: "", origin: "interactive", cls: "write", action: "ask" }] })} data-testid="policy-override-add">
				Add a rule
			</button>
		</Section>
	);
}

function CommandsSection({ d, set, problems }: { d: PolicyDraft; set: Setter; problems: Record<string, string> }) {
	const block = (kind: "allow" | "deny", title: string, hint: string) => {
		const rows = d[kind];
		const update = (i: number, patch: Partial<CommandRow>) => set({ [kind]: rows.map((r, j) => (j === i ? { ...r, ...patch } : r)) });
		return (
			<div className="policy-commands" data-testid={`policy-commands-${kind}`}>
				<h4>{title}</h4>
				<p className="dim small">{hint}</p>
				{rows.map((r, i) => (
					<div key={i} className="policy-card">
						<input type="text" aria-label={`${kind} pattern ${i + 1}`} placeholder="systemctl restart nginx" value={r.words} onChange={(e) => update(i, { words: e.target.value })} spellCheck={false} data-testid={`policy-${kind}-${i}`} />
						<details>
							<summary className="small">Only on some hosts{r.hosts || r.tags || r.tiers.length ? " (limited)" : ""}</summary>
							<div className="policy-grid2">
								<input type="text" aria-label="Hosts" placeholder="hosts, comma separated" value={r.hosts} onChange={(e) => update(i, { hosts: e.target.value })} spellCheck={false} />
								<input type="text" aria-label="Tags" placeholder="tags, comma separated" value={r.tags} onChange={(e) => update(i, { tags: e.target.value })} spellCheck={false} />
							</div>
							<div className="policy-tiers">
								{TIERS.map((t) => (
									<label key={t} className="owner-check">
										<input type="checkbox" checked={r.tiers.includes(t)} onChange={(e) => update(i, { tiers: e.target.checked ? [...r.tiers, t] : r.tiers.filter((x) => x !== t) })} />
										<span>{t}</span>
									</label>
								))}
							</div>
						</details>
						{problems[`${kind}.${i}`] && <span className="red small" role="alert">{problems[`${kind}.${i}`]}</span>}
						<button type="button" className="link-btn link-quiet small" onClick={() => set({ [kind]: rows.filter((_, j) => j !== i) })}>
							Remove
						</button>
					</div>
				))}
				<button type="button" className="btn btn-ghost" onClick={() => set({ [kind]: [...rows, { words: "", hosts: "", tags: "", tiers: [] }] })} data-testid={`policy-${kind}-add`}>
					Add
				</button>
			</div>
		);
	};
	return (
		<Section title="Commands" testId="policy-commands" hint="Exact commands, matched word by word after sudo, env, timeout and the like are removed. * is one word (or part of one), ** any number of words. The program name is always literal.">
			{block("allow", "Always allow (chat only)", "Runs without asking. Never for unattended runs, protected or secret paths, or arguments that are not literal.")}
			{block("deny", "Always deny", "Refused everywhere, even if another rule allows it.")}
		</Section>
	);
}

function ToolsSection({ d, view, set, problems }: { d: PolicyDraft; view: PolicyViewLike; set: Setter; problems: Record<string, string> }) {
	const mcpTools = view.meta.mcpTools;
	const listId = useId();
	const [adding, setAdding] = useState("");
	const named = new Set(d.tools.map((t) => t.name));
	const unset = mcpTools.filter((t) => !named.has(t.name));
	const update = (i: number, cls: CommandClass) => set({ tools: d.tools.map((t, j) => (j === i ? { ...t, cls } : t)) });
	const add = (name: string, cls: CommandClass) => {
		if (name.trim() === "") return;
		set({ tools: [...d.tools, { name: name.trim(), cls }] });
	};
	return (
		<Section title="Tools" testId="policy-tools" hint="The class of tools the guard does not look inside: MCP tools and others. This is the only place a tool's class is set. A tool without one asks you and is refused in unattended runs. Label a tool read only if its server talks to nothing outside your control.">
			{d.tools.map((t, i) => {
				const mcp = mcpTools.find((m) => m.name === t.name);
				return (
					<div key={`${t.name}-${i}`} className="policy-tool" data-testid={`policy-tool-row-${t.name}`}>
						<code className="policy-tool-name">{t.name}</code>
						<select value={t.cls} aria-label={`Class of ${t.name}`} onChange={(e) => update(i, e.target.value as CommandClass)} data-testid={`policy-tool-class-${t.name}`}>
							{COMMAND_CLASSES.map((c) => (
								<option key={c} value={c}>
									{c}
								</option>
							))}
						</select>
						<button type="button" className="link-btn link-quiet small" onClick={() => set({ tools: d.tools.filter((_, j) => j !== i) })} aria-label={`Remove ${t.name}`}>
							Remove
						</button>
						{mcp?.floor && <span className="amber small policy-tool-note">Its server marks it destructive: never milder than {mcp.floor}.</span>}
						{problems[`tools.${i}`] && <span className="red small policy-tool-note" role="alert">{problems[`tools.${i}`]}</span>}
					</div>
				);
			})}
			{unset.length > 0 && (
				<div className="policy-unset" data-testid="policy-tools-unset">
					<h4>MCP tools without a class</h4>
					{unset.map((t) => (
						<div key={t.name} className="policy-tool">
							<code className="policy-tool-name" title={t.description}>
								{t.name}
							</code>
							<select
								value=""
								aria-label={`Class of ${t.name}`}
								onChange={(e) => e.target.value && add(t.name, e.target.value as CommandClass)}
								data-testid={`policy-tool-class-${t.name}`}
							>
								<option value="">not set (asks)</option>
								{COMMAND_CLASSES.filter((c) => !t.floor || c === "destructive").map((c) => (
									<option key={c} value={c}>
										{c}
										{c === t.suggested ? " (suggested)" : ""}
									</option>
								))}
							</select>
						</div>
					))}
				</div>
			)}
			<div className="policy-add">
				<input type="text" list={listId} placeholder="tool name or pattern, e.g. mcp__github__*" aria-label="Tool name or pattern" value={adding} onChange={(e) => setAdding(e.target.value)} spellCheck={false} data-testid="policy-tool-add-name" />
				<datalist id={listId}>
					{mcpTools.map((t) => (
						<option key={t.name} value={t.name} />
					))}
				</datalist>
				<button
					type="button"
					className="btn btn-ghost"
					disabled={adding.trim() === "" || named.has(adding.trim())}
					onClick={() => {
						add(adding, mcpTools.find((m) => m.name === adding.trim())?.suggested ?? "write");
						setAdding("");
					}}
					data-testid="policy-tool-add"
				>
					Add
				</button>
			</div>
			<details className="policy-locked-list" data-testid="policy-tools-locked">
				<summary className="small">🔒 Built-in tools ({view.meta.locked.tools.length}): their class is part of Jeffi</summary>
				{view.meta.locked.tools.map((t) => (
					<div key={t.name} className="policy-tool policy-locked" data-testid={`policy-locked-tool-${t.name}`}>
						<code className="policy-tool-name">{t.name}</code>
						<select value={t.class} disabled aria-label={`Class of ${t.name} (locked)`}>
							<option value={t.class}>{t.class === "guard" ? "decided per call" : t.class}</option>
						</select>
					</div>
				))}
			</details>
		</Section>
	);
}

function PathsSection({ d, view, set, problems }: { d: PolicyDraft; view: PolicyViewLike; set: Setter; problems: Record<string, string> }) {
	const update = (i: number, patch: Partial<{ path: string; readForbidden: boolean }>) => set({ paths: d.paths.map((p, j) => (j === i ? { ...p, ...patch } : p)) });
	return (
		<Section title="Protected paths" testId="policy-paths" hint="The agent never changes these on any host (and, when marked, never reads them). You can add paths; the built-in ones always stay.">
			{d.paths.map((p, i) => (
				<div key={i} className="policy-card" data-testid={`policy-path-${i}`}>
					<input type="text" aria-label={`Protected path ${i + 1}`} placeholder="/srv/secrets" value={p.path} onChange={(e) => update(i, { path: e.target.value })} spellCheck={false} data-testid={`policy-path-input-${i}`} />
					<label className="owner-check">
						<input type="checkbox" checked={p.readForbidden} onChange={(e) => update(i, { readForbidden: e.target.checked })} />
						<span>Also never read it</span>
					</label>
					{problems[`paths.${i}`] && <span className="red small" role="alert">{problems[`paths.${i}`]}</span>}
					<button type="button" className="link-btn link-quiet small" onClick={() => set({ paths: d.paths.filter((_, j) => j !== i) })}>
						Remove
					</button>
				</div>
			))}
			<button type="button" className="btn btn-ghost" onClick={() => set({ paths: [...d.paths, { path: "", readForbidden: true }] })} data-testid="policy-path-add">
				Add a path
			</button>
			<details className="policy-locked-list" data-testid="policy-paths-locked">
				<summary className="small">🔒 Built-in ({view.meta.locked.paths.length}): the agent's database, secrets, SSH keys, vault data, audit log</summary>
				{view.meta.locked.paths.map((p) => (
					<div key={p.path} className="policy-locked policy-path-locked">
						<code>{p.path}</code>
						<span className="dim small">
							{p.label} · {p.readForbidden ? "never read or changed" : "never changed"}
						</span>
					</div>
				))}
			</details>
		</Section>
	);
}
