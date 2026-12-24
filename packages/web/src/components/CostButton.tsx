import type { Usage } from "@jeffi/shared/protocol";
import { costOutsideModels, formatCost, formatTokens } from "../lib/format.ts";
import { useFooterCard } from "./useFooterCard.ts";

/** The footer's cost; with a per-model split it opens a small card. */
export function CostButton({ total, byModel }: { total: number; byModel: Record<string, Usage> | undefined }) {
	const { open, toggle, button, card, anchor } = useFooterCard();
	const elsewhere = costOutsideModels(total, byModel);
	const models = Object.entries(byModel ?? {}).sort((a, b) => b[1].costUsd - a[1].costUsd);

	if (models.length === 0) return <span className="f-item" title="Cost of this conversation">{formatCost(total)}</span>;
	return (
		<span className="f-cost">
			<button ref={button} type="button" className="f-item f-cost-btn" aria-expanded={open} aria-haspopup="dialog" title="Cost of this conversation, by model" onClick={toggle} data-testid="footer-cost">
				{formatCost(total)}
			</button>
			{open && (
				<div ref={card} className="cost-card" role="dialog" aria-label="Cost by model" style={{ left: anchor.left, bottom: anchor.bottom }}>
					<div className="cost-card-title">Cost by model</div>
					{models.map(([model, u]) => (
						<div className="cost-row" key={model}>
							<span className="cost-model">{model}</span>
							<span className="cost-amount">{formatCost(u.costUsd)}</span>
							<span className="cost-tokens dim">
								{formatTokens(u.inputTokens)} in · {formatTokens(u.outputTokens)} out · {formatTokens(u.cacheReadTokens + u.cacheWriteTokens)} cache
							</span>
						</div>
					))}
					{elsewhere > 0 && (
						<div className="cost-row" data-testid="cost-outside-models">
							<span className="cost-model">Sub-agents and tools</span>
							<span className="cost-amount">{formatCost(elsewhere)}</span>
						</div>
					)}
				</div>
			)}
		</span>
	);
}
