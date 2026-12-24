/**
 * Settings → Observability: the log server the agent's own events are also sent to (OTLP over HTTP). The section is
 * saved and read through the generic settings RPC (settings-protocol.ts); its token and password are write-only secrets
 * (`token`, `password`). Admins only.
 */
import type { ObservabilityHttpSource, ObservabilitySecretInput } from "./observability-protocol.ts";

/** What is saved (`diagnostics` section): no `server` = nothing leaves the machine. */
export interface DiagnosticsValues {
	/** The full address of the server's OTLP logs endpoint, and how to sign in. */
	server?: ObservabilityHttpSource;
}

/** The server's answer to one test record. The exporter gives status and body only for a refusal. */
export interface DiagnosticsTestResult {
	ok: boolean;
	status?: number;
	body?: string;
	error?: string;
	/** How long the test took. */
	ms: number;
}

/** Send one record to the saved server (or, with `values`, the draft; a secret left empty means the saved one). Ack data: DiagnosticsTestResult. */
export type DiagnosticsClientFrame = { type: "diagnostics_test"; reqId?: string; values?: ObservabilityHttpSource; secrets?: ObservabilitySecretInput };
