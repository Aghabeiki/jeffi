/**
 * The browser, wired: the session manager, the `browser` tool (offered while Settings → Browser has it on), the gate
 * hooks, the live view and the files the UI may fetch. See docs/REFERENCE.md "Browser".
 */
import { join, resolve, sep } from "node:path";
import type { BrowserStatus, FillOutcome, BrowserValues } from "@jeffi/shared/protocol";
import { defineExtension, type Extension } from "@earendil-works/pi-durable";
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { vaultRuntimeRoot } from "../vault/bw.ts";
import type { VaultService } from "../vault/service.ts";
import { ensureAgentKey } from "../hosts/store.ts";
import { AutoBackend, type BrowserBackend, DirectBackend, GatekeeperBackend } from "./backend.ts";
import { type BrowserConfig, browserConfigFrom } from "./config.ts";
import { type BrowserLocale, hostLocale, resolveBrowserLocale } from "./locale.ts";
import { type DockerRunner, dockerRunner } from "./docker.ts";
import type { LivePromptPort } from "../approvals/live.ts";
import type { HaClient } from "../ha/client.ts";
import { type BrowserGate, createBrowserGate } from "./gate.ts";
import { BrowserManager } from "./manager.ts";
import { RemoteGatekeeperBackend } from "./remote-backend.ts";
import { BrowserRefusal } from "./actions.ts";
import { createBrowserTool } from "./tool.ts";
import type { VncTarget } from "./vnc.ts";


export interface BrowserRuntimeOptions {
	config: BrowserConfig;
	dataDir: string;
	vault?: VaultService;
	/** Whether the vault is on right now (Settings → Vault); default: on when `vault` is given. */
	vaultEnabled?: () => boolean;
	/** Test seams: a backend, docker runner (direct), socket directory, sweep interval. */
	backend?: BrowserBackend;
	run?: DockerRunner;
	socketRoot?: string;
	/** The `ssh` binary for the remote gatekeeper (default `ssh` on PATH). */
	sshPath?: string;
	sweepMs?: number;
	/** The environment the host's own locale is read from (default `process.env`). */
	env?: NodeJS.ProcessEnv;
	log?: (line: string) => void;
}

export const BROWSER_EXTENSION = "jeffi-browser";

export class BrowserRuntime {
	readonly manager: BrowserManager;
	readonly config: BrowserConfig;
	readonly #options: BrowserRuntimeOptions;
	readonly #dataDir: string;
	#started = false;
	#prompts: LivePromptPort | undefined;
	#home: Pick<HaClient, "homeConfig"> | undefined;

