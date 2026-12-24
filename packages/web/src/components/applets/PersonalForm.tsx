/** A person's own fields of one applet. What they typed stays until the server has it, however often the applet is read again. */
import type { AppletWeekday, MemberApplet } from "@jeffi/shared/protocol";
import { useEffect, useId, useState } from "react";
import { useController } from "../../hooks.ts";
import { type FieldValues, fieldsToSave, fieldValue, pendingEdits, WEEKDAYS } from "./applets-lib.ts";

const DAY = (day: AppletWeekday) => day.charAt(0).toUpperCase() + day.slice(1);

export function PersonalForm({ appletId, fields, saved }: { appletId: number; fields: MemberApplet["personalFields"]; saved: FieldValues }) {
	const ctl = useController();
	const [edits, setEdits] = useState<FieldValues>({});
	const [saving, setSaving] = useState(false);
	const [note, setNote] = useState<{ error: boolean; text: string }>();
	const id = useId();
	// Once the server has what was typed, a later change from elsewhere shows again.
	useEffect(() => setEdits((e) => pendingEdits(fields, e, saved)), [fields, saved]);

	const change = (key: string, value: string | AppletWeekday[]) => {
		setNote(undefined);
		setEdits((e) => ({ ...e, [key]: value }));
	};

	const save = async (event: React.FormEvent) => {
		event.preventDefault();
		setSaving(true);
		setNote(undefined);
		const r = await ctl.applets.saveFields(appletId, fieldsToSave(fields, edits, saved));
		setSaving(false);
		setNote(r.ok ? { error: false, text: "Saved." } : { error: true, text: `Not saved: ${r.error}` });
	};

	return (
		<form className="applet-box applet-form" onSubmit={(e) => void save(e)}>
			<p className="dim">Jeffi shows this only to you. The applet can use it and send it on.</p>
			<div className="applet-fields">
				{fields.map((field) => {
					const value = fieldValue(field, field.key in edits ? edits[field.key] : saved[field.key]);
					if (typeof value === "string") {
						return (
							<div key={field.key} className="applet-field">
								<label className="side-h applet-label" htmlFor={`${id}-${field.key}`}>
									{field.name}
								</label>
								{/* One line that grows: a long note wraps on a phone, and Enter saves as in any form. */}
								<textarea
									id={`${id}-${field.key}`}
									rows={1}
									maxLength={10_000}
									value={value}
									onChange={(e) => change(field.key, e.target.value)}
									onKeyDown={(e) => {
										if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
										e.preventDefault();
										e.currentTarget.form?.requestSubmit();
									}}
								/>
							</div>
						);
					}
					return (
						<fieldset key={field.key} className="applet-field">
							<legend className="side-h applet-label">{field.name}</legend>
							<div className="applet-days">
								{WEEKDAYS.map((day) => {
									const on = value.includes(day);
									return (
										<button key={day} type="button" className={`applet-day${on ? " on" : ""}`} aria-pressed={on} aria-label={DAY(day)} onClick={() => change(field.key, on ? value.filter((d) => d !== day) : [...value, day])}>
											<span className="day-long" aria-hidden="true">{DAY(day)}</span>
											<span className="day-short" aria-hidden="true">{DAY(day).slice(0, 2)}</span>
										</button>
									);
								})}
							</div>
						</fieldset>
					);
				})}
			</div>
			<div className="applet-save">
				<button type="submit" className="btn btn-primary" disabled={saving}>
					Save
				</button>
				<span className={note?.error ? "red" : "dim"} role="status">
					{note ? note.text : "Changes count from the next run."}
				</span>
			</div>
		</form>
	);
}
