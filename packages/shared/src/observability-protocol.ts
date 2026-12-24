/**
 * Settings → Observability: where the owner's VictoriaMetrics, VictoriaLogs and Beszel hub live and how the server signs
 * in to them. Everything is optional and there are no defaults; a source that is not set has no tool. Credentials are
 * write-only secrets: a view carries only `{ set, last4 }`, never a value. The section itself is saved and read
 * through the generic settings RPC (settings-protocol.ts); `observability_test` is the one imperative frame left.
 */
import type { SecretStatus } from "./owner-settings-protocol.ts";

export type ObservabilitySourceId = "victoriametrics" | "victorialogs" | "beszel";
export const OBSERVABILITY_SOURCE_IDS: readonly ObservabilitySourceId[] = ["victoriametrics", "victorialogs", "beszel"];

/** VictoriaMetrics and VictoriaLogs: no auth, a bearer token, or HTTP basic. */
export type HttpAuthKind = "none" | "bearer" | "basic";
/** Beszel (PocketBase): no auth, the owner's email + password (a token is fetched and renewed), or a ready PocketBase token. */
export type BeszelAuthKind = "none" | "password" | "token";

export interface ObservabilityHttpSource {
	url: string;
	auth: HttpAuthKind;
	/** Basic auth only. */
	user?: string;
}

export interface ObservabilityBeszelSource {
	url: string;
	auth: BeszelAuthKind;
	/** `password` auth only. */
	email?: string;
}

/** What is saved (`observability` section): absent source = no tool. */
export interface ObservabilityValues {
	victoriametrics?: ObservabilityHttpSource;
	victorialogs?: ObservabilityHttpSource;
	beszel?: ObservabilityBeszelSource;
}

/** One source in a view: its settings, which secrets are set, whether its tool is offered. */
export interface ObservabilitySourceView {
	id: ObservabilitySourceId;
	/** The saved settings; absent when the source is not configured. */
	values?: ObservabilityHttpSource | ObservabilityBeszelSource;
	/** Secret fields by field name (`token`, `password`) and their status. Names of the stored secrets are `observability/<vm|vl|beszel>/<field>`. */
	secrets: Record<string, SecretStatus & { name: string }>;
	/** The agent has this source's tool(s) right now. */
	active: boolean;
	/** Why a configured source is not active (e.g. basic auth without a password). */
	problem?: string;
}

/** The section's `meta`: one entry per source. */
export type ObservabilityMeta = { sources: ObservabilitySourceView[] };

/** Secret inputs of a test: a value is tried, nothing falls back to the saved settings. */
export interface ObservabilitySecretInput {
	token?: string;
	password?: string;
	clearToken?: boolean;
	clearPassword?: boolean;
}

export interface ObservabilityTestResult {
	source: ObservabilitySourceId;
	ok: boolean;
	/** One line, never a secret. */
	message: string;
	ms?: number;
}

export type ObservabilityClientFrame =
	/** A cheap call to one source with the saved settings (or, with `values`, the draft; saved secrets are used when none are given). */
	{ type: "observability_test"; reqId?: string; source: ObservabilitySourceId; values?: ObservabilityHttpSource | ObservabilityBeszelSource; secrets?: ObservabilitySecretInput };

export const OBSERVABILITY_FRAME_TYPES: ReadonlySet<string> = new Set(["observability_test"]);
