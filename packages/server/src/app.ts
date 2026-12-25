/** Wires config, runtime and API together; used by main.ts and by the tests. */
import type { AddressInfo } from "node:net";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ApiServer } from "./api/server.ts";
import { SETTINGS_SPECS } from "./api/settings-sections.ts";
import { AgentRuntime, type RuntimeOptions } from "./harness/runtime.ts";
import { SettingsStore } from "./store/settings.ts";
import { Diagnostics } from "./diagnostics/index.ts";
import { reportProblem } from "./diagnostics/problem.ts";
import { NotifyService, type NotifyServiceOptions } from "./notify/index.ts";

export interface AppOptions extends RuntimeOptions {
	/** Default: $PORT / $BIND (7420 on 127.0.0.1); tests pass port 0. */
	port?: number;
	bind?: string;
	/** The Home Assistant Ingress listener (default: config.server.ingressPort / ingressPeer, see src/auth/ingress.ts); tests pass port 0 and their own peer. */
	ingressPort?: number;
	ingressBind?: string;
	ingressPeer?: string;
	/** The Wyoming listener for voice (default: config.server.voicePort / voicePeer); tests pass port 0 and their own peer. */
	voicePort?: number;
	voicePeer?: string;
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
		offReport();
		if (options.settings === undefined) settings.close();
	};
	const diagnostics = options.diagnostics ?? new Diagnostics(options.config.dataDir);
	// The one report of settings that cannot be read: those met so far (the guard read its policy already), then each new one.
	const offReport = settings.onUnreadable((found) => {
		if (found === undefined) return;
		const meanwhile = found.section === "policy" ? "Jeffi asks before every change" : "Jeffi uses the defaults";
		reportProblem("warn", "settings_unreadable", { section: found.section, keys: found.keys }, `[settings] the saved ${found.section} settings can't be read (${found.reason}); ${meanwhile} until they are saved again`);
	});
	let runtime: AgentRuntime;
	try {
		runtime = await AgentRuntime.open({ ...options, settings, diagnostics });
		// Every section once, so one that nothing has asked for yet cannot stay unseen.
		for (const spec of Object.values(SETTINGS_SPECS)) settings.get(spec.sectionDef);
	} catch (error) {
		closeSettings();
		await options.guard.close?.();
		throw error;
	}
	const ingressPort = options.ingressPort ?? options.config.server.ingressPort;
	const voicePort = options.voicePort ?? options.config.server.voicePort;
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
			...(voicePort === undefined ? {} : { voicePort }),
			voicePeer: options.voicePeer ?? options.config.server.voicePeer,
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
