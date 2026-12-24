/**
 * A real server process for one test: its own data dir (the guard's built-in policy unless `policy` seeds one; the
 * scripted faux model answers under AGENT_DEV_FAUX=1), its own data dir with the rig hosts seeded into its hosts database (rig/.state/rig-seed.json; the
 * rig's `ops` key installed as the server's own SSH key), a fixed port (so a restarted daemon is found again by the page),
 * and the built web UI served from packages/web/dist.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ClientFrame, HostTier, ServerFrame } from "@jeffi/shared/protocol";
import { BROWSER_SECTION, BROWSER_SETTINGS_DEFAULTS } from "../../server/src/browser/config.ts";
import { GENERAL_DEFAULTS, GENERAL_SECTION } from "../../server/src/config/general.ts";
import { POLICY_SECTION } from "../../server/src/config/policy.ts";
import { fingerprintOf } from "../../server/src/hosts/fingerprints.ts";
import { HostStore } from "../../server/src/hosts/store.ts";
import { targetKeyAlias } from "../../server/src/hosts/target.ts";
import { TrustStore } from "../../server/src/hosts/trust.ts";
import { McpUiStore } from "../../server/src/mcp/ui-store.ts";
import { SettingsStore } from "../../server/src/store/settings.ts";
import { VAULT_SECTION } from "../../server/src/vault/settings.ts";
import WebSocket from "ws";

/**
 * The address a test site must listen on for the browser container to reach it: the Docker host's address on the browser
 * network (the bridge gateway). The browser has a normal network, so this is an ordinary LAN address to it; the host's
 * 127.0.0.1 is not (a container's loopback is its own). Creates the network the way the server does when it is missing.
 */
export function browserSiteHost(): string {
	const docker = (args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	try {
		docker(["network", "inspect", "jeffi-browser-net"]);
	} catch {
		docker(["network", "create", "--driver", "bridge", "-o", "com.docker.network.bridge.enable_icc=false", "jeffi-browser-net"]);
	}
	return docker(["network", "inspect", "jeffi-browser-net", "--format", "{{(index .IPAM.Config 0).Gateway}}"]);
}

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const SERVER_DIR = join(REPO, "packages", "server");
export const RIG_STATE = join(REPO, "rig", ".state");
/** Written by rig/up.sh: the rig hosts and keys, for tests only. */
export const RIG_SEED = join(RIG_STATE, "rig-seed.json");
export const RIG_KEY = join(RIG_STATE, "id_ed25519");
export const RIG_PORTS: Record<string, number> = { "rig-lab": 22201, "rig-prod": 22202 };

async function freePort(): Promise<number> {
	return new Promise((resolvePort, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const port = (server.address() as { port: number }).port;
			server.close(() => resolvePort(port));
		});
	});
}

/** Put the rig hosts' keys into the trust store (what the UI trust flow does); the server generates known_hosts from it at boot. */
export function trustRigHosts(dataDir: string, names: string[] = Object.keys(RIG_PORTS)): void {
	const trust = new TrustStore(dataDir);
	try {
		for (const name of names) {
			const out = execFileSync("ssh-keyscan", ["-p", String(RIG_PORTS[name]), "-t", "ed25519,ecdsa,rsa", "127.0.0.1"], { stdio: ["ignore", "pipe", "ignore"] }).toString();
			const lines = out
				.split("\n")
				.map((line) => line.trim().split(/\s+/))
				.filter((parts) => parts.length >= 3 && !parts[0]!.startsWith("#"))
				.map((parts) => `${targetKeyAlias("127.0.0.1", RIG_PORTS[name]!)} ${parts[1]} ${parts[2]}`);
			trust.putKey("127.0.0.1", RIG_PORTS[name]!, lines, lines.map(fingerprintOf).filter((f): f is string => f !== undefined));
		}
	} finally {
		trust.close();
	}
}

