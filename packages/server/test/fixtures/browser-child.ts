/**
 * For browser-docker.test.ts: start one browser session, say "ready", then wait to be killed (kill -9).
 * Args: <dataDir> <image> [<gatekeeper socket> <sessionsDir>] (with the last two: the gatekeeper backend).
 */
import { DirectBackend, GatekeeperBackend } from "../../src/browser/backend.ts";
import { browserConfig } from "../browser-helpers.ts";
import { dockerRunner } from "../../src/browser/docker.ts";
import { BrowserManager } from "../../src/browser/manager.ts";

const [dataDir, image, socket, sessionsDir] = process.argv.slice(2) as [string, string, string?, string?];
const config = browserConfig({}, { image });
const backend =
	socket === undefined || sessionsDir === undefined
		? new DirectBackend({ config, run: dockerRunner("docker"), dataDir, socketRoot: async () => `${dataDir}/s` })
		: new GatekeeperBackend({ socket, sessionsDir });
const manager = new BrowserManager({ config, dataDir, backend });
await manager.start();
await manager.ensure("1");
process.stdout.write("ready\n");
setInterval(() => undefined, 60_000);
