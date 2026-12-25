/**
 * The one Settings dialog. A section menu on the left on a desktop; on a phone the menu fills the screen and a tap opens
 * the section (a back arrow returns). Every opener (`ctl.settingsOpen("models")`, `ctl.settingsOpen("policy")`, the Settings
 * button, tour and Get started links, slash commands) ends in `ctl.settingsOpen(section)`; the section screens are its
 * bodies (they render a `Pane`, this component owns the frame).
 *
 * Accessibility: role=dialog and aria-modal, Tab stays inside, Escape closes (a picker or editor inside takes it first),
 * the menu is a nav with aria-current on the open section, focus returns to the button that opened it.
 */
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { getTextScale, getThemePref, resolveTheme, subscribeTheme, TEXT_SCALE_LABELS, THEME_LABELS } from "../../lib/theme.ts";
import { useAuth } from "../../state/auth.ts";
import { useAppState, useBackLayer, useController, useMediaQuery, useModalKeys } from "../../hooks.ts";
import type { SettingsSectionId } from "../../state/store.ts";
import { AccountScreen } from "./AccountScreen.tsx";
import { AppearanceScreen } from "./AppearanceScreen.tsx";
import { secretsSummary } from "./applet-secrets-lib.ts";
import { AppletSecretsScreen } from "./AppletSecretsScreen.tsx";
import { HaScreen } from "./HaScreen.tsx";
import { HostsScreen } from "./HostsScreen.tsx";
import { HouseholdScreen } from "./HouseholdScreen.tsx";
import { McpScreen } from "./McpScreen.tsx";
import { MemoryScreen } from "./MemoryScreen.tsx";
import { memorySummary } from "./memory-lib.ts";
import { ModelsScreen } from "./ModelsScreen.tsx";
import { ObservabilityScreen } from "./ObservabilityScreen.tsx";
import { OwnerScreen } from "./OwnerScreens.tsx";
import { type InstructionsSettings } from "./prompt-lib.ts";
import { PackagesScreen } from "./PackagesScreen.tsx";
import { type PackagesSettings, packagesSummary } from "./packages-lib.ts";
import { searchSummary } from "./search-lib.ts";
import { PromptScreen } from "./PromptScreen.tsx";
import { RunbooksScreen } from "./RunbooksScreen.tsx";
import { SubagentsScreen } from "./SubagentsScreen.tsx";
import { TerminalScreen } from "./TerminalScreen.tsx";
import { VaultScreen } from "./VaultScreen.tsx";
import { type ObservabilitySettings } from "./observability-lib.ts";
import type { HaView, HouseholdView } from "./ha-household-lib.ts";
import { type RunbooksMeta, type RunbooksValues, type SettingsView } from "@jeffi/shared/protocol";
import "./settings.css";

export interface SectionDef {
	id: SettingsSectionId;
	label: string;
}

export const SETTINGS_GROUPS: { label: string; sections: SectionDef[] }[] = [
	{
		label: "Home",
		sections: [
			{ id: "ha", label: "Home Assistant" },
			{ id: "household", label: "Household" },
		],
	},
	{
		label: "Agent",
		sections: [
			{ id: "general", label: "General" },
			{ id: "models", label: "Models" },
			{ id: "prompt", label: "System prompt" },
			{ id: "memory", label: "Memory" },
			{ id: "agents", label: "Sub-agents" },
			{ id: "runbooks", label: "Runbooks" },
			{ id: "packages", label: "Packages" },
			{ id: "terminal", label: "Terminal" },
		],
	},
	{ label: "Safety", sections: [{ id: "policy", label: "Policy" }] },
	{
		label: "Homelab",
		sections: [
			{ id: "hosts", label: "Hosts" },
			{ id: "mcp", label: "MCP servers" },
			{ id: "vault", label: "Vault" },
			{ id: "applet_secrets", label: "Applet secrets" },
			{ id: "observability", label: "Observability" },
			{ id: "browser", label: "Browser" },
			{ id: "search", label: "Web search" },
			{ id: "notify", label: "Notifications" },
		],
	},
	{
		label: "You",
		sections: [
			{ id: "account", label: "Account" },
			{ id: "appearance", label: "Appearance" },
		],
	},
];

/** What a member may open: neither screen calls an admin RPC. */
const MEMBER_GROUPS = SETTINGS_GROUPS.filter((g) => g.label === "You");
const isMemberSection = (id: SettingsSectionId): boolean => id === "account" || id === "appearance";

