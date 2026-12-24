/**
 * Pure helpers of the diagnostic logs card (Settings → Observability). The `diagnostics` section holds one optional log
 * server, drafted like an HTTP source; its secrets are `token` and `password`, reported on the view itself.
 */
import type { DiagnosticsTestResult, DiagnosticsValues, SettingsView } from "@jeffi/shared/protocol";
import { appPath } from "../../lib/base-url.ts";
import { emptySource, httpSource, secretChange, secretField, secretLabel, type SourceDraft, sourceDirty } from "./observability-lib.ts";
import { urlProblem } from "./owner-lib.ts";

export type DiagnosticsSettings = SettingsView<DiagnosticsValues>;

export const DIAGNOSTICS_CARD = {
	title: "Diagnostic logs",
	hint: "This app's own record for finding out why it failed: runs, model requests, tool calls, connections and errors, kept here for 7 days. Messages, answers, commands and tool results are never recorded.",
	urlLabel: "Send to a server (address)",
	urlHint: "The full address of any server that takes OpenTelemetry logs (OTLP). Empty: not sent.",
	urlExample: "http://victorialogs.lan:9428/insert/opentelemetry/v1/logs",
	auths: [{ id: "none", label: "No sign-in" }, { id: "bearer", label: "Bearer token" }, { id: "basic", label: "Username + password" }],
};

/** The server's answer and error text are shown cut to this. */
const ANSWER_MAX = 300;

/** Behind Home Assistant's ingress the app lives under a path prefix. */
export function logsUrl(loc?: { pathname?: string }): string {
	return appPath("/api/diagnostics/logs", loc);
}

export function diagnosticsDraft(view: DiagnosticsSettings): SourceDraft {
	const server = view.values.server;
	return server ? { ...emptySource(), url: server.url, auth: server.auth, account: server.user ?? "" } : emptySource();
}

/** No address: no server, so nothing is sent. */
export function diagnosticsValues(d: SourceDraft): DiagnosticsValues {
	return d.url.trim() === "" ? {} : { server: httpSource(d) };
}

export function diagnosticsSecrets(d: SourceDraft): Record<string, string | null> {
	const change = secretChange(d);
	return change === undefined ? {} : { [secretField(d.auth)!]: change };
}

export function diagnosticsDirty(view: DiagnosticsSettings, d: SourceDraft): boolean {
	return sourceDirty(diagnosticsDraft(view), d);
}

export function diagnosticsSecretStatus(view: DiagnosticsSettings, auth: string): { set: boolean; last4?: string } {
	const field = secretField(auth);
	return (field === undefined ? undefined : view.secrets?.[field]) ?? { set: false };
}

/** Why the draft cannot be saved, if it cannot (the server checks again). */
export function diagnosticsProblem(view: DiagnosticsSettings, d: SourceDraft): string | undefined {
	if (d.url.trim() === "") return undefined;
	const bad = urlProblem("Log server address", d.url);
	if (bad) return bad;
	const url = new URL(d.url.trim());
	if (url.search !== "" || url.hash !== "") return "Log server address: enter it without a ?query or #fragment.";
	if (url.username !== "" || url.password !== "") return "Log server address: put the sign-in in its own fields, not in the address.";
	if (d.auth === "basic" && d.account.trim() === "") return "Log server: enter the username.";
	const stored = diagnosticsSecretStatus(view, d.auth).set && !d.clearSecret;
	if (secretField(d.auth) !== undefined && d.secret.trim() === "" && !stored) return `Log server: enter the ${secretLabel(d.auth).toLowerCase()} (or choose "No sign-in").`;
	return undefined;
}

/** What the saved settings do. An imported section can name a sign-in whose secret is not here yet. */
export function diagnosticsStatus(view: DiagnosticsSettings): { text: string; tone: "green" | "amber" | "dim" } {
	const server = view.values.server;
	if (server === undefined) return { text: "Off: kept on this machine only", tone: "dim" };
	if (secretField(server.auth) !== undefined && !diagnosticsSecretStatus(view, server.auth).set) return { text: `Off: enter the ${secretLabel(server.auth).toLowerCase()}`, tone: "amber" };
	return { text: "On: new records are also sent to this server", tone: "green" };
}

const cut = (text: string): string => (text.length > ANSWER_MAX ? `${text.slice(0, ANSWER_MAX)}…` : text);

/** The line under Send test. The exporter gives a status only for a refusal. */
export function diagnosticsTestLine({ ok, status, body, error, ms }: DiagnosticsTestResult): { ok: boolean; message: string; time: string } {
	if (ok) return { ok, message: "The server took the test record", time: `${ms} ms` };
	if (status !== undefined) return { ok, message: `The server refused the test record: HTTP ${status}${body ? `, “${cut(body)}”` : ""}`, time: `${ms} ms` };
	return { ok, message: `The test record did not arrive: ${cut(error ?? "no answer")}`, time: ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s` };
}

/** The save bar's error line: each section that failed, by name. An error about a change no longer in the draft is dropped. */
export function saveErrors(sections: { name: string; dirty: boolean; error: string | undefined }[]): string | undefined {
	const failed = sections.filter((s) => s.dirty && s.error !== undefined).map((s) => `${s.name}: ${s.error!}`);
	return failed.length === 0 ? undefined : failed.join(" · ");
}
