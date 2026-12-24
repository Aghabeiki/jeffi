/**
 * Settings → Applet secrets: the names the applets ask for and the values an admin types in. A value goes in and never
 * comes back: its field is not React state, and it is emptied when the value is saved and when the screen closes.
 */
import type { AppletSecretView } from "@jeffi/shared/protocol";
import { useEffect, useRef, useState } from "react";
import { useAppState, useController } from "../../hooks.ts";
import { deleteQuestion, entryError, targetAfterSave, usedByText } from "./applet-secrets-lib.ts";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { Pane } from "./Pane.tsx";
import "./applet-secrets.css";

function Row({ secret, busy, onEnter }: { secret: AppletSecretView; busy: boolean; onEnter: () => void }) {
	const ctl = useController();
	const [error, setError] = useState<string>();
	const { name, set } = secret;
	const remove = async () => {
		setError(undefined);
		const r = await ctl.applets.deleteSecret(name);
		if (r && !r.ok) setError(r.error);
	};
	return (
		<li className="secret-row" data-secret={name}>
			<strong className="secret-name">{name}</strong>
			<span className={`secret-state ${set ? "green" : "amber"}`}>{set ? "set" : "not set"}</span>
			<span className="secret-used dim">
				{secret.usedBy.length > 0 && "used by "}
				{usedByText(secret)}
			</span>
			<span className="secret-actions">
				<button type="button" className="btn btn-small" aria-label={`${set ? "Replace" : "Add"} ${name}`} disabled={busy} onClick={onEnter}>
					{set ? "Replace" : "Add"}
				</button>
				{set && (
					<ConfirmButton triggerClassName="btn btn-small btn-deny" question={deleteQuestion(secret)} verb="Yes, delete" disabled={busy} onConfirm={() => void remove()} testId={`secret-delete-${name}`}>
						Delete <span className="sr-only">{name}</span>
					</ConfirmButton>
				)}
			</span>
			{error !== undefined && (
				<span className="secret-error red" role="alert">
					{error}
				</span>
			)}
		</li>
	);
}

/** `target`: the listed secret the value is for; without one the name is typed too. Each has a form of its own. */
function SecretForm({ target, list, busy, focus, onDone }: { target?: string; list?: AppletSecretView[]; busy: boolean; focus: number; onDone: () => void }) {
	const ctl = useController();
	const name = useRef<HTMLInputElement>(null);
	const value = useRef<HTMLInputElement>(null);
	const [error, setError] = useState<string>();
	useEffect(() => {
		if (!focus) return;
		// Two frames on: the dialog that has just opened puts its own focus on the next one.
		let frame = requestAnimationFrame(() => {
			frame = requestAnimationFrame(() => value.current?.focus());
		});
		return () => cancelAnimationFrame(frame);
	}, [focus]);
	const save = async () => {
		const wanted = target ?? name.current?.value.trim() ?? "";
		const typed = value.current?.value ?? "";
		const refused = entryError(list, target, wanted, typed);
		setError(refused);
		if (refused) return;
		const r = await ctl.applets.setSecret(wanted, typed);
		if (!r) return;
		if (!r.ok) return setError(r.error);
		if (value.current) value.current.value = "";
		if (name.current) name.current.value = "";
		onDone();
	};
	const verb = list?.find((s) => s.name === target)?.set ? "Replace" : "Add";
	return (
		<section>
			<h3 className="side-h secret-form-title">{target === undefined ? "Add a secret" : `${verb} ${target}`}</h3>
			<form
				className="secret-form"
				autoComplete="off"
				onSubmit={(e) => {
					e.preventDefault();
					void save();
				}}
			>
				<label className="secret-field">
					<span className="side-h">Name</span>
					<input ref={name} type="text" autoComplete="off" spellCheck={false} autoCapitalize="off" maxLength={64} readOnly={target !== undefined} defaultValue={target ?? ""} placeholder="for example city_api_key" />
				</label>
				<label className="secret-field">
					<span className="side-h">Key or password</span>
					<input ref={value} type="password" autoComplete="new-password" data-1p-ignore data-lpignore="true" placeholder="Paste it here" />
				</label>
				<button type="submit" className="btn btn-primary" disabled={busy || (target === undefined && !list)}>
					{verb}
				</button>
				{target !== undefined && (
					<button type="button" className="btn" onClick={onDone}>
						Cancel
					</button>
				)}
				{error !== undefined && (
					<p className="secret-error red" role="alert">
						{error}
					</p>
				)}
				<p className="secret-hint dim small">After you add it, nobody can see it again, not even you. You can only replace or delete it.</p>
			</form>
		</section>
	);
}

export function AppletSecretsScreen() {
	const ctl = useController();
	const secrets = useAppState((s) => s.applets.secrets);
	const wanted = useAppState((s) => s.secretFocus);
	const [target, setTarget] = useState(wanted);
	/** Counts the presses that lead to the value field. */
	const [focus, setFocus] = useState(wanted === undefined ? 0 : 1);
	/** The name a form was just closed for: its row's button gets the focus back. */
	const [back, setBack] = useState<{ name: string }>();
	useEffect(() => {
		// Only a focus that went with the form: one that is somewhere else stays there.
		if (!back || (document.activeElement && document.activeElement !== document.body)) return;
		const row = document.querySelector<HTMLElement>(`[data-secret="${CSS.escape(back.name)}"] button`);
		(row ?? document.querySelector<HTMLElement>(".secret-form input"))?.focus();
	}, [back]);
	const list = secrets?.list;
	const busy = (name: string) => !!secrets?.busy?.includes(name);
	return (
		<Pane testId="applet-secrets">
			<div className="settings-main">
				<p>Approved applets can read these.</p>
				{secrets?.error !== undefined && (
					<div className="secret-failed" role="alert">
						<span className="red">Could not load: {secrets.error}</span>
						<button type="button" className="btn btn-small" onClick={() => void ctl.applets.readSecrets()}>
							Retry
						</button>
					</div>
				)}
				{!list ? (
					secrets?.error === undefined && (
						<p className="dim" role="status">
							Loading…
						</p>
					)
				) : list.length === 0 ? (
					<p className="dim">No secrets yet.</p>
				) : (
					<ul className="secret-list">
						{list.map((secret) => (
							<Row
								key={secret.name}
								secret={secret}
								busy={busy(secret.name)}
								onEnter={() => {
									setTarget(secret.name);
									setFocus((n) => n + 1);
								}}
							/>
						))}
					</ul>
				)}
				<SecretForm key={target ?? ""} target={target} list={list} busy={target !== undefined && busy(target)} focus={target === undefined ? 0 : focus} onDone={() => {
					setTarget((open) => targetAfterSave(open, target));
					if (target !== undefined) setBack({ name: target });
				}} />
			</div>
		</Pane>
	);
}