const ALL_SECTIONS = SETTINGS_GROUPS.flatMap((g) => g.sections);
export const sectionLabel = (id: SettingsSectionId): string => ALL_SECTIONS.find((s) => s.id === id)?.label ?? id;
export const isSectionId = (v: string | null | undefined): v is SettingsSectionId => ALL_SECTIONS.some((s) => s.id === v);

/** A one-line state for each menu entry (what the sidebar buttons used to show). */
function useSummaries(): Partial<Record<SettingsSectionId, { text: string; tone?: "amber" | "green" }>> {
	const agent = useAppState((s) => s.agent);
	const chatModels = useAppState((s) => s.chatModels);
	const hosts = useAppState((s) => s.hosts.length);
	const mcp = useAppState((s) => s.mcpView?.servers.length ?? s.mcp.length);
	const vault = useAppState((s) => s.vault?.state ?? s.agent?.vault ?? "absent");
	const promptSet = useAppState((s) => ((s.settingsViews.instructions as InstructionsSettings | undefined)?.values.text ?? "").trim() !== "");
	const customRoles = useAppState((s) => (s.settingsViews.instructions as InstructionsSettings | undefined)?.meta?.roles.filter((r) => r.source === "custom").length ?? 0);
	const customRunbooks = useAppState((s) => (s.settingsViews.runbooks as (SettingsView<RunbooksValues> & { meta?: RunbooksMeta }) | undefined)?.meta?.custom.length ?? 0);
	const memoryCounts = useAppState((s) => s.memoryInfo?.counts);
	const search = useAppState((s) => s.settingsViews.search);
	const browser = useAppState((s) => s.settingsViews.browser);
	const notify = useAppState((s) => s.settingsViews.notify);
	const policy = useAppState((s) => s.settingsViews.policy);
	const observability = useAppState((s) => s.settingsViews.observability) as ObservabilitySettings | undefined;
	const packages = useAppState((s) => s.settingsViews.packages) as PackagesSettings | undefined;
	const ha = useAppState((s) => s.settingsViews.ha) as HaView | undefined;
	const household = useAppState((s) => s.settingsViews.household) as HouseholdView | undefined;
	const appletSecrets = useAppState((s) => s.applets.secrets?.list);
	const themePref = useSyncExternalStore(subscribeTheme, getThemePref, getThemePref);
	const textScale = useSyncExternalStore(subscribeTheme, getTextScale, getTextScale);
	const sources = observability?.meta?.sources.filter((x) => x.values !== undefined).length ?? 0;
	return {
		ha: ha?.meta === undefined ? { text: "…" } : { text: ha.meta.connected ? `${ha.meta.entityCount} entities` : ha.values.mode === "off" ? "off" : "disconnected", ...(ha.meta.connected ? { tone: "green" as const } : {}) },
		household: { text: household?.meta === undefined ? "…" : `${household.meta.users.length} people` },
		observability: { text: observability === undefined || observability.meta === undefined ? "…" : sources === 0 ? "off" : `${sources} of 3` },
		appearance: { text: `${THEME_LABELS[themePref === "auto" ? resolveTheme("auto") : themePref]} · ${TEXT_SCALE_LABELS[textScale]}` },
		general: { text: agent?.name ?? "…" },
		models: agent && !agent.modelReady ? { text: "set up", tone: "amber" } : { text: chatModels?.default.name ?? "…" },
		prompt: { text: promptSet ? "+ yours" : "built-in" },
		agents: { text: customRoles > 0 ? `+${customRoles} yours` : "built-in" },
		runbooks: { text: customRunbooks > 0 ? `+${customRunbooks} yours` : "built-in" },
		packages: packagesSummary(packages),
		terminal: { text: "shell" },
		memory: memorySummary(memoryCounts),
		hosts: { text: String(hosts) },
		mcp: { text: String(mcp) },
		vault: { text: vault === "absent" ? "off" : vault, ...(vault === "unlocked" ? { tone: "green" as const } : {}) },
		applet_secrets: secretsSummary(appletSecrets),
		policy: { text: policy === undefined || policy.values === undefined ? "…" : JSON.stringify(policy.values) === JSON.stringify(policy.defaults) ? "defaults" : "yours" },
		search: searchSummary(search),
		browser: { text: browser === undefined || browser.values === undefined ? "…" : (browser.values as { enabled: boolean }).enabled ? "on" : "off" },
		notify: { text: notify === undefined || notify.values === undefined ? "…" : (notify.meta as { pushDevices: number } | undefined)?.pushDevices! > 0 || (notify.values as { outboundUrl?: string }).outboundUrl ? "on" : "off" },
	};
}

