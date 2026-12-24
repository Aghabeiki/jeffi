/** Pure helpers for Settings → Sub-agents and Settings → Runbooks (unit-tested in agents.test.ts). */
import type { RoleFields, RoleView, RunbookView } from "@jeffi/shared/protocol";
import { formatBytes } from "../../lib/format.ts";

export const ROLE_NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;
export const RUNBOOK_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const MAX_RUNBOOK_BYTES = 256 * 1024;

/** Tools a role is commonly given (the chips under the tools field). Globs such as `mcp__grafana__*` are typed. */
export const COMMON_TOOLS: readonly string[] = ["bash", "read", "write", "edit", "ls", "hosts", "memory_search", "memory_save", "skill_read", "incident_record", "mcp__web_access__web_search", "mcp__web_access__fetch_content", "browser", "vault_list"];

export interface RoleForm {
	name: string;
	description: string;
	model: string;
	tools: string;
	maxTurns: string;
	access: "read-only" | "inherit";
	instructions: string;
}

export const emptyRoleForm = (): RoleForm => ({ name: "", description: "", model: "", tools: "bash, read", maxTurns: "", access: "read-only", instructions: "" });

export function roleForm(role: RoleFields): RoleForm {
	return {
		name: role.name,
		description: role.description,
		model: role.model ?? "",
		tools: role.tools.join(", "),
		maxTurns: role.maxTurns === undefined ? "" : String(role.maxTurns),
		access: role.access,
		instructions: role.instructions,
	};
}

/** Tool names or globs from a free-text field: commas, spaces and new lines separate them; duplicates drop. */
export function parseTools(text: string): string[] {
	return [...new Set(text.split(/[\s,]+/).map((t) => t.trim()).filter((t) => t !== ""))];
}

/** Adds or removes one tool in the tools field text. */
export function toggleTool(text: string, tool: string): string {
	const list = parseTools(text);
	return (list.includes(tool) ? list.filter((t) => t !== tool) : [...list, tool]).join(", ");
}

export type RoleErrors = Partial<Record<keyof RoleForm, string>>;

/** Same rules as the server (src/agents/roles.ts `checkRole`), so most mistakes show before the round trip. */
export function validateRoleForm(form: RoleForm, taken: readonly string[]): RoleErrors {
	const errors: RoleErrors = {};
	const name = form.name.trim();
	if (!ROLE_NAME.test(name)) errors.name = "lowercase letters, digits and dashes, at most 41";
	else if (taken.includes(name)) errors.name = "you already have a role with this name";
	if (form.description.trim() === "") errors.description = "required: tells the main agent when to use this role";
	const tools = parseTools(form.tools);
	if (tools.length === 0) errors.tools = "at least one tool";
	else if (tools.some((t) => !/^[A-Za-z0-9_*?.:-]+$/.test(t))) errors.tools = "tool names or globs only (letters, digits, _ - . : * ?)";
	const turns = form.maxTurns.trim();
	if (turns !== "" && !(/^\d+$/.test(turns) && Number(turns) >= 1 && Number(turns) <= 1000)) errors.maxTurns = "a whole number from 1 to 1000, or empty";
	if (form.instructions.length > 32_000) errors.instructions = "at most 32,000 characters";
	return errors;
}

export function toRole(form: RoleForm): RoleFields {
	const turns = form.maxTurns.trim();
	return {
		name: form.name.trim(),
		description: form.description.trim(),
		tools: parseTools(form.tools),
		access: form.access,
		instructions: form.instructions,
		...(form.model.trim() === "" ? {} : { model: form.model.trim() }),
		...(turns === "" ? {} : { maxTurns: Number(turns) }),
	};
}

/** A free name for a copy: `investigator-custom`, then `investigator-custom-2`, ... */
export function copyName(base: string, taken: readonly string[]): string {
	const first = `${base}-custom`;
	if (!taken.includes(first)) return first.slice(0, 41);
	for (let i = 2; ; i++) {
		const name = `${base.slice(0, 41 - String(i).length - 8)}-custom-${i}`;
		if (!taken.includes(name)) return name;
	}
}

export function accessLabel(access: "read-only" | "inherit"): string {
	return access === "read-only" ? "read-only" : "operator";
}

export function accessHint(access: "read-only" | "inherit"): string {
	return access === "read-only" ? "Every call that would change something is refused. It cannot ask you." : "Acts with the chat's authority: changes ask you for approval, naming the role.";
}

/** Where the model comes from, for display. */
export function modelLabel(role: Pick<RoleFields, "model">): string {
	return role.model === undefined ? "Same as the chat" : role.model;
}

export function roleBadge(role: RoleView): string | undefined {
	if (role.source === "custom") return role.overrides ? "replaces built-in" : "custom";
	if (role.replaced) return "replaced by yours";
	if (role.available === false) return "off: browser not set up";
	return undefined;
}

export interface RunbookForm {
	name: string;
	description: string;
	body: string;
}

export const emptyRunbookForm = (): RunbookForm => ({ name: "", description: "", body: "" });

export const byteLength = (text: string): number => new TextEncoder().encode(text).length;

export type RunbookErrors = Partial<Record<keyof RunbookForm, string>>;

/** Same rules as SKILL.md had, plus the cap (server: src/memory/skills.ts `checkRunbook`). */
export function validateRunbookForm(form: RunbookForm, taken: readonly string[]): RunbookErrors {
	const errors: RunbookErrors = {};
	const name = form.name.trim();
	if (!RUNBOOK_NAME.test(name)) errors.name = "lowercase letters, digits and dashes, at most 64";
	else if (taken.includes(name)) errors.name = "you already have a runbook with this name";
	if (form.description.trim() === "") errors.description = "required: one line that tells the agent when to load it";
	if (form.body.trim() === "") errors.body = "write the steps";
	else if (byteLength(form.body.trim()) > MAX_RUNBOOK_BYTES) errors.body = `over the ${formatBytes(MAX_RUNBOOK_BYTES)} limit`;
	return errors;
}

export function runbookBadge(r: RunbookView): string | undefined {
	if (r.source === "custom") return r.overrides ? "replaces built-in" : "custom";
	return r.replaced ? "replaced by yours" : undefined;
}
