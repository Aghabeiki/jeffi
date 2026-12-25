/** Saved settings that cannot be read: the banners over the chat and the notice on the page they belong to. */
import type { SettingsSectionId, UnreadableSettings } from "@jeffi/shared/protocol";
import { useAppState, useController } from "../../hooks.ts";
import { useAuth } from "../../state/auth.ts";
import { type SettingsSectionId as PageId, unreadableSettings } from "../../state/store.ts";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { useSaver } from "./owner-ui.tsx";
import { sectionLabel } from "./pages.ts";
import { banners, lossText, pageOf, savable, sectionName } from "./unreadable-lib.ts";

export function UnreadableBanner() {
	const ctl = useController();
	const isAdmin = useAuth().role === "admin";
	const list = useAppState(unreadableSettings);
	if (!isAdmin) return null;
	return banners(list).map(({ id, page, text }) => (
		<div className="elsewhere" role="status" key={id} data-testid={`unreadable-banner-${id}`}>
			<span className="elsewhere-glyph" aria-hidden="true">
				⚠
			</span>
			<span className="elsewhere-text">{text}</span>
			<button type="button" className="btn btn-small btn-amber" onClick={() => ctl.settingsOpen(page)}>
				Open {sectionLabel(page)}
			</button>
		</div>
	));
}

/** Saves what the server uses now (never what was typed on the page), which replaces the stored row. Asks first. */
function Replace({ section }: { section: SettingsSectionId }) {
	const ctl = useController();
	const view = useAppState((s) => s.settingsViews[section]);
	const saver = useSaver();
	const what = section === "policy" ? "the rules used now" : "the defaults";
	return (
		<div className="owner-actions">
			<ConfirmButton
				testId={`unreadable-replace-${section}`}
				triggerClassName="btn btn-small"
				question={`Save ${what}? What you typed here is not saved.`}
				verb="Yes, replace"
				disabled={saver.busy || view === undefined}
				onConfirm={() => view && void saver.run(() => ctl.saveSettings(section, view.revision, { values: view.values }))}
			>
				Replace with {what}
			</ConfirmButton>
			{saver.error && (
				<span className="red small" role="alert">
					✗ {saver.error}
				</span>
			)}
		</div>
	);
}

function Notice({ section, reason }: UnreadableSettings) {
	const id = savable(section);
	const secrets = useAppState((s) => (id ? s.settingsViews[id]?.secrets : undefined));
	const name = sectionName(section);
	return (
		<div className="settings-unreadable" role="group" aria-label={`Unreadable ${name} settings`} data-testid={`unreadable-notice-${section}`}>
			<p>
				<b>The saved {name} settings can't be read.</b> {lossText(section, secrets)}
			</p>
			<p className="settings-unreadable-why">{reason}</p>
			{id && <Replace section={id} />}
		</div>
	);
}

export function UnreadableNotice({ page }: { page: PageId }) {
	const list = useAppState(unreadableSettings);
	return list.filter((u) => pageOf(u.section) === page).map((u) => <Notice key={u.section} {...u} />);
}
