/** Pieces the three Models sections share: the section frame, the test result, the source badge, the deep link. */
import { useState } from "react";
import type { ModelTestResult, ModelThinkingLevel } from "@jeffi/shared/protocol";
import { useController } from "../../hooks.ts";

/** `?settings=models` opens the screen on load (`&endpoint=<id|new>` opens an endpoint editor, `&pick=default` its picker). */
export function deepLink(name: string): string | null {
	return typeof location === "undefined" ? null : new URLSearchParams(location.search).get(name);
}

// ------------------------------------------------------------------ test result

export function TestResult({ result }: { result: ModelTestResult | { ok: false; error: string } | "busy" | undefined }) {
	if (result === undefined) return null;
	if (result === "busy")
		return (
			<span className="test-result dim" role="status">
				testing…
			</span>
		);
	if (result.ok)
		return (
			<span className="test-result" role="status" data-testid="test-ok">
				<span className="green">✓ {result.latencyMs} ms</span>
				{result.reply ? <span className="dim"> · “{result.reply.slice(0, 40)}”</span> : null}
			</span>
		);
	return (
		<span className="test-result red" role="alert" data-testid="test-error">
			✗ {result.error ?? "failed"}
		</span>
	);
}

export function useTest() {
	const ctl = useController();
	const [state, setState] = useState<ModelTestResult | { ok: false; error: string } | "busy" | undefined>(undefined);
	const run = async (provider: string, modelId?: string) => {
		setState("busy");
		const r = await ctl.testModel(provider, modelId);
		setState(r.ok ? r.result : { ok: false, error: r.error === "offline" ? "not connected" : r.error });
	};
	return [state, run, () => setState(undefined)] as const;
}

export function SourceBadge({ source, label }: { source: string; label: string }) {
	return <span className={`src-badge src-${source.replace(/\W/g, "")}`}>{label}</span>;
}

/**
 * The thinking level of a chat, an applet or the default model. `first` names what applies with none saved; a saved level
 * the model does not offer stays visible, so it can be cleared.
 */
export function ThinkingSelect({
	levels,
	value,
	first,
	label,
	className = "",
	disabled,
	onChange,
}: {
	levels: readonly ModelThinkingLevel[];
	value: ModelThinkingLevel | undefined;
	first: string;
	label: string;
	className?: string;
	disabled?: boolean;
	onChange: (level: ModelThinkingLevel | null) => void;
}) {
	const lost = value !== undefined && !levels.includes(value);
	if (levels.length === 0 && !lost) return null;
	return (
		<label className={`role-thinking ${className}`}>
			<span className="dim">thinking</span>
			<select value={value ?? ""} aria-label={label} disabled={disabled} onChange={(e) => onChange((e.target.value || null) as ModelThinkingLevel | null)}>
				<option value="">{first}</option>
				{levels.map((level) => (
					<option key={level} value={level}>
						{level}
					</option>
				))}
				{lost && <option value={value}>{value} (not offered)</option>}
			</select>
		</label>
	);
}
