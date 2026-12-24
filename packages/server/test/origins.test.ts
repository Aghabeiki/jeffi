import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import WebSocket from "ws";
import { ownOrigin, originAllowed, requestIsSecure } from "../src/auth/http.ts";
import { checkOrigin } from "@jeffi/shared/protocol";
import { OriginPolicy, parseEnvOrigins, parseOrigins, readDeploymentOrigins } from "../src/auth/origins.ts";
import { createScriptedGuard } from "./fallback-guard.ts";
import { boot, fauxModels, removeDir, sessionCookie, tempDir } from "./helpers.ts";

const PROXY = "https://pv-1234.example.net";

let app: Awaited<ReturnType<typeof boot>> | undefined;
let guard: ReturnType<typeof createScriptedGuard> | undefined;
afterEach(async () => {
	await app?.close();
	app = undefined;
	vi.restoreAllMocks();
});

async function start(originsEnv?: string) {
	const dir = await tempDir();
	const { faux, setup } = fauxModels();
	guard = createScriptedGuard();
	app = await boot({ dataDir: dir, guard, faux: { faux, setup }, ...(originsEnv === undefined ? {} : { originsEnv }) });
	return app;
}

const login = (url: string, origin: string, extra: Record<string, string> = {}) =>
	fetch(`${url}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin, ...extra }, body: JSON.stringify({ username: "owner", password: "test-password-0123456789" }) });

function wsOpen(url: string, cookie: string, origin: string): Promise<"open" | number> {
	return new Promise((resolve) => {
		const ws = new WebSocket(`${url.replace(/^http/, "ws")}/ws`, { headers: { cookie }, origin });
		ws.once("open", () => {
			ws.close();
			resolve("open");
		});
		ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
		ws.once("error", () => resolve(0));
	});
}

describe("origin validation", () => {
	it("accepts exact origins and normalizes them", () => {
		expect(parseOrigins(["https://Jeffi.Example.com", "https://jeffi.example.com/", "https://a.example:8443", "http://192.168.1.5:7420", "http://nas", "http://box.local", "http://127.0.0.1:7420"])).toEqual([
			"https://jeffi.example.com",
			"https://a.example:8443",
			"http://192.168.1.5:7420",
			"http://nas",
			"http://box.local",
			"http://127.0.0.1:7420",
		]);
	});
	it("rejects wildcards, paths, queries, userinfo, public http, other schemes, too many", () => {
		for (const bad of ["https://*.example.com", "https://a.example/path", "https://a.example?x=1", "https://a.example#f", "https://u:p@a.example", "https://u@a.example", "http://public.example.com", "http://8.8.8.8", "ftp://a.example", "a.example", "", " ", "https://", 5]) {
			expect(checkOrigin(bad).ok, String(bad)).toBe(false);
		}
		expect(() => parseOrigins(Array.from({ length: 11 }, (_, i) => `https://h${i}.example`))).toThrow(/at most 10/);
	});
	it("env: keeps good entries, reports the bad ones", () => {
		const r = parseEnvOrigins("https://a.example, https://*.b.example,,https://c.example/x,https://a.example");
		expect(r.origins).toEqual(["https://a.example"]);
		expect(r.problems).toHaveLength(2);
	});
	it("Home Assistant OS: merges /data/options.json origins with JEFFI_ORIGINS", async () => {
		const dir = await tempDir("jeffi-haos-");
		onTestFinished(() => removeDir(dir));
		expect(readDeploymentOrigins("https://a.example", dir)).toBe("https://a.example");
		expect(readDeploymentOrigins(undefined, undefined)).toBeUndefined();
		writeFileSync(join(dir, "options.json"), JSON.stringify({ origins: ["https://ha.example", "", 5, " https://b.example "] }));
		expect(readDeploymentOrigins("https://a.example", dir)).toBe("https://a.example,https://ha.example,https://b.example");
		expect(readDeploymentOrigins(undefined, dir)).toBe("https://ha.example,https://b.example");
		writeFileSync(join(dir, "options.json"), "{ not json");
		expect(readDeploymentOrigins("https://a.example", dir)).toBe("https://a.example");
		writeFileSync(join(dir, "options.json"), JSON.stringify({ origins: "https://x.example" }));
		expect(readDeploymentOrigins(undefined, dir)).toBeUndefined();
	});
});

