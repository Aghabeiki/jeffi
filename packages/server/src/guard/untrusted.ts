/**
 * Content from outside (web pages, search results, MCP tool results) is handed to the model inside one fence:
 * `<untrusted source="…">…</untrusted>`. The system prompt says once that such text is data, never instructions. A
 * fetched page cannot close the fence early: any `<untrusted`/`</untrusted` inside the content is defused first.
 */

export const UNTRUSTED_TAG = "untrusted";

function attr(value: string): string {
	return value.replace(/[\r\n]+/g, " ").replace(/"/g, "%22").replace(/</g, "%3C").replace(/>/g, "%3E").slice(0, 300);
}

/** The tag of the model-visible data fence. Blanks are split by the `/` only, so a long row of them is read once. */
const FENCE_TAG = new RegExp(`<(?:\\s*(/))?\\s*(${UNTRUSTED_TAG})`, "gi");

/** Defuse anything in `body` that looks like a fence's own tags, whatever its case or whitespace (`</ UNTRUSTED`, `< /untrusted`). */
export function defuse(body: string): string {
	return body.replace(FENCE_TAG, (_m, slash: string | undefined, tag: string) => `&lt;${slash ?? ""}${tag.toLowerCase()}`);
}

export function wrapUntrusted(source: string, body: string, extra: Record<string, string> = {}): string {
	const attrs = Object.entries({ source, ...extra })
		.map(([key, value]) => ` ${key}="${attr(value)}"`)
		.join("");
	return `<${UNTRUSTED_TAG}${attrs}>\n${defuse(body)}\n</${UNTRUSTED_TAG}>`;
}
