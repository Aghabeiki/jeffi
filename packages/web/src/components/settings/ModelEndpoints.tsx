/** Settings → Models, "Endpoints": custom endpoints (status line, inline editor, discovery, limit pins, key reuse consent). */
import { useEffect, useId, useRef, useState } from "react";
import type { EndpointApi, EndpointInfo, ModelsView } from "@jeffi/shared/protocol";
import { useController } from "../../hooks.ts";
import {
	API_LABELS,
	canConnect,
	changedTarget,
	DEFAULT_CONTEXT_WINDOW,
	DEFAULT_MAX_TOKENS,
	draftsFor,
	endpointStatusLine,
	errorKind,
	isPlainHttp,
	limitSources,
	maskedKey,
	needsReuse,
	parseIds,
	type PinDraft,
	pinDraft,
	pinsPayload,
	pinsProblem,
	reportedEfforts,
} from "./models-lib.ts";
import { TestResult, deepLink, useTest } from "./ModelShared.tsx";
import { Section } from "./owner-ui.tsx";

// ------------------------------------------------------------------ custom endpoints

export function EndpointsSection({ view }: { view: ModelsView }) {
	const [open, setOpen] = useState<string | null>(() => deepLink("endpoint"));
	// The add form unmounts once the endpoint exists; its "Connected" notice moves to the endpoint's editor.
	const [flash, setFlash] = useState<{ id: string; text: string } | null>(null);
	return (
		<Section
			id="sec-endpoints"
			title="Custom endpoints"
			hint="Anything that speaks the OpenAI API: llama.cpp, Ollama, vLLM, LM Studio, a gateway. Models are discovered from <base>/models."
			action={
				open !== "new" ? (
					<button type="button" className="btn btn-small btn-primary" onClick={() => setOpen("new")} data-testid="add-endpoint">
						+ Add endpoint
					</button>
				) : undefined
			}
		>
			<ul className="endpoints">
				{open === "new" && (
					<li className="endpoint endpoint-open">
						<EndpointEditor
							setup
							onCancel={() => setOpen(null)}
							onSaved={(id, text) => {
								setFlash({ id, text });
								setOpen(id);
							}}
						/>
					</li>
				)}
				{view.endpoints.map((e) => (
					<li key={e.id} className={`endpoint ${open === e.id ? "endpoint-open" : ""}`} data-testid={`endpoint-${e.id}`}>
						<EndpointRowView endpoint={e} expanded={open === e.id} onToggle={() => setOpen(open === e.id ? null : e.id)} />
						{open === e.id && <EndpointEditor endpoint={e} initialNotice={flash?.id === e.id ? flash.text : null} onCancel={() => setOpen(null)} onSaved={() => undefined} onDeleted={() => setOpen(null)} />}
					</li>
				))}
				{view.endpoints.length === 0 && open !== "new" && <li className="settings-empty dim">No custom endpoint.</li>}
			</ul>
		</Section>
	);
}

function EndpointRowView({ endpoint, expanded, onToggle }: { endpoint: EndpointInfo; expanded: boolean; onToggle: () => void }) {
	return (
		<>
			<button type="button" className="endpoint-row" aria-expanded={expanded} onClick={onToggle} data-testid="custom-endpoint-row-btn">
				<span className="endpoint-name">
					{endpoint.name}
					{endpoint.insecure && <span className="src-badge src-http" title="Plain http to a private address, confirmed">http</span>}
				</span>
				<span className="endpoint-status" data-testid="custom-endpoint-status">
					{endpointStatusLine(endpoint)}
				</span>
			</button>
		</>
	);
}

/**
 * The custom endpoint editor, with a name and the API flavour (this app holds several
 * endpoints) and the plain-http confirmation. Connect validates the URL, discovers models from `<base>/models`
 * (reported metadata wins over typed ids; a failed connect changes nothing) and saves. The limits form saves pins only.
 */
