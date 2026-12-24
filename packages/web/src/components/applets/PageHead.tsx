/** "APPLETS 5", what they are, and the list's own action. */
export function PageHead({ count, action, children }: { count: number; action?: React.ReactNode; children: React.ReactNode }) {
	return (
		<header className="applet-head">
			<div>
				<h1 className="side-h applet-label">
					Applets <span>{count}</span>
				</h1>
				<p className="dim applet-lead">{children}</p>
			</div>
			{action}
		</header>
	);
}
