/** How a tool call reads in a one-line header: `Bash(web-1) systemctl status nginx`. */
import type { HostInfo, Json } from "@jeffi/shared/protocol";
import { compactJson, isRecord } from "./format.ts";

const NAMES: Record<string, string> = {
	bash: "Bash",
	read: "Read",
	write: "Write",
	edit: "Edit",
	ls: "List",
	hosts: "Hosts",
	subagent: "Task",
	task: "Task",
	agent: "Task",
	web_search: "Search",
	web_fetch: "Fetch",
	memory_search: "Memory",
	memory_save: "Remember",
	memory_forget: "Forget",
	episode_recall: "Recall",
	skill_read: "Runbook",
	runbook_save: "Save runbook",
	incident_record: "Incident",
	tool_search: "ToolSearch",
	browser: "Browser",
	"browser.passkey": "Passkey sign-in",
	ha_entities: "Home entities",
	ha_history: "Home history",
	ha_trace: "Automation trace",
	ha_control: "Home control",
	ha_camera_snapshot: "Camera",
	ha_config: "Home config",
	show: "Drawing",
};

/** `mcp__<server>__<tool>` → its parts (server names keep `_`; the first `__` after the prefix splits). */
export function parseMcpName(name: string): { server: string; tool: string } | undefined {
	const m = /^mcp__(.+?)__(.+)$/.exec(name);
	return m ? { server: m[1]!, tool: m[2]! } : undefined;
}

export function toolLabel(name: string): string {
	const mcp = parseMcpName(name);
	if (mcp) return mcp.tool;
	return NAMES[name] ?? name.replace(/(^|_)([a-z])/g, (_m, _p, c: string) => c.toUpperCase());
}

/** Text of a fenced untrusted block without the fence tags (the UI shows the fence as a badge instead). */
export function stripFence(text: string): string {
	return text.replace(/<untrusted(?:\s[^>]*)?>\n?/g, "").replace(/\n?<\/untrusted>/g, "");
}

export function toolHost(args: Json, host?: string): string | undefined {
	if (host) return host;
	if (isRecord(args) && typeof args.host === "string") return args.host;
	return undefined;
}

/** The single most telling argument: the command line, the path, the prompt… */
export function toolSummary(name: string, args: Json): string {
	if (!isRecord(args)) return args === null || args === undefined ? "" : compactJson(args);
	const pick = (...keys: string[]) => {
		for (const k of keys) {
			const v = args[k];
			if (typeof v === "string" && v.trim()) return v;
		}
		return undefined;
	};
	switch (name) {
		case "runbook_save":
			return pick("name") ?? "";
		// The card below names it.
		case "show":
			return "";
		case "bash":
			return pick("command", "cmd") ?? "";
		case "read":
		case "write":
		case "edit":
		case "ls":
			return pick("path", "file", "dir") ?? "";
		case "subagent":
		case "task":
		case "agent":
			return pick("description", "title", "prompt", "task") ?? "";
		case "skill_read":
			return [pick("name"), pick("file")].filter(Boolean).join(" ");
		case "memory_search":
			return [pick("query"), pick("subject") ? `subject=${pick("subject")}` : undefined, pick("kind") ? `kind=${pick("kind")}` : undefined].filter(Boolean).join(" ") || "all";
		case "memory_save":
			return [pick("id"), pick("title")].filter(Boolean).join(" ");
		case "memory_forget":
			return [pick("id"), pick("reason")].filter(Boolean).join(" — ");
		case "episode_recall":
			return [pick("id") ?? (args.last_session === true ? "last session" : pick("query")), pick("detail") === "transcript" ? "(transcript)" : undefined].filter(Boolean).join(" ");
		case "browser":
			// The action is shown as a badge; the target here (item NAMES only for fills, never values).
			return pick("url", "ref", "key", "item", "text", "js", "name") ?? "";
		case "incident_record":
			return pick("title") ?? "";
		case "ha_entities":
			return [pick("query"), pick("domain"), pick("area_id"), pick("filter")].filter(Boolean).join(" ") || "all entities";
		case "ha_history": {
			const ids = args.entity_id;
			return Array.isArray(ids) ? ids.filter((i) => typeof i === "string").join(", ") : (pick("entity_id") ?? "");
		}
		case "ha_trace":
			return pick("item_id", "run_id") ?? "";
		case "ha_control":
			return [pick("service") && !pick("service")!.includes(".") && pick("domain") ? `${pick("domain")}.${pick("service")}` : pick("service"), pick("entity_id", "area_id")].filter(Boolean).join(" ");
		case "ha_camera_snapshot":
			return pick("entity_id") ?? "";
		case "ha_config":
			return [pick("action"), pick("target_id")].filter(Boolean).join(" ");
		default: {
			const found = pick("command", "path", "query", "url", "prompt");
			if (found) return found;
			const rest = Object.fromEntries(Object.entries(args).filter(([k]) => k !== "host"));
			return Object.keys(rest).length ? compactJson(rest) : "";
		}
	}
}

/** First line only (headers stay one line); the rest is reported as a count. */
export function firstLine(text: string): { line: string; more: number } {
	const lines = text.split("\n");
	return { line: lines[0] ?? "", more: lines.length - 1 };
}

const HOST_LABEL_MAX = 40;

/** What a host is called on screen: the first line of its note, cut to fit, else its name. The name stays the key. */
export function hostLabel(h: Pick<HostInfo, "name" | "notes">): string {
	const note = firstLine(h.notes ?? "").line.trim();
	if (!note) return h.name;
	return note.length > HOST_LABEL_MAX ? `${note.slice(0, HOST_LABEL_MAX - 1).trimEnd()}…` : note;
}

export function isSubagentTool(name: string): boolean {
	return name === "subagent" || name === "task" || name === "agent";
}