function EndpointEditor({
	endpoint,
	setup = false,
	initialNotice = null,
	onCancel,
	onSaved,
	onDeleted,
}: {
	endpoint?: EndpointInfo;
	setup?: boolean;
	initialNotice?: string | null;
	onCancel: () => void;
	onSaved: (id: string, notice: string) => void;
	onDeleted?: () => void;
}) {
	const ctl = useController();
	const baseUrl0 = endpoint?.baseUrl ?? "";
	const [name, setName] = useState(endpoint?.name ?? "");
	const [baseUrl, setBaseUrl] = useState(baseUrl0);
	const [api, setApi] = useState<EndpointApi>(endpoint?.api ?? "openai-completions");
	const [auth, setAuth] = useState<"keyless" | "apiKey">(endpoint?.auth ?? "apiKey");
	const [key, setKey] = useState("");
	const [reuseKey, setReuseKey] = useState(false);
	const [allowInsecure, setAllowInsecure] = useState(endpoint?.insecure ?? false);
	const [needsConfirm, setNeedsConfirm] = useState(false);
	const [manualModels, setManualModels] = useState((endpoint?.manualModels ?? []).join(", "));
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(initialNotice);
	const urlRef = useRef<HTMLInputElement>(null);
	const nameRef = useRef<HTMLInputElement>(null);
	useEffect(() => (setup ? nameRef : urlRef).current?.focus(), [setup]);
	useEffect(() => () => setKey(""), []);

	const keyPresent = endpoint?.key.set === true && endpoint.auth === "apiKey";
	const connectState = { baseUrl, baseUrl0, name, auth, key, keyPresent, keyReuseRequired: endpoint?.keyReuseRequired ?? false, reuseKey };
	const ready = canConnect(connectState);
	const http = isPlainHttp(baseUrl);

	const models = endpoint?.models ?? [];
	const [drafts, setDrafts] = useState<Record<string, PinDraft>>(() => draftsFor(models));
	const [baseline, setBaseline] = useState(() => JSON.stringify(pinsPayload(draftsFor(models))));
	const [pinsBusy, setPinsBusy] = useState(false);
	const [pinsError, setPinsError] = useState<string | null>(null);
	// A reconnect brings new models: reseed the rows that are not being edited.
	const modelIds = models.map((m) => m.id).join("\n");
	useEffect(() => {
		setDrafts((prev) => Object.fromEntries(models.map((m) => [m.id, prev[m.id] ?? pinDraft(m.pins)])));
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [modelIds]);
	const draftOf = (id: string): PinDraft => drafts[id] ?? pinDraft(models.find((m) => m.id === id)?.pins);
	const setDraft = (id: string, patch: Partial<PinDraft>) => setDrafts((prev) => ({ ...prev, [id]: { ...draftOf(id), ...patch } }));
	const current = Object.fromEntries(models.map((m) => [m.id, draftOf(m.id)]));
	const dirty = JSON.stringify(pinsPayload(current)) !== baseline;

	const connect = async () => {
		if (busy || pinsBusy || !ready) return;
		setBusy(true);
		setError(null);
		setNotice(null);
		const secret = key.trim();
		const r = await ctl.saveEndpoint({
			...(endpoint ? { id: endpoint.id } : {}),
			name: name.trim(),
			baseUrl: baseUrl.trim(),
			api,
			auth,
			manualModels: parseIds(manualModels),
			...(auth === "apiKey" && secret ? { key: secret } : {}),
			...(reuseKey ? { reuseKey: true } : {}),
			...(http && allowInsecure ? { allowInsecure: true } : {}),
		});
		setBusy(false);
		if (!r.ok) {
			const e = errorKind(r.error);
			if (e.kind === "confirm_insecure") setNeedsConfirm(true);
			setError(e.kind === "stale" ? "Settings changed elsewhere. Reload configuration and retry." : e.text);
			return;
		}
		setKey("");
		setReuseKey(false);
		const data = r.data;
		const text = data.note ? data.note : `Connected · ${data.discovered} model${data.discovered === 1 ? "" : "s"} discovered`;
		setNotice(text);
		onSaved(data.endpointId, text);
	};

	const savePins = async () => {
		if (pinsBusy || busy || !dirty || !endpoint) return;
		const problem = pinsProblem(current);
		if (problem) return setPinsError(problem);
		setPinsBusy(true);
		setPinsError(null);
		const payload = pinsPayload(current);
		const r = await ctl.saveEndpointLimits(endpoint.id, payload);
		setPinsBusy(false);
		if (!r.ok) {
			const e = errorKind(r.error);
			return setPinsError(e.kind === "stale" ? "Settings changed elsewhere. Reload configuration and retry." : e.text);
		}
		setBaseline(JSON.stringify(payload));
	};

	const disconnect = async () => {
		if (!endpoint) return;
		setBusy(true);
		const r = await ctl.deleteEndpoint(endpoint.id);
		setBusy(false);
		if (!r.ok) setError(errorKind(r.error).text);
		else onDeleted?.();
	};

	const [test, runTest] = useTest();
	const formId = useId();

	return (
		<div
			className="ep-editor"
			data-testid="custom-endpoint-editor"
			onKeyDown={(e) => {
				if (e.key === "Escape" && !busy) {
					e.preventDefault();
					e.nativeEvent.preventDefault();
					onCancel();
				}
			}}
		>
			<div className="ep-grid">
				<label className="ep-field" htmlFor={`${formId}-name`}>
					Name
				</label>
				<input
					id={`${formId}-name`}
					ref={nameRef}
					type="text"
					value={name}
					onChange={(e) => setName(e.target.value)}
					placeholder="e.g. Lab GPU"
					disabled={busy}
					data-testid="custom-name-input"
					autoComplete="off"
				/>
				<label className="ep-field" htmlFor={`${formId}-url`}>
					Base URL
				</label>
				<input
					id={`${formId}-url`}
					ref={urlRef}
					type="text"
					inputMode="url"
					value={baseUrl}
					onChange={(e) => {
						setBaseUrl(e.target.value);
						setNeedsConfirm(false);
					}}
					placeholder="Base URL, e.g. http://localhost:11434/v1"
					aria-label="Custom endpoint base URL"
					disabled={busy}
					data-testid="custom-baseurl-input"
					autoComplete="off"
					spellCheck={false}
				/>
				<label className="ep-field" htmlFor={`${formId}-ids`}>
					Model IDs
				</label>
				<input
					id={`${formId}-ids`}
					type="text"
					value={manualModels}
					onChange={(e) => setManualModels(e.target.value)}
					placeholder="Model IDs, comma-separated — optional, needed when the endpoint has no /models list"
					aria-label="Custom endpoint model IDs"
					disabled={busy}
					data-testid="custom-models-input"
					autoComplete="off"
					spellCheck={false}
				/>
				<label className="ep-field" htmlFor={`${formId}-api`}>
					API
				</label>
				<select id={`${formId}-api`} value={api} onChange={(e) => setApi(e.target.value as EndpointApi)} disabled={busy} data-testid="custom-api">
					{(Object.keys(API_LABELS) as EndpointApi[]).map((a) => (
						<option key={a} value={a}>
							{API_LABELS[a]}
						</option>
					))}
				</select>
				<label className="ep-field" htmlFor={`${formId}-auth`}>
					Authentication
				</label>
				<select
					id={`${formId}-auth`}
					aria-label="Custom endpoint authentication"
					data-testid="custom-auth-mode"
					value={auth}
					disabled={busy || pinsBusy}
					onChange={(e) => {
						setAuth(e.target.value as "keyless" | "apiKey");
						setReuseKey(false);
					}}
				>
					<option value="keyless">Keyless</option>
					<option value="apiKey">API key</option>
				</select>
				{auth === "apiKey" && (
					<>
						<label className="ep-field" htmlFor={`${formId}-key`}>
							Key{keyPresent ? <span className="dim"> {maskedKey(endpoint!.key)}</span> : null}
						</label>
						<input
							id={`${formId}-key`}
							type="password"
							value={key}
							onChange={(e) => setKey(e.target.value)}
							placeholder={keyPresent ? "Leave blank to keep effective key" : "API key"}
							aria-label="Custom endpoint API key"
							data-testid="custom-key-input"
							disabled={busy || pinsBusy}
							autoComplete="off"
							spellCheck={false}
							onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), void connect())}
						/>
					</>
				)}
			</div>
			{needsReuse(connectState) && (
				<label className="ep-check">
					<input type="checkbox" data-testid="custom-reuse-key" checked={reuseKey} onChange={(e) => setReuseKey(e.target.checked)} /> Allow reuse of the effective existing key for this URL
					{changedTarget(connectState) ? <span className="dim"> (it was entered for {baseUrl0})</span> : null}
				</label>
			)}
			{http && (
				<label className={`ep-check ${needsConfirm && !allowInsecure ? "ep-check-attn" : ""}`}>
					<input type="checkbox" data-testid="custom-allow-http" checked={allowInsecure} onChange={(e) => setAllowInsecure(e.target.checked)} /> Allow plain http — this address is on my own
					machine or network
				</label>
			)}
			<div className="ep-actions">
				<button type="button" className="btn btn-small btn-primary" onClick={() => void connect()} disabled={busy || pinsBusy || !ready} data-testid="custom-save">
					{busy ? "Connecting…" : "Connect"}
				</button>
				<button type="button" className="btn btn-small" onClick={onCancel} disabled={busy} data-testid="custom-cancel">
					Cancel
				</button>
				{endpoint && (
					<button type="button" className="btn btn-small btn-ghost link-danger" onClick={() => void disconnect()} disabled={busy || pinsBusy} data-testid="custom-delete">
						Disconnect
					</button>
				)}
				{endpoint && models.length > 0 && (
					<span className="ep-test">
						<button type="button" className="btn btn-small" disabled={test === "busy" || busy} onClick={() => void runTest(endpoint.id)} data-testid="custom-test">
							Test connection
						</button>
						<TestResult result={test} />
					</span>
				)}
			</div>
			{notice && (
				<p className="ep-notice" role="status" data-testid="custom-notice">
					{notice}
				</p>
			)}
			{error && (
				<p role="alert" data-testid="custom-error" className="ep-error">
					{error}
				</p>
			)}
			{(error || pinsError) && (
				<button type="button" className="link-btn link-quiet ep-reload" data-testid="custom-reload" onClick={() => void ctl.refreshModels()}>
					Reload configuration
				</button>
			)}
			{!setup && endpoint && models.length > 0 && (
				<div className="ep-pins" data-testid="custom-pins">
					<div className="ep-pins-head" aria-hidden="true">
						<span>model</span>
						<span>context</span>
						<span>output</span>
						<span>$ in / out per M</span>
						<span>capabilities</span>
					</div>
					<div className="ep-pins-rows">
						{models.map((m) => {
							const d = draftOf(m.id);
							return (
								<div key={m.id} className="ep-pin" data-testid={`custom-pin-row-${m.id.replace(/[^a-z0-9-]/gi, "_")}`}>
									<span className="ep-pin-id" title={m.id}>
										{m.id}
										{m.manual ? <span className="dim"> · typed</span> : null}
										<span className="ep-pin-src">{limitSources(m, d)}</span>
									</span>
									<input
										type="text"
										inputMode="numeric"
										value={d.context}
										onChange={(e) => setDraft(m.id, { context: e.target.value })}
										placeholder={String(m.reported.contextWindow ?? DEFAULT_CONTEXT_WINDOW)}
										aria-label={`${m.id} context window in tokens`}
										disabled={pinsBusy}
									/>
									<input
										type="text"
										inputMode="numeric"
										value={d.maxTokens}
										onChange={(e) => setDraft(m.id, { maxTokens: e.target.value })}
										placeholder={String(m.reported.maxTokens ?? DEFAULT_MAX_TOKENS)}
										aria-label={`${m.id} max output tokens`}
										disabled={pinsBusy}
									/>
									<span className="ep-pin-cost">
										<input
											type="text"
											inputMode="decimal"
											value={d.costInput}
											onChange={(e) => setDraft(m.id, { costInput: e.target.value })}
											placeholder="in $"
											aria-label={`${m.id} input price, dollars per million tokens`}
											disabled={pinsBusy}
										/>
										<input
											type="text"
											inputMode="decimal"
											value={d.costOutput}
											onChange={(e) => setDraft(m.id, { costOutput: e.target.value })}
											placeholder="out $"
											aria-label={`${m.id} output price, dollars per million tokens`}
											disabled={pinsBusy}
										/>
									</span>
									<span className="ep-pin-caps">
										<select value={d.reasoning} onChange={(e) => setDraft(m.id, { reasoning: e.target.value as PinDraft["reasoning"] })} aria-label={`${m.id} reasoning effort support`} disabled={pinsBusy}>
											<option value="">Reasoning: {m.reported.reasoning ? "reported yes" : "use reported"}</option>
											<option value="on">Reasoning: supported</option>
											<option value="off">Reasoning: not supported</option>
										</select>
										<select value={d.image} onChange={(e) => setDraft(m.id, { image: e.target.value as PinDraft["image"] })} aria-label={`${m.id} image input`} disabled={pinsBusy}>
											<option value="">Images: {m.reported.image ? "reported yes" : "use reported"}</option>
											<option value="on">Images: accepted</option>
											<option value="off">Images: text only</option>
										</select>
										<input
											type="text"
											value={d.efforts}
											onChange={(e) => setDraft(m.id, { efforts: e.target.value })}
											placeholder={reportedEfforts(m.reported) ? `Thinking: ${reportedEfforts(m.reported)}` : "Thinking levels"}
											aria-label={`${m.id} thinking levels`}
											disabled={pinsBusy}
											autoComplete="off"
											autoCapitalize="none"
											spellCheck={false}
										/>
									</span>
								</div>
							);
						})}
					</div>
					<div className="ep-pins-foot">
						{pinsError && (
							<p role="alert" data-testid="custom-pins-error" className="ep-error">
								{pinsError}
							</p>
						)}
						<button type="button" className="link-btn" onClick={() => void savePins()} disabled={pinsBusy || !dirty} data-testid="custom-pins-save">
							{pinsBusy ? "Saving…" : "Save limits"}
						</button>
					</div>
				</div>
			)}
			<div className="ep-help dim" data-testid="custom-help">
				{!setup && models.length > 0 && (
					<p>
						Limit pins do not resize the backend's context. Blank uses the reported limits, then the fallback ({DEFAULT_CONTEXT_WINDOW} context / {DEFAULT_MAX_TOKENS} output). Without a price the
						cost is shown as unpriced, not $0.
					</p>
				)}
				<p>Reasoning support is a capability declaration; “off” may not disable a backend's default thinking.</p>
				{!setup && models.length > 0 && <p>Thinking levels are the server's words, such as none, low, high. “none” means thinking can be switched off.</p>}
				<p>The key is bound to this URL and is not sent elsewhere without your consent.</p>
			</div>
		</div>
	);
}
