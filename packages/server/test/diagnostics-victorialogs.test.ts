/** The events reach a real VictoriaLogs and are found there by chat id. Needs Docker; skipped loudly without it. */
import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Diagnostics } from "../src/diagnostics/index.ts";
import { sendTest } from "../src/diagnostics/send.ts";
import { DIAGNOSTICS_SECTION } from "../src/diagnostics/settings.ts";
import { SettingsStore } from "../src/store/settings.ts";
import { removeDir, tempDir, waitFor } from "./helpers.ts";

const IMAGE = "victoriametrics/victoria-logs:v1.56.0";

const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const hasDocker = (() => {
	try {
		docker("info");
		return true;
	} catch {
		process.stderr.write("\nSKIPPED: the VictoriaLogs container test (diagnostics-victorialogs.test.ts) needs Docker, which is not available.\n\n");
		return false;
	}
})();

describe.skipIf(!hasDocker)("diagnostic logs in VictoriaLogs", () => {
	let container: string;
	let base: string;
	let dir: string;
	let store: SettingsStore;
	let diagnostics: Diagnostics;

	beforeAll(async () => {
		container = docker("run", "--detach", "--publish", "127.0.0.1::9428", IMAGE);
		base = `http://${docker("port", container, "9428/tcp").split("\n")[0]}`;
		await waitFor(() => fetch(`${base}/health`).then((r) => r.ok, () => false), 30_000, "VictoriaLogs");
		dir = await tempDir();
		store = SettingsStore.open(dir);
		diagnostics = new Diagnostics(dir);
		diagnostics.sendTo(store);
		store.save(DIAGNOSTICS_SECTION, { server: { url: `${base}/insert/opentelemetry/v1/logs`, auth: "none" } });
	}, 180_000);

	afterAll(async () => {
		await diagnostics?.close();
		store?.close();
		if (container) docker("rm", "--force", "--volumes", container);
		if (dir) await removeDir(dir);
	});

	it("receives the events and finds them by chat id", async () => {
		expect(await sendTest(store, (text) => text)).toMatchObject({ ok: true });
		diagnostics.record({ event: "tool_call", level: "warn", chatId: 4711, tool: "bash", ok: false, codes: ["tool_error"], exitCode: 3 });
		diagnostics.record({ event: "run_end", level: "info", chatId: 4712 });
		const found = await waitFor(async () => {
			const res = await fetch(`${base}/select/logsql/query`, { method: "POST", body: new URLSearchParams({ query: "chatId:=4711" }) });
			const text = (await res.text()).trim();
			return text !== "" && text.split("\n").map((line) => JSON.parse(line) as Record<string, string>);
		}, 30_000, "the event in VictoriaLogs");
		expect(found).toHaveLength(1);
		expect(found[0]).toMatchObject({ _msg: "tool_call", chatId: "4711", tool: "bash", exitCode: "3" });
	}, 60_000);
});
