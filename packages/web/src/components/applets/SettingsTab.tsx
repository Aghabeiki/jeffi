/** What the applet's version set, and what an admin can change without a new one: the model and the daily AI limit. */
import type { AppletDetail } from "@jeffi/shared/protocol";
import type { ReactNode } from "react";
import { useState } from "react";
import { useAppState, useController, useServerNow } from "../../hooks.ts";
import { copyText } from "../../lib/clipboard.ts";
import { formatTokens } from "../../lib/format.ts";
import type { MqttView } from "../settings/mqtt-lib.ts";
import { useSectionLoad } from "../settings/owner-ui.tsx";
import { AppletLimit } from "./AppletLimit.tsx";
import { AppletModelRow } from "./AppletModelRow.tsx";
import { ClearDialog } from "./AppletDialogs.tsx";
import { atDailyLimit, currentVersion } from "./header-lib.ts";
import { dueText } from "./overview-lib.ts";
import { filledInText, homeRows, type SettingRow, sizeText, STORE_MAX_BYTES, storedBytes, triggerRows } from "./settings-lib.ts";
import "./settings-tab.css";

export function Section({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section className="setting">
			<h2 className="side-h applet-label">{title}</h2>
			<div className="setting-body">{children}</div>
		</section>
	);
}

function Copy({ text }: { text: string }) {
	const [copied, setCopied] = useState(false);
	return (
		<button type="button" className="btn btn-small setting-copy" aria-label={`Copy ${text}`} onClick={() => void copyText(text).then(setCopied)}>
			{copied ? "Copied" : "Copy"}
		</button>
	);
}

const Rows = ({ rows }: { rows: SettingRow[] }) => (
	<dl className="setting-rows">
		{rows.map((row, i) => (
			<div key={i}>
				<dt className="dim">{row.label}</dt>
				<dd>
					{row.value}
					{row.copy && <Copy text={row.value} />}
					{row.note !== undefined && <span className="setting-note dim small">{row.note}</span>}
				</dd>
			</div>
		))}
	</dl>
);

function Secrets({ detail }: { detail: AppletDetail }) {
	const ctl = useController();
	if (detail.secrets.length === 0) {
		return (
			<p>
				none <span className="setting-note dim small">this applet does not ask for a key or password</span>
			</p>
		);
	}
	return (
		<ul className="setting-secrets">
			{detail.secrets.map(({ name, set }) => (
				<li key={name}>
					<span>{name}</span>
					<span className={set ? "green" : "amber"}>{set ? "set" : "not set"}</span>
					<button type="button" className="btn btn-small" aria-label={`${set ? "Change" : "Add"} the secret ${name}`} onClick={() => ctl.settingsOpen("applet_secrets", name)}>
						{set ? "Change" : "Add"}
					</button>
				</li>
			))}
		</ul>
	);
}

function Store({ detail, busy }: { detail: AppletDetail; busy: boolean }) {
	const now = useServerNow(60_000);
	const [asking, setAsking] = useState(false);
	const { store } = detail;
	const { people, bytes: privateBytes } = detail.personalStore;
	const apart = people > 0 && (
		<p className="dim small">
			Apart from this, stored privately for {people} {people === 1 ? "person" : "people"}: {sizeText(privateBytes)}.
		</p>
	);
	if (store.length === 0) {
		return (
			<>
				<p className="dim">empty</p>
				{apart}
			</>
		);
	}
	const bytes = storedBytes(store);
	return (
		<>
			<div className="setting-line">
				<span>
					{sizeText(bytes)} of 1 MB · {store.length} {store.length === 1 ? "key" : "keys"}
				</span>
				<span className="setting-meter" aria-hidden="true">
					<span style={{ width: `${Math.min(100, (bytes / STORE_MAX_BYTES) * 100)}%` }} />
				</span>
				<button type="button" className="btn setting-action" disabled={busy} onClick={() => setAsking(true)}>
					Clear
				</button>
			</div>
			<ul className="setting-keys applet-scroll">
				{store.map((entry) => (
					<li key={entry.key}>
						<span className="setting-key">{entry.key}</span>
						<span className="dim small">{entry.expiresAt === undefined ? "" : `expires ${dueText(entry.expiresAt, now)}`}</span>
						<span className="dim small">{sizeText(entry.bytes)}</span>
					</li>
				))}
			</ul>
			{apart}
			{asking && <ClearDialog detail={detail} busy={busy} onClose={() => setAsking(false)} />}
		</>
	);
}

export function SettingsTab({ detail, busy, onDelete }: { detail: AppletDetail; busy: boolean; onDelete: () => void }) {
	const version = currentVersion(detail);
	const { settings, forPerson } = version;
	const { timeoutMs, memoryMb, aiCalls, aiTokens } = settings.limits;
	const mqtt = useAppState((s) => s.settingsViews.mqtt) as MqttView | undefined;
	useSectionLoad("mqtt", mqtt !== undefined, useAppState((s) => s.conn.phase === "connected"));
	const triggers = triggerRows(settings, detail.slug, mqtt?.meta?.topic);
	// The header leads here at the limit, also when the version shown has no AI.
	const limit = detail.ai || atDailyLimit(detail);
	const personal = forPerson !== undefined && settings.personalFields.length > 0;
	return (
		<>
			<div className="settings-table">
				<Section title="Triggers">{triggers.length ? <Rows rows={triggers} /> : <p className="dim">none</p>}</Section>
				<Section title="Home Assistant">
					<Rows rows={homeRows(settings, detail.slug)} />
				</Section>
				{personal && (
					<Section title="Personal fields">
						<p>{settings.personalFields.map((f) => f.name).join(" · ")}</p>
						<p>
							{filledInText(detail.filledIn)} <span className="setting-note dim small">you see the count, never the content</span>
						</p>
					</Section>
				)}
				<Section title="Secrets">
					<Secrets detail={detail} />
				</Section>
				<Section title="Limits">
					<p>
						{timeoutMs / 1000} s per run · {memoryMb} MB · {detail.ai ? `AI ${aiCalls} calls / ${formatTokens(aiTokens)} tokens` : "no AI"}
					</p>
					<p className="dim small">
						{forPerson !== undefined && "Each person's part gets the same time and memory again. "}
						{detail.ai && forPerson !== undefined && "Each person adds up to 2 AI calls / 5k tokens. "}Up to 10 triggers wait.
					</p>
				</Section>
				{detail.ai && (
					<Section title="Model">
						<AppletModelRow detail={detail} busy={busy} />
					</Section>
				)}
				{limit && (
					<Section title="Daily AI limit">
						<AppletLimit detail={detail} busy={busy} />
					</Section>
				)}
				<Section title="Store">
					<Store detail={detail} busy={busy} />
				</Section>
			</div>
			<div className="setting-foot">
				<span className="dim small">
					Set by v{version.version}. {detail.ai ? "Only the model and the daily limit can be changed here." : limit ? "Only the daily limit can be changed here." : "To change it, ask the agent."}
				</span>
				<span className="setting-removes dim small">Removes versions, runs, store and entities.</span>
				<button type="button" className="btn btn-danger" onClick={onDelete}>
					Delete applet
				</button>
			</div>
		</>
	);
}