export interface DaemonOptions {
	/** Pre-trust these rig hosts (default: both). Pass [] to leave them untrusted. */
	trust?: string[];
	maxTurns?: number;
	approvalTimeoutMinutes?: number;
	/** A Settings → Policy document saved into the settings database before start (default: the built-in policy). */
	policy?: Record<string, unknown>;
	/** Extra env for the server process. */
	env?: Record<string, string>;
	/**
	 * A vault backed by the fake `bw` (packages/server/test/fixtures/fake-bw.mjs, never the real Bitwarden) holding the
	 * rig's admin key as item `rig-admin`, turned on in the settings database as Settings → Vault does (the fake `bw` is
	 * the `bw` on the server's PATH, its state in <data>/bw), and the rig hosts with the two-tier split (reads as ops with
	 * the server's key, approved writes as admin with vault item rig-admin).
	 */
	vault?: boolean;
	/**
	 * With `vault`: more SSH-key items in the `jeffi` folder, each holding the rig's admin key, named by purpose (the
	 * owner's layout: the name says nothing about the address), e.g. `{ id: "item-home", name: "ssh-home-infra" }`.
	 */
	vaultKeyItems?: { id: string; name: string; notes?: string }[];
	/**
	 * A vault the owner sets up in Settings → Vault: not turned on, the fake `bw` as the `bw` on
	 * the server's PATH (<root>/bin/bw), logged OUT, accepting this API key, with its state where the server keeps bw's data
	 * (<data>/bw), the master password E2E_VAULT_PASSWORD and the `api-token` item in folder `jeffi`.
	 */
	uiVault?: {
		clientId: string;
		clientSecret: string;
		email: string;
		/** More fake-bw account state for the email + master password log in, e.g. `{twoFactor: [0, 1], codes: {...}}`. */
		account?: Record<string, unknown>;
	};
	/** Do not create the admin at start (auth.spec: the Create admin screen on the first visit). */
	noAdmin?: boolean;
	/** Which rig hosts to seed into the hosts database (default: both); [] starts with none (add them in the UI). */
	hosts?: string[];
	/** MCP servers to add as Settings → MCP servers would (see MCP_TEST_SERVER for the in-repo stdio test server). */
	mcp?: ({ name: string; command: string; args?: string[] } | { name: string; url: string })[];
	/** Settings → Browser on (docker/browser image; global-setup builds it when missing). The browser has a normal network: see browserSiteHost. */
	browser?: true;
	/**
	 * Production shape: the server runs as a container (jeffi:dev, no Docker socket, no Docker CLI) next to the
	 * gatekeeper container, from the repo's docker-compose.yml plus compose.e2e.yml (host network, so the server reaches
	 * the rig and the test sites on 127.0.0.1), with `browser.backend: gatekeeper`.
	 */
	container?: boolean;
}

/**
 * Seed rig hosts straight into a data dir's hosts database (what Settings → Hosts would store), and install the rig's
 * `ops` key as the server's own SSH key (<data>/ssh/id_ed25519). Trust comes from known_hosts (`trust`), which the server
 * adopts into the database at start.
 */
export function seedRigHosts(dataDir: string, names: readonly string[], vault: boolean): void {
	mkdirSync(join(dataDir, "ssh"), { recursive: true, mode: 0o700 });
	copyFileSync(RIG_KEY, join(dataDir, "ssh", "id_ed25519"));
	copyFileSync(`${RIG_KEY}.pub`, join(dataDir, "ssh", "id_ed25519.pub"));
	chmodSync(join(dataDir, "ssh", "id_ed25519"), 0o600);
	if (names.length === 0) return;
	const seed = JSON.parse(readFileSync(RIG_SEED, "utf8")) as { hosts: { name: string; address: string; port: number; user: string; tier: HostTier; cwd?: string; tags?: string[] }[] };
	const store = new HostStore(dataDir);
	try {
		const now = Date.now();
		for (const h of seed.hosts.filter((x) => names.includes(x.name))) {
			store.insert({
				name: h.name,
				address: h.address,
				port: h.port,
				user: h.user,
				tier: h.tier,
				identity: vault ? "vault:rig-admin" : "none",
				...(vault ? { privilegedUser: "admin" } : {}),
				agentKeyReads: vault,
				tags: h.tags ?? [],
				...(h.cwd === undefined ? {} : { cwd: h.cwd }),
				source: "owner-ui",
				createdAt: now,
				updatedAt: now,
			});
		}
	} finally {
		store.close();
	}
}

