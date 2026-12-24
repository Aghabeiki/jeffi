/** The main pane while the applets are shown: the list, or one applet. Who is signed in only picks which page. */
import type { AppletDetail } from "@jeffi/shared/protocol";
import { useAppState, useController } from "../../hooks.ts";
import { useAuth } from "../../state/auth.ts";
import { AdminList } from "./AdminList.tsx";
import { AppletPage } from "./AppletPage.tsx";
import { appletsView, pageKey } from "./applets-lib.ts";
import { Failed, Loading } from "./bits.tsx";
import { MemberList, MemberView } from "./MemberViews.tsx";
import { RunPage } from "./RunPage.tsx";

function AdminApplet({ name, detail }: { name: string; detail?: AppletDetail }) {
	const page = useAppState((s) => s.applets.page);
	const open = useAppState((s) => s.applets.open);
	if (!detail || !open || !page || page.kind === "list") {
		return (
			<>
				<h1 className="applet-title">{name}</h1>
				{open?.error === undefined && <Loading />}
			</>
		);
	}
	return page.kind === "run" ? <RunPage detail={detail} open={open} runId={page.runId} /> : <AppletPage detail={detail} open={open} />;
}

function Body() {
	const ctl = useController();
	const admin = useAuth().role === "admin";
	const applets = useAppState((s) => s.applets);
	const view = appletsView(applets, admin);
	if (!view) return null;
	if (view.kind === "loading") return <Loading />;
	if (view.kind === "failed") return <Failed error={view.error} />;
	if (view.kind === "gone") {
		return (
			<div className="applet-failure">
				<span>This applet is no longer there.</span>
				<button type="button" className="btn btn-small" onClick={() => ctl.applets.show({ kind: "list" })}>
					All applets
				</button>
			</div>
		);
	}
	return (
		<>
			{view.error !== undefined && <Failed error={view.error} />}
			{view.kind === "admin-list" && <AdminList applets={view.applets} />}
			{view.kind === "member-list" && <MemberList applets={view.applets} />}
			{view.kind === "admin-applet" && <AdminApplet name={view.name} detail={view.detail} />}
			{view.kind === "member-applet" && <MemberView applet={view.applet} />}
		</>
	);
}

/** One function for every render, so focus is taken only when a page opens, never while someone types on it. */
const focusPage = (pane: HTMLElement | null) => pane?.focus({ preventScroll: true });

export function AppletsPane() {
	const key = useAppState((s) => s.applets.page && pageKey(s.applets.page));
	return (
		<main key={key} ref={focusPage} tabIndex={-1} className="applet-pane">
			<div className="applet-col">
				<Body />
			</div>
		</main>
	);
}