function SectionBody({ id }: { id: SettingsSectionId }): ReactNode {
	const isAdmin = useAuth().role === "admin";
	if (!isAdmin && !isMemberSection(id)) return <AccountScreen />;
	switch (id) {
		case "general":
		case "search":
		case "browser":
		case "notify":
		case "policy":
			return <OwnerScreen screen={id} />;
		case "models":
			return <ModelsScreen />;
		case "prompt":
			return <PromptScreen />;
		case "agents":
			return <SubagentsScreen />;
		case "runbooks":
			return <RunbooksScreen />;
		case "packages":
			return <PackagesScreen />;
		case "terminal":
			return <TerminalScreen />;
		case "memory":
			return <MemoryScreen />;
		case "hosts":
			return <HostsScreen />;
		case "mcp":
			return <McpScreen />;
		case "vault":
			return <VaultScreen />;
		case "applet_secrets":
			return <AppletSecretsScreen />;
		case "account":
			return <AccountScreen />;
		case "appearance":
			return <AppearanceScreen />;
		case "observability":
			return <ObservabilityScreen />;
		case "ha":
			return <HaScreen />;
		case "household":
			return <HouseholdScreen />;
	}
}

/** The section a desktop opens on when the Settings button is pressed (the last one used this session). */
let lastSection: SettingsSectionId = "general";

/** `?settings=<section>` opens the dialog on load (Models also reads `&endpoint=` and `&pick=`). */
function useDeepLink(): void {
	const ctl = useController();
	const connected = useAppState((s) => s.conn.everConnected);
	const linked = useRef(false);
	const isAdmin = useAuth().role === "admin";
	useEffect(() => {
		if (!connected || linked.current || typeof location === "undefined") return;
		linked.current = true;
		const want = new URLSearchParams(location.search).get("settings");
		if (isSectionId(want)) ctl.settingsOpen(isAdmin || isMemberSection(want) ? want : "account");
	}, [connected, ctl, isAdmin]);
}

export function SettingsDialogHost() {
	useDeepLink();
	const open = useAppState((s) => s.settings !== undefined);
	return open ? <SettingsDialog /> : null;
}

function SectionBackLayer({ onBack }: { onBack: () => void }) {
	useBackLayer(true, onBack, 40);
	return null;
}

