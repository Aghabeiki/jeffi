import type { ObservabilityMeta } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import {
	observabilityDirty, observabilityDraft, observabilityProblems, observabilitySecrets, observabilityValues, secretField, sourceSecrets, sourceStatus, sourceValues,
} from "./observability-lib.ts";
import type { ObservabilitySettings } from "./observability-lib.ts";

const obs = (sources: ObservabilityMeta["sources"] = [], revision = 1): ObservabilitySettings => ({
	section: "observability",
	revision,
	values: {},
	meta: {
		sources: [
			{ id: "victoriametrics", secrets: { token: { name: "observability/vm/token", set: false }, password: { name: "observability/vm/password", set: false } }, active: false },
			{ id: "victorialogs", secrets: { token: { name: "observability/vl/token", set: false }, password: { name: "observability/vl/password", set: false } }, active: false },
			{ id: "beszel", secrets: { token: { name: "observability/beszel/token", set: false }, password: { name: "observability/beszel/password", set: false } }, active: false },
		].map((s) => sources.find((x) => x.id === s.id) ?? s) as ObservabilityMeta["sources"],
	},
});
const withVm = (): ObservabilitySettings =>
	obs([{ id: "victoriametrics", values: { url: "http://vm:8428", auth: "bearer" }, secrets: { token: { name: "observability/vm/token", set: true, last4: "wxyz" }, password: { name: "observability/vm/password", set: false } }, active: true }]);

describe("Observability screen", () => {
	it("leaves a source with an empty address out of the saved section", () => {
		const d = observabilityDraft(obs());
		expect(observabilityValues(d)).toEqual({});
		d.beszel = { url: " http://beszel:8090 ", auth: "password", account: " agent@x ", secret: "", clearSecret: false };
		d.victorialogs = { url: "http://vl:9428", auth: "basic", account: "u", secret: "", clearSecret: false };
		expect(observabilityValues(d)).toEqual({ beszel: { url: "http://beszel:8090", auth: "password", email: "agent@x" }, victorialogs: { url: "http://vl:9428", auth: "basic", user: "u" } });
	});
	it("always sends the other sources too (a save replaces the whole section)", () => {
		const view = withVm();
		const d = observabilityDraft(view);
		d.beszel = { url: "http://b", auth: "none", account: "", secret: "", clearSecret: false };
		expect(observabilityValues(d)).toEqual({ victoriametrics: { url: "http://vm:8428", auth: "bearer" }, beszel: { url: "http://b", auth: "none" } });
		expect(observabilityDirty(view, observabilityDraft(view))).toBe(false);
		expect(observabilityDirty(view, d)).toBe(true);
	});
	it("sends a secret only when typed or forgotten, as the auth kind says", () => {
		const view = withVm();
		const d = observabilityDraft(view);
		expect(observabilitySecrets(d)).toEqual({});
		d.victoriametrics = { ...d.victoriametrics, secret: " new-token-value " };
		expect(observabilitySecrets(d)).toEqual({ "victoriametrics.token": "new-token-value" });
		d.victoriametrics = { ...d.victoriametrics, secret: "", clearSecret: true };
		expect(observabilitySecrets(d)).toEqual({ "victoriametrics.token": null });
		d.beszel = { url: "http://b", auth: "password", account: "a@x", secret: " p w ", clearSecret: false };
		expect(observabilitySecrets(d)["beszel.password"]).toBe(" p w "); // a password is sent as typed
		expect(secretField("none")).toBeUndefined();
		expect(sourceSecrets({ url: "u", auth: "none", account: "", secret: "x", clearSecret: false })).toBeUndefined();
	});
	it("checks each card on its own", () => {
		const view = obs();
		const d = observabilityDraft(view);
		expect(observabilityProblems(view, d)).toEqual({});
		d.victoriametrics = { url: "ftp://x", auth: "none", account: "", secret: "", clearSecret: false };
		d.victorialogs = { url: "http://vl", auth: "basic", account: "", secret: "", clearSecret: false };
		d.beszel = { url: "http://b", auth: "password", account: "a@x", secret: "", clearSecret: false };
		const p = observabilityProblems(view, d);
		expect(p.victoriametrics).toMatch(/http/);
		expect(p.victorialogs).toMatch(/username/);
		expect(p.beszel).toMatch(/password/);
		d.beszel = { ...d.beszel, secret: "pw" };
		expect(observabilityProblems(view, d).beszel).toBeUndefined();
	});
	it("keeps a stored secret only for the auth kind it was saved with", () => {
		const view = withVm();
		const d = observabilityDraft(view);
		expect(observabilityProblems(view, d)).toEqual({}); // bearer, token stored
		d.victoriametrics = { ...d.victoriametrics, auth: "basic", account: "u" };
		expect(observabilityProblems(view, d).victoriametrics).toMatch(/password/);
	});
	it("builds one source's values for a test", () => {
		expect(sourceValues("beszel", { url: "http://b", auth: "password", account: "a@x", secret: "", clearSecret: false })).toEqual({ url: "http://b", auth: "password", email: "a@x" });
		expect(sourceValues("beszel", { url: "", auth: "none", account: "", secret: "", clearSecret: false })).toBeUndefined();
	});
	it("shows each source's status", () => {
		expect(sourceStatus(obs(), "beszel")).toEqual({ text: "Not set up", tone: "dim" });
		expect(sourceStatus(withVm(), "victoriametrics")).toEqual({ text: "On: the agent has metrics_query", tone: "green" });
		const bad = obs([{ id: "beszel", values: { url: "http://b", auth: "password" }, secrets: { token: { name: "t", set: false }, password: { name: "p", set: false } }, active: false, problem: "no password" }]);
		expect(sourceStatus(bad, "beszel")).toEqual({ text: "Off: no password", tone: "amber" });
	});
});
