/**
 * The server entrypoint: load config, open the durable runtime, serve the API. SIGINT/SIGTERM close the API, the Harness
 * and the SSH connections; a second signal exits at once.
 *
 * `main.ts reset-admin [--clear]` is the password recovery command instead (src/auth/cli.ts).
 */
import { startApp } from "./app.ts";
import { resetAdmin } from "./auth/cli.ts";
import { ConfigError, loadConfig, resolveDirs } from "./config/index.ts";
import { loadGuard } from "./config/guard.ts";
import { applyPendingImport } from "./store/data-import.ts";
import { SettingsStore } from "./store/settings.ts";
import { captureConsole } from "./diagnostics/console.ts";
import { Diagnostics } from "./diagnostics/index.ts";
import { reportProblem } from "./diagnostics/problem.ts";

// Everything the server writes (database, audit log, keys) is for the owner only, on bare metal as in the image.
process.umask(0o077);

// A stray rejection is logged with context instead of killing the daemon with Node's default crash; the durable store
// keeps its own state, so carrying on is safe, and the log shows what to fix.
process.on("unhandledRejection", (reason) => {
	console.error("[jeffi] unhandled rejection:", reason);
});

/** Set once the data directory is known; flushed before an exit that follows a logged error. */
let diagnostics: Diagnostics | undefined;

async function main(): Promise<void> {
	const config = loadConfig();
	// Before anything opens the data folder. A failure ends the start: never run on half of an import.
	const imported = applyPendingImport(config.dataDir);
	diagnostics = new Diagnostics(config.dataDir);
	captureConsole(diagnostics);
	if (imported) console.log("[jeffi] the imported data is in place");
	// The guard reads Settings → Policy live from this handle; it is closed after the app.
	const settings = SettingsStore.open(config.dataDir);
	let app: Awaited<ReturnType<typeof startApp>>;
	try {
		const guard = await loadGuard(config, settings);
		// Written here: the import has replaced the audit log that was there when it was asked for.
		if (imported) guard.audit({ kind: "approval", at: Date.now(), callId: "", conversationId: "", decision: "allow_once", note: "owner imported all data" });
		app = await startApp({ config, guard, settings, diagnostics });
	} catch (error) {
		settings.close();
		throw error;
	}
	const model = await app.runtime.modelReady();
	console.log(`[jeffi] data ${config.dataDir}`);
	const hostList = app.runtime.hosts.list();
	console.log(`[jeffi] ${hostList.length} host(s): ${hostList.map((h) => `${h.name}(${h.tier})`).join(", ") || "none"}`);
	console.log(`[jeffi] model ${app.runtime.modelSetup.ref.provider}/${app.runtime.modelSetup.ref.modelId}: ${model.ready ? "ready" : `NOT READY (${model.reason})`}`);
	for (const notice of [...app.runtime.brain.notices, ...app.notify.notices()]) console.log(`[jeffi] ${notice}`);
	const vault = app.runtime.vaultRuntime;
	if (vault.enabled) console.log(`[jeffi] vault: on (bw ${vault.service.config.bwPath}), locked until the owner unlocks it`);
	else console.log("[jeffi] vault: not set up (enable it in Settings → Vault)");
	console.log(`[jeffi] ${app.runtime.browserNotice ?? "browser: off"}`);
	console.log(`[jeffi] listening on ${app.url}`);

	let stopping = false;
	const stop = (signal: string) => {
		if (stopping) {
			console.log(`[jeffi] ${signal} again, exiting now`);
			process.exit(1);
		}
		stopping = true;
		console.log(`[jeffi] ${signal}: shutting down`);
		const force = setTimeout(() => {
			console.error("[jeffi] shutdown took too long, exiting");
			void diagnostics?.flush().then(() => process.exit(1));
		}, 15_000);
		force.unref();
		app.close().then(
			() => {
				settings.close();
				console.log("[jeffi] stopped");
				process.exit(0);
			},
			(error) => {
				console.error("[jeffi] shutdown failed:", error);
				void diagnostics?.flush().then(() => process.exit(1));
			},
		);
	};
	process.on("SIGINT", () => stop("SIGINT"));
	process.on("SIGTERM", () => stop("SIGTERM"));
	void app.runtime.harness.closed.then((end) => {
		if (end.kind === "failed" && !stopping) {
			console.error("[jeffi] the durable session failed:", end.error);
			void diagnostics?.flush().then(() => process.exit(1));
		}
	});
}

if (process.argv[2] === "reset-admin") {
	resetAdmin(process.argv.slice(3), resolveDirs().dataDir).then(
		(code) => process.exit(code),
		(error) => {
			console.error("reset-admin failed:", (error as Error).message);
			process.exit(1);
		},
	);
} else {
	main().catch((error) => {
		if (error instanceof ConfigError) reportProblem("error", "config_invalid", {}, `[jeffi] ${error.message}`, error);
		else console.error("[jeffi] failed to start:", error);
		void Promise.resolve(diagnostics?.flush()).then(() => process.exit(1));
	});
}