	constructor(options: BrowserRuntimeOptions) {
		this.#options = options;
		this.config = options.config;
		this.#dataDir = resolve(options.dataDir);
		this.manager = new BrowserManager({
			config: options.config,
			dataDir: this.#dataDir,
			backend: options.backend ?? createBackend(options.config, this.#dataDir, options),
			vaultAccess: () => (options.vault === undefined || !this.#vaultOn() || this.#prompts === undefined ? undefined : { vault: options.vault, prompts: this.#prompts }),
			...(options.sweepMs === undefined ? {} : { sweepMs: options.sweepMs }),
			locale: () => this.#locale(),
			...(options.log === undefined ? {} : { log: options.log }),
		});
	}

	/**
	 * The `browser` tool, and pi-durable's fit-images hook: screenshots are fitted to the conversation model's image limits
	 * before they are stored (a model without image input gets pi-durable's placeholder instead).
	 */
	async extensions(enabled: boolean): Promise<Extension[]> {
		return [this.toolExtension(enabled), createFitImagesExtension(await createNodePiImages({ worker: false }))];
	}

	/** The tool's extension: the tool while the browser is on, else an empty one in the same slot (installing it replaces the other). */
	toolExtension(enabled: boolean): Extension {
		return defineExtension({
			name: BROWSER_EXTENSION,
			tools: enabled ? [createBrowserTool({ manager: this.manager, ...(this.#options.vault === undefined ? {} : { vault: this.#options.vault, vaultEnabled: this.#vaultOn }) })] : [],
		});
	}

	/**
	 * What the browsers need once the rest of the server exists (set once, before browsers start): where a page's passkey
	 * request asks the owner (the approvals' live prompts), and Home Assistant, whose time zone and language are the
	 * owner's (locale.ts).
	 */
	connect(deps: { prompts: LivePromptPort; home: Pick<HaClient, "homeConfig"> }): void {
		this.#prompts = deps.prompts;
		this.#home = deps.home;
	}

	#locale(): BrowserLocale {
		const home = this.#home?.homeConfig();
		return resolveBrowserLocale({ home: { timeZone: home?.time_zone, language: home?.language }, host: hostLocale(this.#options.env) });
	}

	/** The owner's "Fill from vault" (the `browser_fill` frame). */
	fill(conversationId: string): FillOutcome {
		return this.manager.fill(conversationId);
	}

	/** The vault was turned on or off: running browsers start or stop their passkey guard. */
	syncPasskeys(): Promise<void> {
		return this.manager.syncPasskeys();
	}

	/**
	 * Settings → Browser changed: limits apply to the next check. Moving to another mode or remote host first stops every
	 * running browser where it runs (the old backend), then switches, and forgets what was learned about the old one
	 * (availability, leftovers, `start`), so the next `start()` reconciles the new host.
	 */
	async apply(settings: BrowserValues): Promise<void> {
		const next = browserConfigFrom(settings, { image: this.config.image, dockerPath: this.config.dockerPath, gatekeeperSocket: this.config.gatekeeperSocket, sessionsDir: this.config.sessionsDir });
		const moved = this.config.mode !== next.mode || JSON.stringify(this.config.remote) !== JSON.stringify(next.remote);
		if (moved) await this.manager.stopAll();
		Object.assign(this.config, next);
		if (moved) {
			this.manager.backendMoved();
			this.#started = false;
		}
	}

	/** The browser was turned off: stop every running one. */
	stopAll(): Promise<void> {
		return this.manager.stopAll();
	}

	/** The browser's part of the approval gate (`browser.<action>`, live-origin scope, vault fill). */
	gate(): BrowserGate {
		return createBrowserGate(this.manager, { vault: this.#vaultOn });
	}

	readonly #vaultOn = (): boolean => this.#options.vault !== undefined && (this.#options.vaultEnabled?.() ?? true);

	/** Reap leftovers of this instance; returns the boot-log line. */
	async start(): Promise<string> {
		if (this.#started) return "browser: on";
		this.#started = true;
		const removed = await this.manager.start();
		const why = await this.manager.unavailable();
		return `browser: ${why === undefined ? `on (${this.manager.backend.describe()}, max ${this.config.maxSessions})` : `not available yet: ${why} (will retry on each use)`}${removed > 0 ? `; removed ${removed} leftover container(s)` : ""}`;
	}

	status(): BrowserStatus {
		return { image: this.config.image, sessions: this.manager.status() };
	}

	onChange(listener: () => void): () => void {
		return this.manager.onChange(listener);
	}

	async stop(conversationId: string): Promise<boolean> {
		return this.manager.stop(conversationId);
	}

	/**
	 * The VNC live view of a conversation's browser (api/server.ts `/ws/browser-vnc`): "none" without a running browser,
	 * "no-screen" when it runs without one, else the target to bridge to.
	 */
	vnc(conversationId: string): VncTarget | "none" | "no-screen" {
		const session = this.manager.get(conversationId);
		if (session === undefined) return "none";
		return session.vncTarget() ?? "no-screen";
	}

	/**
	 * A screenshot or download the UI may fetch, or undefined (never outside the conversation's browser directory). It does
	 * not check that the file exists: the route streams it and answers 404 for one that is gone (src/browser/api.ts).
	 */
	file(conversationId: string, kind: "shots" | "downloads", name: string): string | undefined {
		if (!/^\d+$/.test(conversationId) || name === "" || name.includes("/") || name.includes("\\") || name.startsWith(".")) return undefined;
		const base = kind === "shots" ? resolve(this.#dataDir, "browser", conversationId, "shots") : resolve(this.manager.backend.filesDir(conversationId), "downloads");
		const path = resolve(base, name);
		if (!path.startsWith(base + sep)) return undefined;
		return path;
	}

	close(): Promise<void> {
		return this.manager.close();
	}
}

/**
 * The remote gatekeeper in remote mode; otherwise the local gatekeeper when its socket exists, else the Docker CLI
 * directly (development, tests). Checked on every launch.
 */
/** The server's own SSH key, created on first use (hosts/store.ts); the remote gatekeeper never runs `ssh` before it exists. */
async function agentKeyFile(dataDir: string): Promise<string> {
	const key = await ensureAgentKey(dataDir);
	if (key.error !== undefined) throw new BrowserRefusal(key.error);
	return key.path;
}

function createBackend(config: BrowserConfig, dataDir: string, options: Pick<BrowserRuntimeOptions, "run" | "socketRoot" | "sshPath">): BrowserBackend {
	// Each session creates its own socket directory (and so this root, mode 0700) in prepareDirs (src/browser/launch.ts).
	const socketRoot = async (): Promise<string> => options.socketRoot ?? join(await vaultRuntimeRoot(), "br");
	return new AutoBackend({
		socket: config.gatekeeperSocket,
		mode: () => config.mode,
		gatekeeper: () => new GatekeeperBackend({ socket: config.gatekeeperSocket, sessionsDir: config.sessionsDir }),
		direct: () => new DirectBackend({ config, run: options.run ?? dockerRunner(config.dockerPath), dataDir, socketRoot }),
		remote: () =>
			new RemoteGatekeeperBackend({
				dataDir,
				socketRoot,
				agentKey: () => agentKeyFile(dataDir),
				remote: () => config.remote,
				maxDownloadBytes: () => config.downloadMaxBytes,
				...(options.sshPath === undefined ? {} : { sshPath: options.sshPath }),
			}),
	});
}
