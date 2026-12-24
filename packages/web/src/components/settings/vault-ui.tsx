/** What the vault sections share: a labelled status row and the busy/error wrapper around one action. */
import { type ReactNode, useState } from "react";

export type Ack = { ok: boolean; error?: string };
const errorText = (r: Ack) => (r.error === "offline" ? "Not connected — try again when the connection is back." : (r.error ?? "failed"));

export function Row({ label, children, testId }: { label: string; children: ReactNode; testId?: string }) {
	return (
		<li className="prov vault-row" data-testid={testId}>
			<div className="prov-line">
				<span className="prov-name">{label}</span>
				{children}
			</div>
		</li>
	);
}

export function useAction() {
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const run = async (what: string, action: () => Promise<Ack>): Promise<boolean> => {
		setBusy(what);
		setError(null);
		const r = await action();
		setBusy(null);
		if (!r.ok) setError(errorText(r));
		return r.ok;
	};
	return { busy, error, setError, run };
}
