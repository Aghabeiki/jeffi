// Fixed policy documents for `createGuard({ policy })` in tests: the built-in tool labels added where the document has none.
import { globMatch } from "../src/guard/glob.ts";
import { BROWSER_TOOL_CLASSES } from "../src/browser/labels.ts";
import { DEFAULT_TOOL_LABELS } from "../src/tools/labels.ts";

/** `doc` (default: empty, i.e. the built-in defaults) with the default labels added under its `tools:` table. */
export function policyWithDefaultLabels(doc: unknown = {}): Record<string, unknown> {
	if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return doc as Record<string, unknown>; // the guard reports it
	const record = doc as Record<string, unknown>;
	const tools = record.tools;
	if (tools !== undefined && (tools === null || typeof tools !== "object" || Array.isArray(tools))) return record; // the guard reports it
	return { ...record, tools: { ...DEFAULT_TOOL_LABELS, ...(tools as Record<string, unknown> | undefined) } };
}

/** The browser's action labels added to a fixed policy document where it has no entry of its own, exact or glob. */
export function withBrowserToolLabels(policyDoc: unknown): Record<string, unknown> {
	if (policyDoc === null || typeof policyDoc !== "object" || Array.isArray(policyDoc)) return policyDoc as Record<string, unknown>; // the guard reports it
	const doc: Record<string, unknown> = { ...(policyDoc as Record<string, unknown>) };
	if (doc.tools !== undefined && (doc.tools === null || typeof doc.tools !== "object" || Array.isArray(doc.tools))) return doc; // the guard reports it
	const tools: Record<string, unknown> = { ...((doc.tools as Record<string, unknown> | undefined) ?? {}) };
	const globs = Object.keys(tools).filter((k) => /[*?]/.test(k));
	for (const [name, cls] of Object.entries(BROWSER_TOOL_CLASSES)) {
		if (name in tools || globs.some((g) => globMatch(g, name))) continue;
		tools[name] = cls;
	}
	doc.tools = tools;
	return doc;
}
