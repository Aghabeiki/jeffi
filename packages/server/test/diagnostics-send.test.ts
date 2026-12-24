/**
 * Settings → Observability, diagnostic logs, against a local stub of a log server: off by default, the write-only secret, events and
 * the Send test through the official exporter, the download, and that a member gets none of it.
 */
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { ServerFrame } from "@jeffi/shared/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type App, startApp } from "../src/app.ts";
import { Diagnostics } from "../src/diagnostics/index.ts";
import { createScriptedGuard } from "./fallback-guard.ts";
import { fauxModels, localHosts, removeDir, sessionCookie, tempDir, TestClient, testConfig, waitFor } from "./helpers.ts";

const TOKEN = "stub-server-token-0123456789";
const TYPED = "typed-only-secret-9876543210";

let dir: string;
let app: App;
let diagnostics: Diagnostics;
let admin: TestClient;
let member: TestClient;
let memberCookie: string;
let stub: Server;
let address: string;
const received: { path: string; headers: IncomingHttpHeaders; body: string }[] = [];
let reply = { status: 200, body: "" };

beforeAll(async () => {
	stub = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			received.push({ path: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
			res.writeHead(reply.status).end(reply.body);
		});
	});
	await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
	address = `http://127.0.0.1:${(stub.address() as AddressInfo).port}/v1/logs`;
	dir = await tempDir();
	diagnostics = new Diagnostics(dir);
	app = await startApp({
		config: testConfig(dir),
		guard: createScriptedGuard(),
		port: 0,
		bind: "127.0.0.1",
		modelSetup: fauxModels().setup,
		envFactory: localHosts(dir),
		webDist: join(dir, "no-web"),
		brain: { webAccessBin: null },
		diagnostics,
		onReport: () => undefined,
	});
	admin = await TestClient.connect(app.url);
	const user = app.runtime.auth.upsertHaUser({ haUserId: "ha-robin", username: "robin", displayName: "Robin", isHaAdmin: false });
	memberCookie = `jeffi_session=${app.runtime.auth.createSession(user.userId).id}`;
	member = await TestClient.connect(app.url, memberCookie);
});

afterAll(async () => {
	admin?.close();
	member?.close();
	await app?.close();
	await new Promise((resolve) => stub.close(resolve));
	await removeDir(dir);
});

/** The data of an accepted request. */
const data = async <T>(frame: Parameters<TestClient["request"]>[0]) => {
	const ack = await admin.request(frame);
	if (!ack.ok) throw new Error(ack.error);
	return ack.data as unknown as T;
};
const view = () => data<{ revision: number; values: object; secrets: Record<string, { set: boolean; last4?: string }> }>({ type: "settings_get", section: "diagnostics" });
const save = async (values: object, secrets?: Record<string, string>) => admin.request({ type: "settings_save", section: "diagnostics", revision: (await view()).revision, values: values as never, ...(secrets ? { secrets } : {}) });
const test = (draft: { values?: object; secrets?: object } = {}) => data<{ ok: boolean; status?: number; body?: string; error?: string; ms: number }>({ type: "diagnostics_test", ...(draft as object) });

