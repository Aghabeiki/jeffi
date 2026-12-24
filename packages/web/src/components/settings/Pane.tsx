/**
 * The body of one section of the Settings dialog (SettingsDialog.tsx owns the frame: header, menu, close, Escape, focus).
 * A section that has sub-views (an editor opened from a list) passes `trail`: a back button and where you are.
 */
import type { ReactNode } from "react";
import { useBackLayer } from "../../hooks.ts";
import "./settings.css";

export interface Trail {
	/** What the back button says (the list's name). */
	label: string;
	onClick: () => void;
	/** Where you are now. */
	here: string;
	testId?: string;
}

export function Pane({ testId, bodyClass, trail, meta, children }: { testId: string; bodyClass?: string; trail?: Trail | undefined; meta?: ReactNode; children: ReactNode }) {
	useBackLayer(trail !== undefined, () => trail?.onClick(), 50);
	return (
		<div className="settings-pane" data-testid={testId}>
			{(trail || meta) && (
				<div className="settings-subhead">
					{trail && (
						<span className="settings-trail">
							<button type="button" className="link-btn" onClick={trail.onClick} aria-label={`Back to ${trail.label}`} data-testid={trail.testId}>
								<span aria-hidden="true">‹</span> {trail.label}
							</button>
							<span className="dim" aria-hidden="true">
								/
							</span>
							<span className="settings-trail-here">{trail.here}</span>
						</span>
					)}
					{meta}
				</div>
			)}
			<div className={`settings-body${bodyClass ? ` ${bodyClass}` : ""}`}>{children}</div>
		</div>
	);
}