/** compose.e2e.yml over the repo's docker-compose.yml. */
export const COMPOSE_FILES = ["-f", join(REPO, "docker-compose.yml"), "-f", join(REPO, "packages", "e2e", "compose.e2e.yml")];

/** The in-repo stdio MCP server (tools echo, danger, crash, env). */
export const MCP_TEST_SERVER = join(SERVER_DIR, "test", "fixtures", "mcp-test-server.mjs");
/** Hermetic stand-in for `/opt/pi-web-access/node_modules/.bin/pi-web-access-mcp` when running server outside the container image. */
export const FAKE_WEB_ACCESS_MCP = join(SERVER_DIR, "test", "fixtures", "fake-web-access-mcp.mjs");

/** The server's and the gatekeeper's images for container mode, built by global-setup under e2e-only tags. */
export const E2E_JEFFI_IMAGE = "jeffi:e2e";
export const E2E_GATEKEEPER_IMAGE = "jeffi-gatekeeper:e2e";

/** The browser container image (docker/browser/build.sh). */
export const BROWSER_IMAGE = process.env.BROWSER_IMAGE ?? "jeffi-browser:1";

/** Master password of the fake vault used by e2e tests. */
export const E2E_VAULT_PASSWORD = "e2e master password 1234";
export const FAKE_BW = join(SERVER_DIR, "test", "fixtures", "fake-bw.mjs");

/** The admin account every e2e daemon gets (created through the setup endpoint, like the Create admin screen). */
export const E2E_ADMIN = { username: "owner", password: "e2e-admin-password-0123" };
export const SESSION_COOKIE = "jeffi_session";

export class Daemon {
	readonly root: string;
	/** The admin's session (cookie value), once `start()` has created or logged in the admin. */
	session: string | undefined;
	readonly dataDir: string;
	port = 0;
	#child: ChildProcess | undefined;
	#log = "";
	readonly #options: DaemonOptions;