describe("sending diagnostic logs", () => {
	it("is off until a server is saved", async () => {
		expect((await view()).values).toEqual({});
		expect(await test()).toEqual({ ok: false, error: "no log server is set", ms: expect.any(Number) });
	});

	it("refuses a sign-in inside the address", async () => {
		const ack = await save({ server: { url: address.replace("//", "//someone:secret@"), auth: "none" } });
		expect(ack).toMatchObject({ ok: false });
		expect((await view()).values).toEqual({});
	});

	it("tests what is typed, before it is saved", async () => {
		expect(await test({ values: { url: address, auth: "bearer" }, secrets: { token: TYPED } })).toEqual({ ok: true, ms: expect.any(Number) });
		expect(received.at(-1)).toMatchObject({ headers: { authorization: `Bearer ${TYPED}` } });
		expect((await view()).values).toEqual({});
		expect((await view()).secrets.token).toEqual({ set: false });
	});

	it("gives back no typed secret a server echoes", async () => {
		const basic = { url: address, auth: "basic", user: "ha" };
		for (const [values, secrets] of [[{ url: address, auth: "bearer" }, { token: TYPED }], [basic, { password: TYPED }]] as const) {
			reply = { status: 401, body: `no, not ${TYPED}` };
			const result = await test({ values, secrets });
			reply = { status: 200, body: "" };
			expect(result).toMatchObject({ ok: false, status: 401, ms: expect.any(Number) });
			expect(result.body).toContain("no, not");
			expect(JSON.stringify(result)).not.toContain(TYPED);
		}
	});

	it("refuses typed values that do not parse, as a client error", async () => {
		const ack = await admin.request({ type: "diagnostics_test", values: { url: "ftp://logs", auth: "none" } });
		expect(ack).toMatchObject({ ok: false, error: expect.stringMatching(/^Log server: the URL must start with/) });
	});

	it("keeps the token write-only and sends the test record and later events with it", async () => {
		expect(await save({ server: { url: address, auth: "bearer" } }, { token: TOKEN })).toMatchObject({ ok: true });
		expect((await view()).secrets.token).toEqual({ set: true, last4: TOKEN.slice(-4) });
		expect(JSON.stringify(admin.frames)).not.toContain(TOKEN);

		expect(await test()).toEqual({ ok: true, ms: expect.any(Number) });
		expect(received.at(-1)).toMatchObject({ path: "/v1/logs", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/x-protobuf" } });

		diagnostics.record({ event: "run_start", level: "info", chatId: 4711 });
		await waitFor(() => received.some((r) => r.body.includes("run_start") && r.body.includes("chatId")), 5_000, "the event at the server");
		// Both the test record and the events name the service.
		for (const { body } of received) {
			expect(body).toContain("jeffi");
			expect(body).not.toContain("unknown_service");
		}
	});

	it("tests typed values with the saved token when the secret is left empty", async () => {
		expect(await test({ values: { url: address, auth: "bearer" }, secrets: { token: "" } })).toMatchObject({ ok: true });
		expect(received.at(-1)).toMatchObject({ headers: { authorization: `Bearer ${TOKEN}` } });
	});

	it("exports the address and names the token to enter again", async () => {
		const res = await fetch(`${app.url}/api/settings/export`, { headers: { cookie: await sessionCookie(app.url) } });
		const text = await res.text();
		expect(JSON.parse(text)).toMatchObject({ sections: { diagnostics: { server: { url: address, auth: "bearer" } } } });
		expect(text).toContain("token of the log server (Settings → Observability)");
		expect(text).not.toContain(TOKEN);
	});

	it("shows the status and body of a refusal, without the sign-in the server echoed", async () => {
		reply = { status: 401, body: `no, not ${TOKEN}` };
		const result = await test();
		reply = { status: 200, body: "" };
		expect(result).toMatchObject({ ok: false, status: 401 });
		expect(result.body).toContain("no, not");
		expect(JSON.stringify(result)).not.toContain(TOKEN);
	});

	it("gives a member neither the settings nor the test nor the files", async () => {
		const from = member.frames.length;
		for (const frame of [{ type: "settings_get", section: "diagnostics" }, { type: "settings_save", section: "diagnostics", revision: 0, values: {} }, { type: "diagnostics_test" }, { type: "diagnostics_test", values: { url: address, auth: "none" } }] as const) {
			expect(await member.request(frame as never)).toMatchObject({ ok: false });
		}
		expect(member.frames.slice(from).filter((f: ServerFrame) => f.type === "settings_view")).toEqual([]);
		expect((await fetch(`${app.url}/api/diagnostics/logs`, { headers: { cookie: memberCookie } })).status).toBe(403);
		expect((await fetch(`${app.url}/api/diagnostics/logs`)).status).toBe(401);
	});

	it("lets an admin download the files", async () => {
		await diagnostics.flush();
		const res = await fetch(`${app.url}/api/diagnostics/logs`, { headers: { cookie: await sessionCookie(app.url) } });
		expect(res.status).toBe(200);
		expect(res.headers.get("content-disposition")).toMatch(/attachment; filename="jeffi-logs-/);
		expect(await res.text()).toContain('"chatId":4711');
	});

	it("removes the token and sends nothing once switched off", async () => {
		expect(await save({})).toMatchObject({ ok: true });
		expect((await view()).secrets.token).toEqual({ set: false });
		await new Promise((resolve) => setTimeout(resolve, 300));
		const before = received.length;
		diagnostics.record({ event: "run_start", level: "info", chatId: 4712 });
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		expect(received).toHaveLength(before);
	});
});
