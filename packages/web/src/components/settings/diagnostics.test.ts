import { describe, expect, it } from "vitest";
import {
	diagnosticsDirty, diagnosticsDraft, diagnosticsProblem, diagnosticsSecrets, diagnosticsStatus, type DiagnosticsSettings, diagnosticsTestLine, diagnosticsValues, logsUrl, saveErrors,
} from "./diagnostics-lib.ts";

const URL_ = "http://vl:9428/insert/opentelemetry/v1/logs";
const view = (values: DiagnosticsSettings["values"] = {}, tokenSet = false): DiagnosticsSettings => ({
	section: "diagnostics",
	revision: 1,
	values,
	secrets: { token: tokenSet ? { set: true, last4: "1234" } : { set: false }, password: { set: false } },
});
const saved = () => view({ server: { url: URL_, auth: "bearer" } }, true);

describe("Diagnostic logs card", () => {
	it("saves no server for an empty address, else the typed one", () => {
		const d = diagnosticsDraft(view());
		expect(diagnosticsValues(d)).toEqual({});
		expect(diagnosticsValues({ ...d, url: ` ${URL_} `, auth: "basic", account: " me " })).toEqual({ server: { url: URL_, auth: "basic", user: "me" } });
	});
	it("sends the secret under the field's own name, only when typed or forgotten", () => {
		const d = diagnosticsDraft(saved());
		expect(diagnosticsSecrets(d)).toEqual({});
		expect(diagnosticsSecrets({ ...d, secret: " new-token " })).toEqual({ token: "new-token" });
		expect(diagnosticsSecrets({ ...d, clearSecret: true })).toEqual({ token: null });
		expect(diagnosticsSecrets({ ...d, auth: "basic", secret: " p w " })).toEqual({ password: " p w " });
	});
	it("is dirty only for a change", () => {
		const d = diagnosticsDraft(saved());
		expect(diagnosticsDirty(saved(), d)).toBe(false);
		expect(diagnosticsDirty(saved(), { ...d, url: "" })).toBe(true);
		expect(diagnosticsDirty(saved(), { ...d, secret: "x" })).toBe(true);
		expect(diagnosticsDirty(view(), { ...diagnosticsDraft(view()), auth: "bearer" })).toBe(false);
	});
	it("refuses what the server would refuse", () => {
		const d = { ...diagnosticsDraft(view()), url: URL_ };
		const problem = (p: Partial<typeof d>) => diagnosticsProblem(view(), { ...d, ...p });
		expect(problem({})).toBeUndefined();
		expect(problem({ url: "ftp://x" })).toMatch(/http/);
		expect(problem({ url: `${URL_}?a=1` })).toMatch(/query/);
		expect(problem({ url: "http://u:p@vl:9428/x" })).toMatch(/own fields/);
		expect(problem({ auth: "basic", secret: "password1" })).toMatch(/username/);
		expect(problem({ auth: "bearer" })).toMatch(/enter the bearer token/);
		expect(diagnosticsProblem(saved(), diagnosticsDraft(saved()))).toBeUndefined();
		expect(diagnosticsProblem(saved(), { ...diagnosticsDraft(saved()), clearSecret: true })).toMatch(/enter the bearer token/);
	});
	it("says whether records are sent, from the saved settings", () => {
		expect(diagnosticsStatus(view())).toEqual({ text: "Off: kept on this machine only", tone: "dim" });
		expect(diagnosticsStatus(saved())).toEqual({ text: "On: new records are also sent to this server", tone: "green" });
		expect(diagnosticsStatus(view({ server: { url: URL_, auth: "bearer" } }))).toEqual({ text: "Off: enter the bearer token", tone: "amber" });
	});
	it("words the answer to Send test", () => {
		expect(diagnosticsTestLine({ ok: true, ms: 38 })).toEqual({ ok: true, message: "The server took the test record", time: "38 ms" });
		expect(diagnosticsTestLine({ ok: false, status: 401, body: "Unauthorized", error: "x", ms: 31 })).toEqual({ ok: false, message: "The server refused the test record: HTTP 401, “Unauthorized”", time: "31 ms" });
		expect(diagnosticsTestLine({ ok: false, status: 500, ms: 5 }).message).toBe("The server refused the test record: HTTP 500");
		expect(diagnosticsTestLine({ ok: false, error: "timed out", ms: 8300 })).toEqual({ ok: false, message: "The test record did not arrive: timed out", time: "8.3 s" });
		expect(diagnosticsTestLine({ ok: false, status: 400, body: "a".repeat(2000), ms: 5 }).message).toContain(`“${"a".repeat(300)}…”`);
	});
	it("names the section that failed to save, and drops an error about an undone change", () => {
		const sections = (logsDirty: boolean) => [{ name: "Monitoring sources", dirty: false, error: undefined }, { name: "Diagnostic logs", dirty: logsDirty, error: "too short" }];
		expect(saveErrors(sections(true))).toBe("Diagnostic logs: too short");
		expect(saveErrors(sections(false))).toBeUndefined();
		expect(saveErrors([{ name: "A", dirty: true, error: "x" }, { name: "B", dirty: true, error: "y" }])).toBe("A: x · B: y");
	});
	it("keeps the ingress prefix on the download link", () => {
		expect(logsUrl({ pathname: "/api/hassio_ingress/abc/" })).toBe("/api/hassio_ingress/abc/api/diagnostics/logs");
		expect(logsUrl({ pathname: "/" })).toBe("/api/diagnostics/logs");
	});
});
