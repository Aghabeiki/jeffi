/** The pages of the Settings dialog: their menu groups and names. */
import type { SettingsSectionId } from "../../state/store.ts";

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
			{ id: "voice", label: "Voice" },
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

const ALL_SECTIONS = SETTINGS_GROUPS.flatMap((g) => g.sections);
export const sectionLabel = (id: SettingsSectionId): string => ALL_SECTIONS.find((s) => s.id === id)?.label ?? id;
export const isSectionId = (v: string | null | undefined): v is SettingsSectionId => ALL_SECTIONS.some((s) => s.id === v);