function SettingsDialog() {
	const ctl = useController();
	const section = useAppState((s) => s.settings?.section ?? null);
	const focus = useAppState((s) => s.hostsFocus ?? s.secretFocus);
	const wide = useMediaQuery("(min-width: 760px)");
	const summaries = useSummaries();
	const isAdmin = useAuth().role === "admin";
	const version = useAppState((s) => s.agent?.version);
	const groups = isAdmin ? SETTINGS_GROUPS : MEMBER_GROUPS;
	const boxRef = useRef<HTMLDivElement>(null);
	const close = useCallback(() => ctl.settingsClose(), [ctl]);

	// Track in-settings jumps on a phone (e.g. Packages -> "Log in via terminal" -> Terminal) synchronously so Back returns to Packages first, then menu.
	const trailRef = useRef<SettingsSectionId[]>([]);
	const lastSecRef = useRef<SettingsSectionId | null>(section);
	const poppingSecRef = useRef(false);
	if (wide || section === null) {
		trailRef.current = [];
		poppingSecRef.current = false;
	} else if (lastSecRef.current !== section) {
		if (poppingSecRef.current) poppingSecRef.current = false;
		else if (lastSecRef.current !== null) trailRef.current = [...trailRef.current, lastSecRef.current];
	}
	lastSecRef.current = section;

	const backSection = useCallback(() => {
		const prev = trailRef.current.at(-1) ?? null;
		if (prev !== null) {
			trailRef.current = trailRef.current.slice(0, -1);
			poppingSecRef.current = true;
			ctl.settingsOpen(prev);
		} else {
			ctl.settingsOpen(null);
		}
	}, [ctl]);

	// The menu says how many applet secrets are not set.
	useEffect(() => {
		if (isAdmin) void ctl.applets.readSecrets();
	}, [ctl, isAdmin]);

	useBackLayer(true, close, 30);

	// A desktop shows a section next to the menu: never the bare menu.
	useLayoutEffect(() => {
		if (wide && section === null) ctl.settingsOpen(isAdmin || isMemberSection(lastSection) ? lastSection : "account");
		else if (!isAdmin && section !== null && !isMemberSection(section)) ctl.settingsOpen("account");
	}, [wide, section, ctl, isAdmin]);
	useEffect(() => {
		if (section !== null) lastSection = section;
	}, [section]);

	const detail = !wide && section !== null;

	// Tab stays inside, Escape closes (after an editor inside has seen it), focus goes back to the opener; the section's own focus is set below.
	useModalKeys(boxRef, close, { late: true });

	const mode = wide ? "wide" : detail ? "detail" : "menu";
	const modeRef = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (modeRef.current === mode) return;
		const first = modeRef.current === undefined;
		const fromDetail = modeRef.current === "detail";
		modeRef.current = mode;
		requestAnimationFrame(() => {
			const box = boxRef.current;
			if (!box) return;
			const target = mode === "detail" ? box.querySelector<HTMLElement>("[data-testid=settings-back]") : section !== null && (first || fromDetail) ? box.querySelector<HTMLElement>(`[data-testid=settings-nav-${section}]`) : box.querySelector<HTMLElement>("[data-testid=settings-close]");
			target?.focus();
		});
	}, [mode, section]);

	const title = detail && section !== null ? sectionLabel(section) : "Settings";
	const showMenu = wide || section === null;

	return (
		<div className="overlay settings-overlay" onMouseDown={(e) => e.target === e.currentTarget && close()}>
			<div className="settings-sheet settings-dialog" role="dialog" aria-modal="true" tabIndex={-1} aria-labelledby="settings-dialog-title" ref={boxRef} data-testid="settings-dialog">
				{detail && Array.from({ length: 1 + trailRef.current.length }, (_, i) => <SectionBackLayer key={i} onBack={backSection} />)}
				<header className="settings-head">
					{detail && (
						<button type="button" className="icon-btn settings-back" onClick={backSection} aria-label="Back to settings menu" data-testid="settings-back">
							<span aria-hidden="true">←</span>
						</button>
					)}
					<span className="settings-crumb">
						<h2 id="settings-dialog-title" className="settings-title">
							{title}
						</h2>
						{wide && section !== null && <span className="dim">/ {sectionLabel(section).toLowerCase()}</span>}
					</span>
					<button type="button" className="icon-btn" onClick={close} aria-label="Close settings" data-testid="settings-close">
						<span aria-hidden="true">✕</span>
					</button>
				</header>
				<div className="settings-dialog-main">
					{showMenu && (
						<nav className="settings-menu" aria-label="Settings sections">
							{groups.map((g) => (
								<div className="settings-menu-group" key={g.label} role="group" aria-label={g.label}>
									<h3 className="settings-menu-h" aria-hidden="true">
										{g.label}
									</h3>
									{g.sections.map((sec) => {
										const sum = summaries[sec.id];
										return (
											<button
												type="button"
												key={sec.id}
												className={`settings-menu-item${section === sec.id ? " current" : ""}`}
												aria-current={section === sec.id ? "page" : undefined}
												onClick={() => ctl.settingsOpen(sec.id)}
												data-testid={`settings-nav-${sec.id}`}
												data-tour={`settings-${sec.id}`}
											>
												<span className="settings-menu-label">{sec.label}</span>
												{sum && <span className={`settings-menu-sum ${sum.tone ?? "dim"}`}>{sum.text}</span>}
												{!wide && (
													<span className="dim" aria-hidden="true">
														›
													</span>
												)}
											</button>
										);
									})}
								</div>
							))}
							<p className="settings-menu-foot">
								Jeffi {version} ·{" "}
								<a href="third-party-notices.txt" target="_blank" rel="noreferrer" data-testid="settings-notices">
									Third-party notices
								</a>
							</p>
						</nav>
					)}
					{section !== null && (
						<div className="settings-content">
							<SectionBody key={`${section}:${focus ?? ""}`} id={section} />
						</div>
					)}
				</div>
			</div>
		</div>
	);
}