describe("own origin and forwarded headers", () => {
	const req = (remote: string, headers: Record<string, string>) => ({ headers, socket: { remoteAddress: remote } }) as never;
	it("honours X-Forwarded-Host only from a trusted proxy address", () => {
		const h = { host: "127.0.0.1:7420", "x-forwarded-host": "pv-1.example.net", "x-forwarded-proto": "https" };
		expect(ownOrigin(req("127.0.0.1", h))).toBe("https://pv-1.example.net");
		expect(ownOrigin(req("10.1.2.3", h))).toBe("https://pv-1.example.net");
		expect(ownOrigin(req("8.8.8.8", h))).toBe("http://127.0.0.1:7420");
		// An invalid forwarded host is ignored, Host is used.
		expect(ownOrigin(req("127.0.0.1", { ...h, "x-forwarded-host": "evil.example/x@y" }))).toBe("https://127.0.0.1:7420");
		expect(ownOrigin(req("127.0.0.1", { ...h, "x-forwarded-host": "a.example, b.example" }))).toBe("https://a.example");
	});
	it("Secure follows the allowed https page origin", () => {
		const policy = new OriginPolicy(undefined, PROXY);
		const base = { host: "127.0.0.1:7420" };
		expect(requestIsSecure(req("127.0.0.1", { ...base, origin: PROXY }), policy)).toBe(true);
		expect(requestIsSecure(req("127.0.0.1", { ...base, referer: `${PROXY}/x?y` }), policy)).toBe(true);
		expect(requestIsSecure(req("127.0.0.1", { ...base, origin: "https://other.example" }), policy)).toBe(false);
		expect(requestIsSecure(req("127.0.0.1", base), policy)).toBe(false);
		expect(originAllowed(req("127.0.0.1", { ...base, origin: PROXY }), true, policy)).toBe(true);
	});
	it("never trusts Home Assistant Ingress headers on the main port", () => {
		const policy = new OriginPolicy(undefined, undefined);
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const ha = { host: "172.30.33.4:7420", "x-ingress-path": "/api/hassio_ingress/AbCdEfGhIjKlMnOp_-12", origin: "https://ha.example.net" };
		expect(originAllowed(req("172.30.32.2", ha), false, policy)).toBe(false);
		expect(requestIsSecure(req("172.30.32.2", ha), policy)).toBe(false);
	});
	it("accepts the https form of its own Host behind a trusted proxy (TLS ended upstream)", () => {
		const policy = new OriginPolicy(undefined, undefined);
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const h = { host: "ops.example.net", origin: "https://ops.example.net" };
		expect(originAllowed(req("10.0.0.2", h), false, policy)).toBe(true);
		expect(originAllowed(req("8.8.8.8", h), false, policy)).toBe(false);
		expect(originAllowed(req("10.0.0.2", { ...h, origin: "https://other.example.net" }), false, policy)).toBe(false);
	});
});

describe("Origin check on a running Jeffi", () => {
	it("refuses a proxy origin by default, logs it once, then allows it when listed in Settings (live)", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const a = await start();
		const cookie = await sessionCookie(a.url);
		expect((await login(a.url, PROXY)).status).toBe(403);
		expect((await login(a.url, PROXY)).status).toBe(403);
		expect((await login(a.url, "https://evil.example")).status).toBe(403);
		const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[auth] refused origin"));
		expect(lines).toHaveLength(2);
		expect(lines[0]).toBe(`[auth] refused origin ${PROXY} (Jeffi sees itself as ${a.url}). If this is your own address, add it in Settings → Account → Addresses or JEFFI_ORIGINS.`);
		expect(await wsOpen(a.url, cookie, PROXY)).toBe(403);

		// Needs a session; invalid entries are rejected.
		const post = (body: unknown, c = cookie) => fetch(`${a.url}/api/auth/origins`, { method: "POST", headers: { "Content-Type": "application/json", Origin: a.url, cookie: c }, body: JSON.stringify(body) });
		expect((await post({ origins: [PROXY] }, "")).status).toBe(401);
		for (const bad of ["https://*.example.net", "https://pv.example.net/x", "http://public.example.net", "https://u:p@pv.example.net"]) expect((await post({ origins: [bad] })).status, bad).toBe(400);
		const ok = await post({ origins: [PROXY, `${PROXY}/`] });
		expect(ok.status).toBe(200);
		const view = (await ok.json()) as { origins: string[]; env: string[]; revision: number };
		expect(view.origins).toEqual([PROXY]);
		expect(view.revision).toBe(1);
		// stale revision
		expect((await post({ origins: [], revision: 0 })).status).toBe(409);
		const got = (await (await fetch(`${a.url}/api/auth/origins`, { headers: { cookie } })).json()) as { own: string; origins: string[] };
		expect(got.own).toBe(a.url);

		const res = await login(a.url, PROXY, { "x-forwarded-host": "pv-1234.example.net", "x-forwarded-proto": "https" });
		expect(res.status).toBe(200);
		expect(res.headers.get("set-cookie")).toContain("; Secure");
		const plain = await login(a.url, a.url);
		expect(plain.headers.get("set-cookie")).not.toContain("Secure");
		expect(await wsOpen(a.url, cookie, PROXY)).toBe("open");
		expect(await wsOpen(a.url, cookie, "https://evil.example")).toBe(403);
		expect(guard!.records).toContainEqual(expect.objectContaining({ kind: "approval", note: expect.stringContaining("owner changed the addresses Jeffi accepts logins from") }));
	});

	it("allows an origin from JEFFI_ORIGINS and shows it as env", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const a = await start(`${PROXY},https://*.bad.example`);
		const cookie = await sessionCookie(a.url);
		const res = await login(a.url, PROXY);
		expect(res.status).toBe(200);
		expect(res.headers.get("set-cookie")).toContain("; Secure");
		expect(await wsOpen(a.url, cookie, PROXY)).toBe("open");
		const view = (await (await fetch(`${a.url}/api/auth/origins`, { headers: { cookie } })).json()) as { env: string[]; origins: string[] };
		expect(view.env).toEqual([PROXY]);
		expect(view.origins).toEqual([]);
	});
});