	constructor(options: DaemonOptions = {}) {
		this.#options = options;
		this.root = mkdtempSync(join(tmpdir(), "jeffi-e2e-"));
		this.dataDir = join(this.root, "data");
		mkdirSync(join(this.dataDir, "ssh"), { recursive: true, mode: 0o700 });
		// The owner settings a test needs, in the data dir's settings database (what the Settings screens would store).
		const settings = SettingsStore.open(this.dataDir);
		try {
			settings.save(GENERAL_SECTION, { ...GENERAL_DEFAULTS, name: "jeffi-e2e", approvalTimeoutMinutes: options.approvalTimeoutMinutes ?? 30, ...(options.maxTurns ? { maxTurns: options.maxTurns } : {}) });
			if (options.policy !== undefined) settings.save(POLICY_SECTION, POLICY_SECTION.parse(options.policy));
			if (options.browser) settings.save(BROWSER_SECTION, { ...BROWSER_SETTINGS_DEFAULTS, enabled: true });
			if (options.vault) settings.save(VAULT_SECTION, { ...settings.value(VAULT_SECTION), enabled: true, folders: ["jeffi"] });
		} finally {
			settings.close();
		}
		seedRigHosts(this.dataDir, options.hosts ?? Object.keys(RIG_PORTS), options.vault === true);
		if (options.vault) {
			const key = join(RIG_STATE, "admin_ed25519");
			const folder = "11111111-1111-4111-8111-111111111111";
			mkdirSync(join(this.root, "bin"), { recursive: true });
			symlinkSync(FAKE_BW, join(this.root, "bin", "bw"));
			mkdirSync(join(this.dataDir, "bw"), { recursive: true, mode: 0o700 });
			writeFileSync(
				join(this.dataDir, "bw", "fake-bw.json"),
				JSON.stringify({
					loggedIn: true,
					password: E2E_VAULT_PASSWORD,
					folders: [{ id: folder, name: "jeffi" }],
					items: [
						{
							id: "item-rig-admin",
							type: 5,
							name: "rig-admin",
							folderId: folder,
							sshKey: { privateKey: readFileSync(key, "utf8"), publicKey: readFileSync(`${key}.pub`, "utf8").trim() },
						},
						{ id: "item-api", type: 2, name: "api-token", folderId: folder, secureNote: { type: 0 }, fields: [{ name: "token", value: "tok_E2E_secret_value_42", type: 1 }] },
						...(options.vaultKeyItems ?? []).map((item) => ({
							id: item.id,
							type: 5,
							name: item.name,
							folderId: folder,
							notes: item.notes ?? null,
							sshKey: { privateKey: readFileSync(key, "utf8"), publicKey: readFileSync(`${key}.pub`, "utf8").trim() },
						})),
					],
				}),
			);
		}
		if (options.uiVault) {
			const folder = "11111111-1111-4111-8111-111111111111";
			mkdirSync(join(this.root, "bin"), { recursive: true });
			symlinkSync(FAKE_BW, join(this.root, "bin", "bw"));
			mkdirSync(join(this.dataDir, "bw"), { recursive: true, mode: 0o700 });
			writeFileSync(
				join(this.dataDir, "bw", "fake-bw.json"),
				JSON.stringify({
					loggedIn: false,
					password: E2E_VAULT_PASSWORD,
					email: options.uiVault.email,
					apiKey: { clientId: options.uiVault.clientId, clientSecret: options.uiVault.clientSecret },
					folders: [{ id: folder, name: "jeffi" }],
					items: [{ id: "item-api", type: 2, name: "api-token", folderId: folder, secureNote: { type: 0 }, fields: [{ name: "token", value: "tok_E2E_secret_value_42", type: 1 }] }],
					...options.uiVault.account,
				}),
			);
		}
		if (options.mcp !== undefined) {
			const mcp = new McpUiStore(this.dataDir);
			try {
				for (const s of options.mcp) mcp.save("url" in s ? { name: s.name, transport: "http", url: s.url } : { name: s.name, transport: "stdio", command: s.command, args: s.args ?? [] }, []);
			} finally {
				mcp.close();
			}
		}
		const trust = options.trust ?? Object.keys(RIG_PORTS);
		if (trust.length > 0) trustRigHosts(this.dataDir, trust);
	}

	get url(): string {
		return `http://127.0.0.1:${this.port}`;
	}

	get log(): string {
		if (this.#options.container) {
			try {
				return this.#compose(["logs", "--no-log-prefix", "--no-color"]);
			} catch {
				return this.#log;
			}
		}
		return this.#log;
	}

	get pid(): number | undefined {
		return this.#child?.pid;
	}

	/** Container mode: the compose project (the server + gatekeeper) and the gatekeeper's label instance. */
	readonly project = `jeffi-e2e-${randomBytes(5).toString("hex")}`;
	readonly gatekeeperInstance = `e2e${randomBytes(5).toString("hex")}`;

