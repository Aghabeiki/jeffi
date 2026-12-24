/**
 * Events to the owner's log server: OTLP over HTTP with protobuf, through the official OpenTelemetry exporter. The
 * exporter's retries cover only about 8 to 10 seconds of a server that is down, then that batch is dropped, as is what
 * no longer fits its bounded queue; the daily files still have the records. Nothing here waits for the server, except
 * the owner's Send test.
 */
import type { DiagnosticsClientFrame, DiagnosticsTestResult } from "@jeffi/shared/protocol";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-proto";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor, InMemoryLogRecordExporter, LoggerProvider, type LogRecordProcessor, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { draftSecrets } from "../observability/api.ts";
import type { SettingsStore } from "../store/settings.ts";
import type { DiagnosticEvent } from "./events.ts";
import { DIAGNOSTICS_SECRETS, DIAGNOSTICS_SECTION, logServer } from "./settings.ts";

const SEVERITY = { info: 9, warn: 13, error: 17 } as const;
const TIMEOUT_MS = 10_000;
const BODY_MAX = 2_000;
/** Without it the records are named after the path Node was started with. */
const RESOURCE = resourceFromAttributes({ "service.name": "jeffi" });

type Server = { url: string; authorization?: string };

/**
 * The address is always passed, so the exporter's environment variables do not choose it. A sign-in of ours wins over
 * theirs; with "no sign-in", `OTEL_EXPORTER_OTLP_*HEADERS` set on this process still adds its headers.
 */
const exporterFor = ({ url, authorization }: Server): OTLPLogExporter => new OTLPLogExporter({ url, headers: authorization === undefined ? {} : { authorization }, timeoutMillis: TIMEOUT_MS });

function emit(provider: LoggerProvider, at: number, event: DiagnosticEvent): void {
	const { level, ...fields } = event;
	const attributes = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Record<string, string | number | boolean | string[]>;
	provider.getLogger("jeffi").emit({ timestamp: at, severityNumber: SEVERITY[level], severityText: level, body: event.event, attributes });
}

export class LogSender {
	#provider: LoggerProvider | undefined;
	/** The server the provider was built for. */
	#target = "";
	#unsubscribe: (() => void)[] = [];

	/** Send to the server the settings name, and follow their changes. */
	follow(settings: SettingsStore): void {
		const apply = () => this.#apply(logServer(settings.value(DIAGNOSTICS_SECTION), (name) => settings.secrets.get(name))?.config);
		this.#unsubscribe = [settings.onChange(DIAGNOSTICS_SECTION, apply), settings.secrets.onChange(apply)];
		apply();
	}

	send(at: number, event: DiagnosticEvent): void {
		if (this.#provider) emit(this.#provider, at, event);
	}

	close(): void {
		for (const unsubscribe of this.#unsubscribe.splice(0)) unsubscribe();
		this.#apply(undefined);
	}

	#apply(server: Server | undefined): void {
		const target = server ? JSON.stringify(server) : "";
		if (target === this.#target) return;
		this.#target = target;
		// Sends what is queued in the background; a server that does not answer is not waited for.
		void this.#provider?.shutdown().catch(() => undefined);
		const processors: LogRecordProcessor[] = server ? [new BatchLogRecordProcessor({ exporter: exporterFor(server) })] : [];
		this.#provider = server && new LoggerProvider({ resource: RESOURCE, processors });
	}
}

/** One record through the same exporter to the saved server, or to the typed one before it is saved, and what it answered. */
export async function sendTest(settings: SettingsStore, redact: (text: string) => string, draft: Pick<DiagnosticsClientFrame, "values" | "secrets"> = {}): Promise<DiagnosticsTestResult> {
	const started = performance.now();
	const ms = () => Math.round(performance.now() - started);
	let values = settings.value(DIAGNOSTICS_SECTION);
	let secrets = (name: string) => settings.secrets.get(name);
	let scrub = (text: string) => text;
	if (draft.values !== undefined) {
		values = DIAGNOSTICS_SECTION.parse({ server: draft.values });
		const typed = draftSecrets((field) => DIAGNOSTICS_SECRETS[field], draft.secrets, undefined, secrets);
		secrets = typed.get;
		scrub = typed.scrub;
	}
	const server = logServer(values, secrets);
	if (!server?.config) return { ok: false, error: server?.problem ?? "no log server is set", ms: ms() };
	const { authorization } = server.config;
	const memory = new InMemoryLogRecordExporter();
	const provider = new LoggerProvider({ resource: RESOURCE, processors: [new SimpleLogRecordProcessor({ exporter: memory })] });
	emit(provider, Date.now(), { event: "test", level: "info" });
	await provider.forceFlush();
	const exporter = exporterFor(server.config);
	const result = await new Promise<Parameters<Parameters<OTLPLogExporter["export"]>[1]>[0]>((resolve) => exporter.export(memory.getFinishedLogRecords(), resolve));
	await Promise.all([provider.shutdown(), exporter.shutdown()]);
	if (result.code === 0) return { ok: true, ms: ms() };
	const { code, data, message } = (result.error ?? {}) as { code?: unknown; data?: unknown; message?: string };
	// A server may echo the sign-in back.
	const clean = (text: string) => redact(scrub([authorization, authorization?.split(" ")[1]].reduce<string>((out, secret) => (secret ? out.replaceAll(secret, "[redacted]") : out), text))).slice(0, BODY_MAX);
	return {
		ok: false,
		...(typeof code === "number" ? { status: code } : {}),
		...(typeof data === "string" ? { body: clean(data) } : {}),
		error: clean(message ?? "the export failed"),
		ms: ms(),
	};
}
