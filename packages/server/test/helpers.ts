import { mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientFrame, ServerFrame } from "@jeffi/shared/protocol";
import { createModels } from "@earendil-works/pi-ai/models";
import { type FauxProviderHandle, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import WebSocket from "ws";
import type { BrainOverrides } from "../src/agents/brain.ts";
import { type App, type AppOptions, startApp } from "../src/app.ts";
import type { HostConfig, LoadedConfig } from "../src/config/index.ts";
import type { Guard } from "../src/guard/types.ts";
import type { ModelSetup } from "../src/harness/models.ts";

/** `ClientFrame` without `reqId`, distributed over the union. */
type ClientFrameWithoutReq = ClientFrame extends infer F ? (F extends ClientFrame ? Omit<F, "reqId"> : never) : never;

/** The admin every test app gets (created through the real setup endpoint on the first connect). */
export const TEST_ADMIN = { username: "owner", password: "test-password-0123456789" };

const cookies = new Map<string, string>();

/**
 * A session cookie (`jeffi_session=…`) for the app at `url`: the admin is created on first use (POST /api/auth/setup),
 * then logged in. A cached cookie is reused while /api/auth/state still accepts it.
 */
export async function sessionCookie(url: string): Promise<string> {
	const cached = cookies.get(url);
	if (cached !== undefined) {
		const state = (await (await fetch(`${url}/api/auth/state`, { headers: { cookie: cached } })).json()) as { user?: unknown };
		if (state.user !== undefined) return cached;
		cookies.delete(url);
	}
	const state = (await (await fetch(`${url}/api/auth/state`)).json()) as { needsSetup: boolean };
	const post = (path: string) => fetch(`${url}/api/auth/${path}`, { method: "POST", headers: { "Content-Type": "application/json", Origin: url }, body: JSON.stringify(TEST_ADMIN) });
	if (state.needsSetup) {
		const created = await post("setup");
		if (!created.ok) throw new Error(`test setup failed: HTTP ${created.status} ${await created.text()}`);
	}
	const res = await post("login");
	if (!res.ok) throw new Error(`test login failed: HTTP ${res.status} ${await res.text()}`);
	const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
	cookies.set(url, cookie);
	return cookie;
}

export async function tempDir(prefix = "jeffi-test-"): Promise<string> {
	return mkdtemp(join(tmpdir(), prefix));
}

export async function removeDir(dir: string): Promise<void> {
	// A just-killed process (Chromium's profile, a shell) can still write a file while the tree is removed: retry briefly.
	await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export const TEST_HOSTS: HostConfig[] = [
	{ name: "lab", host: "lab.invalid", tier: "lab", tags: ["test"] },
	{ name: "prod", host: "prod.invalid", tier: "prod", tags: ["test"] },
];

export function testConfig(dataDir: string, hosts: HostConfig[] = TEST_HOSTS): LoadedConfig {
	return {
		dataDir,
		// A copy: Settings → Hosts changes the inventory array in place.
		hosts: hosts.map((h) => ({ ...h, tags: [...h.tags] })),
		server: { bind: "127.0.0.1", port: 0, ingressPeer: "172.30.32.2", voicePeer: "172.30.32.1" },
	};
}

export interface Faux {
	faux: FauxProviderHandle;
	setup: ModelSetup;
}

export function fauxModels(): Faux {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	return { faux, setup: { models, ref: { provider: "faux", modelId: "faux-1" }, status: async () => ({ ready: true }) } };
}

export const toolCall = (name: string, args: Record<string, unknown>, id: string) =>
	fauxAssistantMessage([fauxToolCall(name, args as never, { id })], { stopReason: "toolUse" });
export const answer = (text: string) => fauxAssistantMessage([fauxText(text)]);

/** Each host is a local directory under `root`, through NodeExecutionEnv. */
export function localHosts(root: string) {
	return (host: HostConfig) => {
		const cwd = join(root, "hosts", host.name);
		mkdirSync(cwd, { recursive: true });
		return new NodeExecutionEnv({ cwd });
	};
}

/** Hermetic stand-in for `/opt/pi-web-access/node_modules/.bin/pi-web-access-mcp` in host integration tests. */
export const FAKE_WEB_ACCESS_MCP = join(import.meta.dirname, "fixtures", "fake-web-access-mcp.mjs");

export async function boot(options: { dataDir: string; guard: Guard; faux: Faux; approvalTimeoutMs?: number; hosts?: HostConfig[]; heartbeatMs?: number; originsEnv?: string; brain?: BrainOverrides; notify?: AppOptions["notify"] }): Promise<App> {
	return startApp({
		config: testConfig(options.dataDir, options.hosts),
		guard: options.guard,
		port: 0,
		bind: "127.0.0.1",
		modelSetup: options.faux.setup,
		envFactory: localHosts(options.dataDir),
		webDist: join(options.dataDir, "no-web"),
		brain: { webAccessBin: null, ...options.brain },
		...(options.approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs: options.approvalTimeoutMs }),
		...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
		...(options.originsEnv === undefined ? {} : { originsEnv: options.originsEnv }),
		...(options.notify === undefined ? {} : { notify: options.notify }),
		onReport: () => undefined,
	});
}

export class TestClient {
	readonly frames: ServerFrame[] = [];
	readonly socket: WebSocket;
	#waiters: { predicate: (f: ServerFrame) => boolean; resolve: (f: ServerFrame) => void }[] = [];
	#seq = 0;

	private constructor(socket: WebSocket) {
		this.socket = socket;
		socket.on("message", (data) => {
			const frame = JSON.parse(data.toString()) as ServerFrame;
			this.frames.push(frame);
			this.#waiters = this.#waiters.filter((w) => {
				if (!w.predicate(frame)) return true;
				w.resolve(frame);
				return false;
			});
		});
	}

	/** A logged-in socket (see sessionCookie); pass `cookie` to use another session. */
	static async connect(url: string, cookie?: string): Promise<TestClient> {
		const socket = new WebSocket(`${url.replace(/^http/, "ws")}/ws`, { headers: { cookie: cookie ?? (await sessionCookie(url)) }, origin: url });
		const client = new TestClient(socket);
		await new Promise<void>((resolve, reject) => {
			socket.once("open", () => resolve());
			socket.once("error", reject);
			socket.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
		});
		return client;
	}

	/** The first frame (already received or future) matching `predicate`. */
	next<T extends ServerFrame>(predicate: (f: ServerFrame) => boolean, timeoutMs = 10_000, from = 0): Promise<T> {
		const existing = this.frames.slice(from).find(predicate);
		if (existing !== undefined) return Promise.resolve(existing as T);
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`timed out waiting for frame; got: ${this.frames.map((f) => f.type).join(",")}`)), timeoutMs);
			this.#waiters.push({
				predicate,
				resolve: (f) => {
					clearTimeout(timer);
					resolve(f as T);
				},
			});
		});
	}

	/** Send a frame with a fresh reqId and wait for its ack. */
	async request(frame: ClientFrameWithoutReq): Promise<Extract<ServerFrame, { type: "ack" }>> {
		const reqId = `r${++this.#seq}`;
		const ack = this.next<Extract<ServerFrame, { type: "ack" }>>((f) => f.type === "ack" && f.reqId === reqId);
		this.socket.send(JSON.stringify({ ...frame, reqId }));
		return ack;
	}

	close(): void {
		this.socket.close();
	}
}

export async function waitFor<T>(check: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 10_000, what = "condition"): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await check();
		if (value !== undefined && value !== false) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 25));
	}
}
