/** `GET /api/ha/ping`: the Jeffi integration's token check (src/ha/integration.ts). 200 with the token, 401 without, 503 while Home Assistant is off. */
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { handleHaPing } from "../src/ha/integration.ts";
import type { AgentRuntime } from "../src/harness/runtime.ts";

const TOKEN = "t".repeat(32);

function runtime(mode: "off" | "addon", secret: string | undefined): AgentRuntime {
	return { settings: { value: () => ({ mode }), secrets: { get: () => secret } } } as unknown as AgentRuntime;
}

function ask(rt: AgentRuntime, path: string, options: { method?: string; token?: string; address?: string } = {}) {
	const headers: Record<string, string> = options.token === undefined ? {} : { authorization: `Bearer ${options.token}` };
	const req = { method: options.method ?? "GET", headers, socket: { remoteAddress: options.address ?? "10.0.0.1" }, resume: () => undefined } as unknown as IncomingMessage;
	const sent: { status?: number; body?: string } = {};
	const res = Object.assign(new EventEmitter(), {
		writeHead: (status: number) => void (sent.status = status),
		end: (body: string) => void (sent.body = body),
	}) as unknown as ServerResponse;
	const handled = handleHaPing(rt, req, res, path);
	return { handled, status: sent.status, body: sent.body === undefined ? undefined : (JSON.parse(sent.body) as Record<string, unknown>) };
}

describe("GET /api/ha/ping", () => {
	it("answers 200 { ok: true } with the integration token", () => {
		expect(ask(runtime("addon", TOKEN), "/api/ha/ping", { token: TOKEN })).toEqual({ handled: true, status: 200, body: { ok: true } });
	});

	it("answers 401 for a missing or wrong token", () => {
		expect(ask(runtime("addon", TOKEN), "/api/ha/ping", { address: "10.0.0.2" })).toMatchObject({ handled: true, status: 401 });
		expect(ask(runtime("addon", TOKEN), "/api/ha/ping", { token: "x".repeat(32), address: "10.0.0.2" })).toMatchObject({ handled: true, status: 401 });
	});

	it("answers 429 after ten wrong tokens from one address, even for the right one", () => {
		const from = (token: string) => ask(runtime("addon", TOKEN), "/api/ha/ping", { token, address: "10.0.0.3" }).status;
		for (let i = 0; i < 10; i++) expect(from("wrong")).toBe(401);
		expect(from(TOKEN)).toBe(429);
	});

	it("answers 503 while Home Assistant mode is off or no token is set", () => {
		expect(ask(runtime("off", TOKEN), "/api/ha/ping", { token: TOKEN })).toMatchObject({ handled: true, status: 503 });
		expect(ask(runtime("addon", undefined), "/api/ha/ping", { token: TOKEN })).toMatchObject({ handled: true, status: 503 });
	});

	it("refuses other methods with 405 and leaves other paths alone", () => {
		expect(ask(runtime("addon", TOKEN), "/api/ha/ping", { method: "POST", token: TOKEN })).toMatchObject({ handled: true, status: 405 });
		expect(ask(runtime("addon", TOKEN), "/api/ha/other", { token: TOKEN })).toMatchObject({ handled: false, status: undefined });
	});
});
