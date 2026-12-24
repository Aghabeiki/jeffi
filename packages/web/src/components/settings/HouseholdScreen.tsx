/**
 * Settings → Household: the people of the home. Each row shows who they are and what they may do: role, rooms (members and
 * restricted people), locks and automations, the phone that gets notifications, and whether the account is switched off.
 * The sole active admin can be neither disabled nor demoted. One Save sends the changed rows and the default rooms.
 */
import type { HaAreaSummary, HouseholdUserRecord, UserRole } from "@jeffi/shared/protocol";
import { useAppState, useController } from "../../hooks.ts";
import { useAuth } from "../../state/auth.ts";
import { type HaView, householdDirty, householdDraft, householdProblem, householdValues, HOUSEHOLD_DOMAINS, type HouseholdView, isSoleAdmin, patchUserDraft, roomsHint, toggleIn, type UserDraft, userOf } from "./ha-household-lib.ts";
import { LoadState, SaveBar, Section, useDraft, useSaver, useSectionLoad } from "./owner-ui.tsx";
import { SettingsSheet } from "./SettingsSheet.tsx";
import "./agents.css";
import "./owner.css";

const ROLES: UserRole[] = ["admin", "member", "restricted"];

export function HouseholdScreen() {
	const connected = useAppState((s) => s.conn.phase === "connected");
	const view = useAppState((s) => s.settingsViews.household) as HouseholdView | undefined;
	const ha = useAppState((s) => s.settingsViews.ha) as HaView | undefined;
	const load = useSectionLoad("household", view?.meta !== undefined, connected);
	// The phones to notify come from the Home Assistant section; without it the picker just offers "no phone".
	useSectionLoad("ha", ha !== undefined, connected);
	return (
		<SettingsSheet testId="household-screen" offline={!connected}>
			{view === undefined || view.meta === undefined ? <LoadState what="the household" error={load.error} onRetry={load.retry} /> : <HouseholdBody view={view} notifyServices={ha?.meta?.mobileNotifyServices ?? []} />}
		</SettingsSheet>
	);
}

function AreaChips({ areas, selected, onToggle, label, testId }: { areas: HaAreaSummary[]; selected: string[]; onToggle: (id: string) => void; label: string; testId: string }) {
	if (areas.length === 0) return <p className="dim small">No rooms known yet: connect Home Assistant first.</p>;
	return (
		<div className="agents-chips household-chips" role="group" aria-label={label} data-testid={testId}>
			{areas.map((a) => (
				<button key={a.id} type="button" className={`agents-chip${selected.includes(a.id) ? " on" : ""}`} aria-pressed={selected.includes(a.id)} onClick={() => onToggle(a.id)} data-testid={`${testId}-${a.id}`}>
					{a.name}
				</button>
			))}
		</div>
	);
}

