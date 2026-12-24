/** What a run or a sensor gave: a string as text with its line breaks, anything else as compact JSON. Never widens the page. */
import type { Json } from "@jeffi/shared/protocol";
import { valueText } from "./applets-lib.ts";

export function ResultText({ value, label, clamp }: { value: Json; label?: string; clamp?: boolean }) {
	const text = valueText(value);
	return (
		<div className={`result-text${clamp ? " result-clamp" : ""}`}>
			{label !== undefined && `${label}: `}
			{typeof value === "string" ? text : <code>{text}</code>}
		</div>
	);
}
