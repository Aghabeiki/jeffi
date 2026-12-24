/** Settings → Models, "In use": the default model that chats use unless they have their own. */
import { useRef, useState } from "react";
import type { ModelChoice, ModelsView, ThinkingLevelName } from "@jeffi/shared/protocol";
import { useController } from "../../hooks.ts";
import { errorKind, formatPrice, formatTokens, modelLabel } from "./models-lib.ts";
import { ModelPicker } from "./ModelPicker.tsx";
import { TestResult, deepLink, useTest } from "./ModelShared.tsx";
import { Section } from "./owner-ui.tsx";

export function RolesSection({ view }: { view: ModelsView }) {
	return (
		<Section id="sec-roles" title="In use" hint="Chats and applets use this unless they have their own.">
			<ul className="roles">
				<DefaultRow view={view} />
			</ul>
		</Section>
	);
}

function DefaultRow({ view }: { view: ModelsView }) {
	const ctl = useController();
	const [picking, setPicking] = useState(() => deepLink("pick") === "default");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [test, runTest, clearTest] = useTest();
	const changeRef = useRef<HTMLButtonElement>(null);
	const info = view.default;
	const eff = info.effective;
	const model = view.catalog.find((c) => c.provider === eff.provider && c.id === eff.modelId);
	const levels = model?.thinkingLevels ?? [];
	const closePicker = () => {
		setPicking(false);
		changeRef.current?.focus();
	};

	const select = async (choice: ModelChoice) => {
		setBusy(true);
		setError(null);
		clearTest();
		const r = await ctl.selectModel(choice);
		setBusy(false);
		if (!r.ok) {
			const e = errorKind(r.error);
			setError(e.kind === "stale" ? "Settings changed elsewhere — reloaded, try again." : e.text);
			if (e.kind === "stale") void ctl.refreshModels();
		}
	};

	return (
		<li className={`role ${info.ready ? "" : "role-unready"}`} data-testid="role-default">
			<div className="role-label">
				<span className="role-name">Default</span>
			</div>
			<div className="role-value">
				<span className="role-model">
					<span className={`dot ${info.ready ? "dot-ok" : "dot-warn"}`} aria-hidden="true" />
					<span className="role-model-id" title={eff.modelId} data-testid="role-default-model">
						{modelLabel(view.catalog, eff.provider, eff.modelId)}
					</span>
				</span>
				{model && (
					<span className="role-meta dim">
						{formatTokens(model.contextWindow)} ctx · {formatPrice(model)}
						{model.reasoning ? " · reasoning" : ""}
						{model.image ? " · images" : ""}
					</span>
				)}
				{!info.ready && info.reason && (
					<span className="role-reason amber" role="note">
						{info.reason}
					</span>
				)}
				<span className="role-actions">
					<button
						ref={changeRef}
						type="button"
						className="btn btn-small"
						aria-expanded={picking}
						onClick={() => setPicking((x) => !x)}
						disabled={busy}
						data-testid="role-default-change"
					>
						{busy ? "Saving…" : "Change"}
					</button>
					{levels.length > 0 && (
						<label className="role-thinking">
							<span className="dim">thinking</span>
							<select
								value={eff.thinking ?? ""}
								disabled={busy}
								aria-label="Default thinking level"
								onChange={(e) => void select({ provider: eff.provider, modelId: eff.modelId, ...(e.target.value ? { thinking: e.target.value as ThinkingLevelName } : {}) })}
							>
								<option value="">default</option>
								{levels.map((l) => (
									<option key={l} value={l}>
										{l}
									</option>
								))}
							</select>
						</label>
					)}
					<button type="button" className="link-btn link-quiet" disabled={test === "busy"} onClick={() => void runTest(eff.provider, eff.modelId)} data-testid="role-default-test">
						Test
					</button>
					<TestResult result={test} />
				</span>
				{error && (
					<span className="role-reason red" role="alert">
						{error}
					</span>
				)}
			</div>
			{picking && (
				<ModelPicker
					catalog={view.catalog}
					current={eff}
					label="Default"
					showPrice
					onClose={closePicker}
					onPick={(m) => {
						closePicker();
						if (m === null) return;
						const keep = eff.thinking && m.thinkingLevels.includes(eff.thinking) ? { thinking: eff.thinking } : {};
						void select({ provider: m.provider, modelId: m.id, ...keep });
					}}
				/>
			)}
		</li>
	);
}