	#compose(args: string[]): string {
		const env = {
			...process.env,
			E2E_PROJECT: this.project,
			E2E_UID: String(process.getuid?.() ?? 1000),
			E2E_GID: String(process.getgid?.() ?? 1000),
			E2E_PORT: String(this.port),
			E2E_DATA: this.dataDir,
			E2E_BROWSER_IMAGE: BROWSER_IMAGE,
			E2E_JEFFI_IMAGE,
			E2E_GATEKEEPER_IMAGE,
			E2E_GK_INSTANCE: this.gatekeeperInstance,
		};
		return execFileSync("docker", ["compose", "-p", this.project, ...COMPOSE_FILES, ...args], { env, encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] });
	}

	/** Container mode: `docker compose ps` id of a service. */
	containerId(service: "jeffi" | "gatekeeper"): string {
		return this.#compose(["ps", "-q", service]).trim();
	}

	async #startContainer(): Promise<void> {
		const serverLog = () => {
			try {
				return this.#compose(["logs", "--no-log-prefix", "--no-color", "jeffi"]);
			} catch {
				return "";
			}
		};
		const started = (log: string) => (log.match(/\[jeffi\] listening on/g) ?? []).length;
		const before = started(serverLog());
		this.#compose(["up", "-d", "--no-build"]);
		const deadline = Date.now() + 60_000;
		for (;;) {
			if (started(serverLog()) > before) return;
			if (Date.now() > deadline) throw new Error(`Jeffi (container) did not start:\n${this.log}`);
			await new Promise((r) => setTimeout(r, 250));
		}
	}

	async start(): Promise<void> {
		if (this.port === 0) this.port = await freePort();
		if (this.#options.container) await this.#startContainer();
		else await this.#startProcess();
		if (this.#options.noAdmin !== true) await this.signIn();
	}

	/** The `Cookie` header value for the admin's session. */
	get cookie(): string {
		if (this.session === undefined) throw new Error("no admin session (noAdmin, or not started)");
		return `${SESSION_COOKIE}=${this.session}`;
	}

	/**
	 * Create the admin on a fresh data dir (POST /api/auth/setup, what the Create admin screen does), then log in;
	 * keeps the session cookie. A session that still validates is kept (sessions survive restarts).
	 */
	async signIn(): Promise<void> {
		if (this.session !== undefined) {
			const state = (await (await fetch(`${this.url}/api/auth/state`, { headers: { cookie: this.cookie } })).json()) as { user?: unknown };
			if (state.user !== undefined) return;
			this.session = undefined;
		}
		const post = (path: string) => fetch(`${this.url}/api/auth/${path}`, { method: "POST", headers: { "content-type": "application/json", origin: this.url }, body: JSON.stringify(E2E_ADMIN) });
		const created = await post("setup");
		if (!created.ok && created.status !== 409) throw new Error(`could not create the admin: ${created.status} ${await created.text()}`);
		const res = await post("login");
		if (!res.ok) throw new Error(`could not sign in to Jeffi: ${res.status} ${await res.text()}`);
		const set = res.headers.get("set-cookie") ?? "";
		const match = new RegExp(`${SESSION_COOKIE}=([^;]+)`).exec(set);
		if (!match) throw new Error("Jeffi set no session cookie");
		this.session = match[1];
	}

	async #startProcess(): Promise<void> {
		// One process (node --import tsx), so SIGKILL really kills the server and nothing is left behind.
		const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
			cwd: SERVER_DIR,
			env: {
				...process.env,
				AGENT_DATA: this.dataDir,
				PORT: String(this.port),
				BIND: "127.0.0.1",
				AGENT_DEV_FAUX: "1",
				AGENT_DEV_BROWSER_IMAGE: BROWSER_IMAGE,
				JEFFI_WEB_ACCESS_BIN: process.env.JEFFI_WEB_ACCESS_BIN ?? FAKE_WEB_ACCESS_MCP,
				...(this.#options.uiVault || this.#options.vault ? { PATH: `${join(this.root, "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}` } : {}),
				...this.#options.env,
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		this.#child = child;
		// A restart appends to the same log: wait for this process's own "listening on" line.
		const from = this.#log.length;
		const onData = (chunk: Buffer) => {
			this.#log += chunk.toString();
		};
		child.stdout!.on("data", onData);
		child.stderr!.on("data", onData);
		const deadline = Date.now() + 30_000;
		while (!this.#log.slice(from).includes("listening on")) {
			if (child.exitCode !== null) throw new Error(`Jeffi exited with ${child.exitCode}:\n${this.#log}`);
			if (Date.now() > deadline) throw new Error(`Jeffi did not start:\n${this.#log}`);
			await new Promise((r) => setTimeout(r, 50));
		}
	}

	/** SIGSTOP / SIGCONT: the process (and its sockets) freeze without closing, like a hung host or a dead network. */
	signal(signal: "SIGSTOP" | "SIGCONT"): void {
		if (this.#options.container) this.#compose(["kill", "-s", signal, "jeffi"]);
		else this.#child?.kill(signal);
	}

	/** kill -9: no shutdown hooks run. */
	async kill9(): Promise<void> {
		if (this.#options.container) {
			this.#compose(["kill", "-s", "SIGKILL", "jeffi"]);
			return;
		}
		const child = this.#child;
		if (child === undefined || child.exitCode !== null) return;
		const exited = new Promise((r) => child.once("exit", r));
		child.kill("SIGKILL");
		await exited;
		this.#log += "\n--- SIGKILL ---\n";
	}

	async stop(): Promise<void> {
		if (this.#options.container) {
			this.#compose(["stop", "-t", "10", "jeffi"]);
			return;
		}
		const child = this.#child;
		if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
		const exited = new Promise((r) => child.once("exit", r));
		child.kill("SIGTERM");
		const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
		await exited;
		clearTimeout(timer);
	}

	async dispose(): Promise<void> {
		await this.stop();
		if (this.#options.container) {
			// A browser the server did not stop (it was killed) would hold the sessions volume: remove it first.
			const left = execFileSync("docker", ["ps", "-aq", "--filter", `label=jeffi.gatekeeper=${this.gatekeeperInstance}`], { encoding: "utf8" }).trim();
			if (left !== "") execFileSync("docker", ["rm", "-f", ...left.split("\n")], { stdio: "ignore" });
			if (process.env.E2E_KEEP !== "1") this.#compose(["down", "-v", "-t", "5"]);
		}
		if (process.env.E2E_KEEP !== "1") rmSync(this.root, { recursive: true, force: true });
	}

	/** Every audit record written so far. */
	audit(): Record<string, unknown>[] {
		const dir = join(this.dataDir, "audit");
		if (!existsSync(dir)) return [];
		return readdirSync(dir)
			.filter((f) => f.endsWith(".jsonl"))
			.flatMap((f) => readFileSync(join(dir, f), "utf8").split("\n"))
			.filter((l) => l.trim() !== "")
			.map((l) => JSON.parse(l) as Record<string, unknown>);
	}

	auditText(): string {
		const dir = join(this.dataDir, "audit");
		if (!existsSync(dir)) return "";
		return readdirSync(dir)
			.map((f) => readFileSync(join(dir, f), "utf8"))
			.join("");
	}

	/** A protocol client for setup steps that are not under test. */
	async ws(): Promise<WsClient> {
		return WsClient.connect(this.url, this.cookie);
	}
}

export class WsClient {
	readonly frames: ServerFrame[] = [];
	#seq = 0;
	readonly socket: WebSocket;
	private constructor(socket: WebSocket) {
		this.socket = socket;
		socket.on("message", (data) => this.frames.push(JSON.parse(data.toString()) as ServerFrame));
	}

	/** `cookie`: the admin's session (Daemon.cookie); the Origin is the daemon's own, as a browser would send. */
	static async connect(url: string, cookie: string): Promise<WsClient> {
		const socket = new WebSocket(`${url.replace(/^http/, "ws")}/ws`, { headers: { cookie }, origin: url });
		const client = new WsClient(socket);
		await new Promise<void>((r, j) => {
			socket.once("open", () => r());
			socket.once("error", j);
		});
		await client.wait((f) => f.type === "hello");
		return client;
	}

	async wait<T extends ServerFrame>(predicate: (f: ServerFrame) => boolean, timeoutMs = 15_000): Promise<T> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const found = this.frames.find(predicate);
			if (found) return found as T;
			if (Date.now() > deadline) throw new Error(`timed out; frames: ${this.frames.map((f) => f.type).join(",")}`);
			await new Promise((r) => setTimeout(r, 25));
		}
	}

	async request(frame: Record<string, unknown> & { type: ClientFrame["type"] }): Promise<Extract<ServerFrame, { type: "ack" }>> {
		const reqId = `e2e-${++this.#seq}`;
		this.socket.send(JSON.stringify({ ...frame, reqId }));
		return this.wait((f) => f.type === "ack" && f.reqId === reqId);
	}

	close(): void {
		this.socket.close();
	}
}
