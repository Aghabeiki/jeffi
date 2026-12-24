/** The applets' places in the shell: the sidebar entry and the breadcrumb of the top bar. */
import { useAppState, useController } from "../../hooks.ts";
import { useAuth } from "../../state/auth.ts";
import { failingCount } from "./applets-lib.ts";
import { clockText } from "./runs-lib.ts";
import "./applets.css";

/** Always there for an admin; for others only when at least one applet has something for them. */
export function AppletsEntry({ onNavigate }: { onNavigate: () => void }) {
	const ctl = useController();
	const admin = useAuth().role === "admin";
	const list = useAppState((s) => s.applets.list);
	const current = useAppState((s) => s.applets.page !== undefined);
	if (!admin && !list?.length) return null;
	const failing = list ? failingCount(list) : 0;
	return (
		<section className="side-section">
			<h2 className="side-h">Applets</h2>
			<button
				type="button"
				className={`conv ${current ? "current" : ""}`}
				aria-current={current ? "page" : undefined}
				onClick={() => {
					ctl.applets.show({ kind: "list" });
					onNavigate();
				}}
				data-testid="sidebar-applets"
			>
				<span className="dot applet-dot" aria-hidden="true" />
				<span className="conv-title">Applets</span>
				{admin && list && <span className={`conv-time${failing ? " red" : ""}`}>{failing ? `${failing} failing` : list.length}</span>}
			</button>
		</section>
	);
}

/** The name of the open applet, when it is known. */
export function useOpenAppletName(): string | undefined {
	return useAppState((s) => s.applets.open && (s.applets.open.detail?.name ?? s.applets.list?.find((a) => a.id === s.applets.open?.id)?.name));
}

export function AppletsCrumbs() {
	const ctl = useController();
	const inApplet = useAppState((s) => s.applets.open !== undefined);
	const name = useOpenAppletName();
	const page = useAppState((s) => s.applets.page);
	const run = useAppState((s) => (s.applets.page?.kind === "run" && s.applets.open?.run?.runId === s.applets.page.runId ? s.applets.open.run.view : undefined));
	if (!inApplet) return <span className="top-title applet-here">Applets</span>;
	return (
		<nav className={`applet-crumbs${page?.kind === "run" ? " on-run" : ""}`} aria-label="Breadcrumb">
			<button type="button" className="crumb crumb-list" onClick={() => ctl.applets.show({ kind: "list" })}>
				Applets
			</button>
			<span className="top-sep crumb-list" aria-hidden="true">
				/
			</span>
			{page?.kind === "run" ? (
				<>
					<button type="button" className="crumb" onClick={() => ctl.applets.up()}>
						{name ?? "…"}
					</button>
					<span className="top-sep" aria-hidden="true">
						/
					</span>
					<span className="top-title applet-here">
						<span className="top-title-text">{run ? `${run.test ? "Test run" : "Run"} ${clockText(run.startedAt).slice(0, 5)}` : "Run"}</span>
					</span>
				</>
			) : (
				<span className="top-title applet-here">
					<span className="top-title-text">{name ?? "…"}</span>
				</span>
			)}
		</nav>
	);
}