function UserRow({ u, d, sole, self, areas, notifyServices, onChange }: { u: HouseholdUserRecord; d: UserDraft; sole: boolean; self: boolean; areas: HaAreaSummary[]; notifyServices: string[]; onChange: (p: Partial<UserDraft>) => void }) {
	const t = `household-user-${u.username}`;
	// Demoting or disabling yourself signs you out at once: not something one mis-tap should do.
	const locked = sole || self;
	const targets = d.notifyTarget !== "" && !notifyServices.includes(d.notifyTarget) ? [d.notifyTarget, ...notifyServices] : notifyServices;
	return (
		<div className="settings-section" data-testid={t}>
			<div className="household-user-head">
				<span className="household-user-name">{u.displayName || u.username}</span>
				<span className="dim small">@{u.username}</span>
				{u.haUserId && (
					<span className="src-badge" data-testid={`${t}-ha`}>
						HA
					</span>
				)}
			</div>
			<div className="owner-actions household-role-row">
				<label>
					<span className="dim small">Role </span>
					<select value={d.role} disabled={locked} onChange={(e) => onChange({ role: e.target.value as UserRole })} aria-label={`Role of ${u.username}`} data-testid={`${t}-role`}>
						{ROLES.map((r) => (
							<option key={r} value={r}>
								{r}
							</option>
						))}
					</select>
				</label>
				<label className="owner-check">
					<input type="checkbox" checked={d.disabled} disabled={locked} onChange={(e) => onChange({ disabled: e.target.checked })} data-testid={`${t}-disabled`} /> Disabled
				</label>
			</div>
			{self ? (
				<p className="dim small" data-testid={`${t}-self`}>
					Your account: you can't demote or disable yourself here.
				</p>
			) : (
				sole && <p className="dim small">The only active admin: cannot be disabled or demoted.</p>
			)}
			{d.role !== "admin" && (
				<>
					<AreaChips areas={areas} selected={d.allowedAreas} onToggle={(id) => onChange({ allowedAreas: toggleIn(d.allowedAreas, id) })} label={`Rooms ${u.username} may control`} testId={`${t}-areas`} />
					<p className={`small ${d.role === "restricted" && d.allowedAreas.length === 0 ? "amber" : "dim"}`} data-testid={`${t}-areas-hint`}>
						{roomsHint(d.role)}
					</p>
					<div className="agents-chips household-chips" role="group" aria-label={`Domains ${u.username} may control`} data-testid={`${t}-domains`}>
						{HOUSEHOLD_DOMAINS.map((dom) => (
							<button key={dom} type="button" className={`agents-chip${d.allowedDomains.includes(dom) ? " on" : ""}`} aria-pressed={d.allowedDomains.includes(dom)} onClick={() => onChange({ allowedDomains: toggleIn(d.allowedDomains, dom) })} data-testid={`${t}-domains-${dom}`}>
								{dom}
							</button>
						))}
					</div>
					<p className="dim small">All non-security domains allowed when none selected.</p>
					<label className="owner-check">
						<input type="checkbox" checked={d.canLocks} onChange={(e) => onChange({ canLocks: e.target.checked })} data-testid={`${t}-locks`} /> May operate locks
					</label>
					<label className="owner-check">
						<input type="checkbox" checked={d.canAutomations} onChange={(e) => onChange({ canAutomations: e.target.checked })} data-testid={`${t}-automations`} /> May change automations
					</label>
				</>
			)}
			<label className="household-notify">
				<span className="dim small">Notify on</span>
				<select value={d.notifyTarget} onChange={(e) => onChange({ notifyTarget: e.target.value })} aria-label={`Notification target of ${u.username}`} data-testid={`${t}-notify`}>
					<option value="">no phone</option>
					{targets.map((n) => (
						<option key={n} value={n}>
							{n}
						</option>
					))}
				</select>
			</label>
		</div>
	);
}

function HouseholdBody({ view, notifyServices }: { view: HouseholdView; notifyServices: string[] }) {
	const ctl = useController();
	const saver = useSaver();
	const [d, setD, reset, adopt] = useDraft(view, householdDraft, householdDirty);
	const dirty = householdDirty(view, d);
	const problem = householdProblem(view, d);
	const areas = view.meta?.areas ?? [];
	const me = useAuth().user?.userId;
	return (
		<>
			<p className="settings-hint">People sign in through Home Assistant and appear here. Admins can do everything; members control every room unless you pick some; restricted people only the rooms and things you allow.</p>
			{(view.meta?.users ?? []).map((u) => (
				<UserRow key={u.userId} u={u} d={userOf(view, d, u.userId)!} sole={isSoleAdmin(view, d, u.userId)} self={me !== undefined && me === u.userId} areas={areas} notifyServices={notifyServices} onChange={(p) => setD((x) => patchUserDraft(view, x, u.userId, p))} />
			))}
			<Section title="Default rooms for new members" hint="A new Home Assistant person starts able to control these rooms." testId="household-defaults">
				<AreaChips areas={areas} selected={d.defaultMemberAreas} onToggle={(id) => setD((x) => ({ ...x, defaultMemberAreas: toggleIn(x.defaultMemberAreas, id) }))} label="Default rooms for new members" testId="household-default-areas" />
			</Section>
			<SaveBar
				{...saver}
				problem={problem}
				dirty={dirty}
				onReset={reset}
				onSave={() => {
					const rev = view.revision;
					void saver.run(() => ctl.saveSettings("household", rev, { values: householdValues(view, d) })).then((ok) => ok && adopt(rev));
				}}
			/>
		</>
	);
}
