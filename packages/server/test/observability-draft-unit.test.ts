import { describe, expect, it } from "vitest";
import { draftSecrets } from "../src/observability/api.ts";
import { secretName } from "../src/observability/settings.ts";
import { createObservabilityTools } from "../src/observability/tools.ts";

const vm = (field: "token" | "password") => secretName("victoriametrics", field);
const saved = (name: string) => ({ "observability/vm/token": "saved-token-123456", "observability/vm/password": "saved-password-9" })[name];

describe("secrets of a test with unsaved values", () => {
	it("prefers what was typed and falls back to the saved secret", () => {
		const d = draftSecrets(vm, { token: " typed-token-abcdef " }, undefined, saved);
		expect(d.get("observability/vm/token")).toBe("typed-token-abcdef");
		expect(d.get("observability/vm/password")).toBe("saved-password-9");
	});

	it("honours clearToken and clearPassword: the saved secret is not used", () => {
		const d = draftSecrets(vm, { clearToken: true, clearPassword: true }, undefined, saved);
		expect(d.get("observability/vm/token")).toBeUndefined();
		expect(d.get("observability/vm/password")).toBeUndefined();
	});

	it("a typed value wins over its clear flag; a password from the URL wins over clearPassword", () => {
		expect(draftSecrets(vm, { token: "typed-token-abcdef", clearToken: true }, undefined, saved).get("observability/vm/token")).toBe("typed-token-abcdef");
		expect(draftSecrets(vm, { clearPassword: true }, "from-url-pass", saved).get("observability/vm/password")).toBe("from-url-pass");
	});

	it("scrubs every typed value from a message, and nothing else", () => {
		const d = draftSecrets(vm, { token: "typed-token-abcdef", password: "typed pass" }, undefined, saved);
		expect(d.scrub("bad typed-token-abcdef and typed pass; saved-token-123456")).toBe("bad [REDACTED] and [REDACTED]; saved-token-123456");
	});
});

describe("the structured details of a result", () => {
	it("pass through the guard's masking, so a saved secret in a label never reaches the event or the audit", async () => {
		const reply = { status: "success", data: { resultType: "vector", result: [{ metric: { __name__: "up", instance: "db-SAVED-SECRET-77:9100" }, value: [1, "1"] }] } };
		const fetch = async () => new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
		const tools = createObservabilityTools({ config: () => ({ victoriametrics: { url: "http://vm.test:8428" } }), redact: (text) => text.replaceAll("SAVED-SECRET-77", "[REDACTED]"), fetch });
		const tool = tools.find((t) => t.name === "metrics_query")! as unknown as { execute: (a: unknown, b: unknown, c: unknown) => Promise<{ output: { text: string }[]; details: unknown }> };
		const result = await tool.execute({ query: "up" }, {}, { abortSignal: undefined });
		expect(result.output[0]!.text).not.toContain("SAVED-SECRET-77");
		expect(JSON.stringify(result.details)).not.toContain("SAVED-SECRET-77");
		expect(JSON.stringify(result.details)).toContain("[REDACTED]");
	});
});
