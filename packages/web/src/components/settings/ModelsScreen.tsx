/**
 * Settings → Models. Opens from `/model` and the sidebar.
 *
 * Layout (this app's own design): a sheet with three sections — the default model (with where the
 * value comes from), built-in providers with keys, and custom endpoints. The custom-endpoint row and editor follow
 * one flow (status line, inline editor, Connect/Cancel/Disconnect, discovery, per-model limit pins, key
 * reuse consent). Keys are typed into password fields, sent once, and never come back: the server only says
 * set/not set and the last four characters.
 */
import { useAppState, useController, useMediaQuery } from "../../hooks.ts";
import { OfflineNote } from "./SettingsSheet.tsx";
import { LoadState, useLoad } from "./owner-ui.tsx";
import { Pane } from "./Pane.tsx";
import { EndpointsSection } from "./ModelEndpoints.tsx";
import { ProvidersSection } from "./ModelProviders.tsx";
import { RolesSection } from "./ModelRoles.tsx";
import "./settings.css";

export function ModelsScreen() {
	const view = useAppState((s) => s.models);
	const connected = useAppState((s) => s.conn.phase === "connected");
	const ctl = useController();
	const load = useLoad(() => ctl.loadModels(), view !== undefined, connected);
	const wide = useMediaQuery("(min-width: 1100px)"); // the dialog has its own menu: the inner section nav needs the room

	const jump = (id: string) => {
		const el = document.getElementById(id);
		el?.scrollIntoView({ block: "start", behavior: "smooth" });
		el?.querySelector<HTMLElement>("h3")?.focus({ preventScroll: true });
	};

	return (
		<Pane testId="models-screen" bodyClass={wide ? "has-nav" : undefined}>
			{wide && (
				<nav className="settings-nav" aria-label="Sections">
					<button type="button" onClick={() => jump("sec-roles")}>
						In use
					</button>
					<button type="button" onClick={() => jump("sec-providers")}>
						Providers
						{view && <span className="dim"> {view.providers.length}</span>}
					</button>
					<button type="button" onClick={() => jump("sec-endpoints")}>
						Endpoints
						{view && <span className="dim"> {view.endpoints.length}</span>}
					</button>
					<p className="settings-nav-note">
						Keys are saved here and never shown again. Changes apply to the next message, no restart.
					</p>
				</nav>
			)}
			<div className="settings-main">
				<OfflineNote connected={connected} stale />
				{!view ? (
					<LoadState what="the models" error={load.error} onRetry={load.retry} />
				) : (
					<>
						<RolesSection view={view} />
						<ProvidersSection view={view} />
						<EndpointsSection view={view} />
						{!wide && (
							<p className="settings-nav-note">
								Keys are saved here and never shown again. Changes apply to the next message, no restart.
							</p>
						)}
					</>
				)}
			</div>
		</Pane>
	);
}
