/** Wires config, runtime and API together; used by main.ts and by the tests. */
import type { AddressInfo } from "node:net";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ApiServer } from "./api/server.ts";
import { AgentRuntime, type RuntimeOptions } from "./harness/runtime.ts";
import { SettingsStore } from "./store/settings.ts";
import { Diagnostics } from "./diagnostics/index.ts";
import { NotifyService, type NotifyServiceOptions } from "./notify/index.ts";

export interface AppOptions extends RuntimeOptions {
	/** Default: $PORT / $BIND (7420 on 127.0.0.1); tests pass port 0. */
	port?: number;
	bind?: string;
	/** The Home Assistant Ingress listener (default: config.server.ingressPort / ingressPeer, see src/auth/ingress.ts); tests pass port 0 and their own peer. */
	ingressPort?: number;
	ingressBind?: string;
	ingressPeer?: string;
	webDist?: string;
	heartbeatMs?: number;
	/** The JEFFI_ORIGINS value (default: the process env); tests pass their own. */
	originsEnv?: string;
	/** After an import: restart the server (tests pass their own). */
	restart?: () => void;
	/** Notifier test seams (stub push service, extra sinks, coalescing window). */
	notify?: Pick<NotifyServiceOptions, "pushTransport" | "sinks" | "coalesceMs">;
}

export interface App {
	runtime: AgentRuntime;
	api: ApiServer;
	notify: NotifyService;
	address: AddressInfo;
	url: string;
	/** Where the Ingress listener runs, if it does. */
	ingressUrl?: string;
	close(): Promise<void>;
}

export async function startApp(options: AppOptions): Promise<App> {
	// The one shared settings store: the runtime (and every store inside) and the notifications share this handle.
	const settings = options.settings ?? SettingsStore.open(options.config.dataDir);
	// A store the caller passed in stays open: it belongs to the caller, who may share it (the guard reads its policy).
	const closeSettings = () => {
		if (options.settings === undefined) settings.close();
	};
	const diagnostics = options.diagnostics ?? new Diagnostics(options.config.dataDir);
	let runtime: AgentRuntime;
	try {
		runtime = await AgentRuntime.open({ ...options, settings, diagnostics });
	} catch (error) {
		closeSettings();
		await options.guard.close?.();
		throw error;
	}
	const ingressPort = options.ingressPort ?? options.config.server.ingressPort;
	let notify: NotifyService | undefined;
	let api: ApiServer;
	try {
		notify = new NotifyService({ runtime, ...options.notify });
		api = new ApiServer({
			runtime,
			notify,
			...(options.webDist === undefined ? {} : { webDist: options.webDist }),
			...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
			...(options.originsEnv === undefined ? {} : { originsEnv: options.originsEnv }),
			...(options.restart === undefined ? {} : { restart: options.restart }),
			...(ingressPort === undefined ? {} : { ingressPort }),
			...(options.ingressBind === undefined ? {} : { ingressBind: options.ingressBind }),
			ingressPeer: options.ingressPeer ?? options.config.server.ingressPeer,
		});
	} catch (error) {
		notify?.close();
		await runtime.close();
		closeSettings();
		await options.guard.close?.();
		throw error;
	}
	let address: AddressInfo;
	try {
		address = await api.listen(options.port ?? options.config.server.port, options.bind ?? options.config.server.bind);
	} catch (error) {
		await api.close().catch(() => undefined);
		notify.close();
		await runtime.close();
		closeSettings();
		await options.guard.close?.();
		throw error;
	}
	const host = address.family === "IPv6" ? `[${address.address}]` : address.address;
	const ingressAddress = api.ingressAddress();
	let closing: Promise<void> | undefined;
	return {
		...(ingressAddress === undefined ? {} : { ingressUrl: `http://${ingressAddress.family === "IPv6" ? `[${ingressAddress.address}]` : ingressAddress.address}:${ingressAddress.port}` }),
		runtime,
		api,
		notify,
		address,
		url: `http://${host}:${address.port}`,
		close() {
			closing ??= (async () => {
				await api.close().catch((error) => console.error("api close failed:", error));
				notify.close();
				await runtime.close(BACKGROUND_CONTEXT);
				closeSettings();
				// After the runtime: its last tool outcomes and approvals are audited while it closes.
				await options.guard.close?.();
				await diagnostics.close();
			})();
			return closing;
		},
	};
}
