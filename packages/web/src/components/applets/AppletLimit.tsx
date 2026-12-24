/** The daily AI limit of one applet: what it is, how much of it today used, and a field to change it. */
import type { AppletDetail } from "@jeffi/shared/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { useAppState, useController } from "../../hooks.ts";
import { formatTokens } from "../../lib/format.ts";
import { limitText, parseLimit } from "./settings-lib.ts";

export function AppletLimit({ detail, busy }: { detail: AppletDetail; busy: boolean }) {
	const ctl = useController();
	const page = useAppState((s) => s.applets.page);
	const field = useRef<HTMLInputElement>(null);
	/** What is typed and not saved; undefined shows the limit. */
	const [typed, setTyped] = useState<string>();
	const [error, setError] = useState<string>();
	const errorId = useId();
	// "Change limit" of the header leads here. Every press makes a new page, so it lands again.
	useEffect(() => {
		if (page?.kind !== "applet" || page.at !== "limit") return;
		field.current?.focus();
		field.current?.scrollIntoView({ block: "center" });
	}, [page]);
	const { dailyAiTokens, aiTokensToday } = detail;
	const save = async () => {
		if (typed === undefined) return;
		const parsed = parseLimit(typed);
		if ("error" in parsed) return setError(parsed.error);
		setError(undefined);
		const r = await ctl.applets.setLimit(detail.id, parsed.tokens);
		if (r?.ok) setTyped(undefined);
		else if (r) setError(r.error);
	};
	return (
		<form
			onSubmit={(e) => {
				e.preventDefault();
				void save();
			}}
		>
			<div className="setting-line">
				<input
					ref={field}
					className="setting-limit"
					type="text"
					autoComplete="off"
					spellCheck={false}
					aria-label="Daily AI limit in tokens"
					aria-invalid={error !== undefined}
					aria-describedby={error === undefined ? undefined : errorId}
					value={typed ?? limitText(dailyAiTokens)}
					onChange={(e) => {
						setTyped(e.target.value);
						setError(undefined);
					}}
				/>
				<span>tokens a day</span>
				<span className="setting-meter" aria-hidden="true">
					<span style={{ width: `${Math.min(100, (aiTokensToday / dailyAiTokens) * 100)}%` }} />
				</span>
				<span className="dim small">{formatTokens(aiTokensToday)} used today</span>
				<button type="submit" className="btn setting-action" disabled={busy || typed === undefined}>
					Save
				</button>
			</div>
			{error !== undefined && (
				<p className="red" id={errorId} role="alert">
					{error}
				</p>
			)}
			<p className="dim small">At the limit the applet stops and you get a message.</p>
		</form>
	);
}
