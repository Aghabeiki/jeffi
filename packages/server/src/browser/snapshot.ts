/**
 * The page as the model reads it: Chromium's accessibility tree, one line per meaningful node, indented by depth.
 * Interactive elements carry a ref `e<backendDOMNodeId>`: the DOM node's backend id, stable for as long as the node
 * exists, so a ref from one snapshot still clicks after the page re-rendered something else.
 */

// biome-ignore lint/suspicious/noExplicitAny: AX nodes are loosely shaped protocol JSON.
type AxNode = any;

export const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
	"button",
	"link",
	"textbox",
	"searchbox",
	"checkbox",
	"radio",
	"combobox",
	"listbox",
	"option",
	"menuitem",
	"menuitemcheckbox",
	"menuitemradio",
	"tab",
	"switch",
	"slider",
	"spinbutton",
	"treeitem",
]);

/** Roles that only group: shown only when they have a name, their children are lifted. */
const STRUCTURAL = new Set(["generic", "none", "presentation", "group", "Section", "LayoutTable", "LayoutTableRow", "LayoutTableCell", "paragraph", "div", "RootWebArea", "WebArea"]);
const SKIP = new Set(["InlineTextBox", "LineBreak", "ListMarker"]);

export interface Snapshot {
	text: string;
	/** Interactive elements (refs). */
	elements: number;
	/** ref → `role "name"`, for approval prompts and results. */
	labels: Map<string, string>;
	truncated: boolean;
}

function str(value: unknown): string {
	return typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : "";
}

function clip(text: string, max: number): string {
	const one = text.replace(/\s+/g, " ").trim();
	return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function prop(node: AxNode, name: string): unknown {
	const found = (node.properties ?? []).find((p: { name?: string }) => p?.name === name);
	return found?.value?.value;
}

export function refOf(backendNodeId: number): string {
	return `e${backendNodeId}`;
}

/** `e123` → 123, or undefined. */
export function backendIdOf(ref: string): number | undefined {
	const m = /^e(\d{1,12})$/.exec(ref.trim());
	return m ? Number(m[1]) : undefined;
}

export function renderSnapshot(nodes: readonly AxNode[], options: { maxLines?: number; maxChars?: number; values?: boolean } = {}): Snapshot {
	const maxLines = options.maxLines ?? 800;
	const maxChars = options.maxChars ?? 60_000;
	const byId = new Map<string, AxNode>();
	for (const node of nodes) if (node?.nodeId !== undefined) byId.set(String(node.nodeId), node);
	const root = nodes.find((n) => n?.parentId === undefined) ?? nodes[0];
	const lines: string[] = [];
	const labels = new Map<string, string>();
	let chars = 0;
	let truncated = false;
	let elements = 0;
	const seen = new Set<string>();

	const visit = (node: AxNode, depth: number, parentName: string) => {
		if (truncated || node === undefined) return;
		const id = String(node.nodeId);
		if (seen.has(id)) return;
		seen.add(id);
		const role = str(node.role?.value);
		const name = clip(str(node.name?.value), 200);
		let childDepth = depth;
		if (!node.ignored && !SKIP.has(role)) {
			let line: string | undefined;
			const interactive = INTERACTIVE_ROLES.has(role) && typeof node.backendDOMNodeId === "number" && prop(node, "hidden") !== true;
			if (role === "StaticText") {
				if (name !== "" && name !== parentName) line = `text: ${name}`;
			} else if (interactive || !STRUCTURAL.has(role) || name !== "") {
				const parts = [role || "node"];
				if (name !== "") parts.push(JSON.stringify(name));
				if (interactive) {
					const ref = refOf(node.backendDOMNodeId);
					parts.push(`[${ref}]`);
					labels.set(ref, `${role}${name ? ` ${JSON.stringify(name)}` : ""}`);
					elements++;
				}
				const value = clip(str(node.value?.value), 120);
				if (options.values !== false && value !== "" && value !== name) parts.push(`value=${JSON.stringify(value)}`);
				for (const flag of ["checked", "selected", "expanded", "disabled", "required", "focused"]) {
					const v = prop(node, flag);
					if (v === true || v === "true") parts.push(flag);
					else if (flag === "checked" && v === "mixed") parts.push("mixed");
				}
				const level = prop(node, "level");
				if (typeof level === "number") parts.push(`level=${level}`);
				line = parts.join(" ");
			}
			if (line !== undefined && !(role === "RootWebArea" || role === "WebArea")) {
				const text = `${"  ".repeat(Math.min(depth, 12))}- ${line}`;
				if (lines.length >= maxLines || chars + text.length > maxChars) {
					truncated = true;
					return;
				}
				lines.push(text);
				chars += text.length + 1;
				childDepth = depth + 1;
			}
		}
		for (const child of node.childIds ?? []) visit(byId.get(String(child)), childDepth, name);
	};
	if (root !== undefined) visit(root, 0, "");
	// Nodes not reachable from the root (rare: detached subtrees) are ignored.
	const title = str(root?.name?.value);
	const head = title ? `page: ${JSON.stringify(clip(title, 200))}\n` : "";
	const text = `${head}${lines.join("\n") || "(the page has no accessible content)"}${truncated ? `\n… (snapshot cut at ${lines.length} lines; scroll or use wait_for/eval for the rest)` : ""}`;
	return { text, elements, labels, truncated };
}
