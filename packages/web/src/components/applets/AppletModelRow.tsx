/** The model and thinking effort of one applet's `ai` calls: the default, or its own. */
import type { AppletDetail, ModelPick, ThinkingLevelName } from "@jeffi/shared/protocol";
import { useState } from "react";
import { useAppState, useController } from "../../hooks.ts";
import { ModelPicker } from "../settings/ModelPicker.tsx";
import { modelChange } from "../settings/models-lib.ts";
import "../settings/settings.css";
import { effortChange, modelView } from "./model-lib.ts";

export function AppletModelRow({ detail, busy }: { detail: AppletDetail; busy: boolean }) {
	const ctl = useController();
	const chatModels = useAppState((s) => s.chatModels);
	const [picking, setPicking] = useState(false);
	const [error, setError] = useState<string>();
	if (!chatModels) return <p className="dim">…</p>;
	const view = modelView(detail, chatModels);
	const save = async (change: { model?: ModelPick | null; thinking?: ThinkingLevelName | null }) => {
		setError(undefined);
		const r = await ctl.applets.setModel(detail.id, change);
		if (r && !r.ok) setError(r.error);
	};
	return (
		<>
			<div className="setting-line">
				<span className={view.gone ? "amber" : undefined}>
					{view.gone && <span aria-hidden="true">▲ </span>}
					{view.name}
					{view.gone && <span className="sr-only"> (not available)</span>}
				</span>
				{view.levels.length > 0 && (
					<label className="role-thinking">
						<span className="dim">thinking</span>
						<select value={detail.ownThinking ?? ""} aria-label="Thinking level" disabled={busy} onChange={(e) => void save(effortChange(e.target.value))}>
							<option value="">default</option>
							{view.levels.map((level) => (
								<option key={level} value={level}>
									{level}
								</option>
							))}
						</select>
					</label>
				)}
				<button type="button" className="btn setting-action" aria-expanded={picking} aria-label="Change the model" disabled={busy} onClick={() => setPicking(!picking)}>
					Change
				</button>
			</div>
			{picking && (
				<div className="setting-picker">
					<ModelPicker
						catalog={chatModels.catalog}
						current={detail.ownModel}
						label="this applet"
						defaultName={chatModels.default.name}
						onPick={(model) => {
							setPicking(false);
							void save(modelChange(model, detail.ownThinking));
						}}
						onClose={() => setPicking(false)}
					/>
				</div>
			)}
			{error !== undefined && (
				<p className="red" role="alert">
					{error}
				</p>
			)}
			<p className="dim small">Counts from the next run.</p>
		</>
	);
}
