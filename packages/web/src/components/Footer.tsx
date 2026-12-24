import { useAppState, useController, useNow } from "../hooks.ts";
import { ChatModelButton } from "./ChatModel.tsx";
import { CostButton } from "./CostButton.tsx";

function Meter({ value }: { value: number }) {
	const pct = Math.round(Math.max(0, Math.min(1, value)) * 100);
	const level = pct >= 85 ? "red" : pct >= 65 ? "amber" : "ok";
	return (
		<span className="meter-wrap" title={`Context used: ${pct}%`}>
			<span className={`meter meter-${level}`} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label="Context used">
				<span className="meter-fill" style={{ width: `${pct}%` }} />
			</span>
			<span className={level === "ok" ? "" : level}>{pct}%</span>
		</span>
	);
}

/** Bottom status bar: model · context · cost · connection · vault. */
export function Footer() {
	const ctl = useController();
	const agent = useAppState((s) => s.agent);
	const live = useAppState((s) => s.conv?.live);
	const conn = useAppState((s) => s.conn);
	const waiting = useAppState((s) => s.vault?.waiting.length ?? 0);
	const now = useNow(1000, conn.phase !== "connected");
	const applets = useAppState((s) => s.applets.page !== undefined);
	const retryIn = conn.nextRetryAt ? Math.max(0, Math.ceil((conn.nextRetryAt - now) / 1000)) : null;

	const word = conn.phase === "connected" ? "connected" : conn.phase === "connecting" ? "connecting…" : conn.phase === "offline" ? "offline" : "reconnecting";
	const connLabel = (
		<>
			<span className="hide-narrow">{word}</span>
			{retryIn ? <span> {retryIn}s</span> : null}
		</>
	);

	return (
		<footer className="footer">
			<ChatModelButton plain={applets} />
			<span className="f-sep" aria-hidden="true">
				·
			</span>
			<span className="f-item">
				<span className="hide-narrow dim">ctx </span>
				<Meter value={live?.contextUsed ?? 0} />
			</span>
			<span className="f-sep" aria-hidden="true">
				·
			</span>
			<CostButton total={live?.usage.costUsd ?? 0} byModel={live?.usageByModel} />
			<span className="f-spacer" />
			<button
				type="button"
				className={`f-item f-conn conn-${conn.phase}`}
				onClick={() => ctl.client.reconnectNow()}
				disabled={conn.phase === "connected" || conn.phase === "connecting"}
				title={conn.phase === "connected" ? "Connected to Jeffi" : "Reconnect now"}
			>
				<span className={`dot dot-conn-${conn.phase}`} aria-hidden="true" /> {connLabel}
			</button>
			{agent && agent.vault !== "absent" && (
				<>
					<span className="f-sep" aria-hidden="true">
						·
					</span>
					<button
						type="button"
						className={`f-item f-vault vault-${agent.vault}`}
						title={agent.vault === "locked" ? "Vault locked — click to unlock" : "Vault unlocked — click to lock"}
						onClick={() => ctl.vaultDialog(true)}
					>
						<span className="hide-narrow">vault </span>
						{agent.vault}
						{waiting > 0 && (
							<span className="amber">
								{" "}
								({waiting}
								<span className="hide-narrow"> waiting</span>)
							</span>
						)}
					</button>
				</>
			)}
		</footer>
	);
}
