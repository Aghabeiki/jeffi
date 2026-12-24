/**
 * Opt-in: real SSH through pi-env against the Docker sshd rig. Run `rig/up.sh`, then
 *   RIG_SEED=$PWD/rig/.state/rig-seed.json npm test -w @jeffi/server
 * Host keys are trusted through the WebSocket `host_trust` frames into a throwaway known_hosts.
 */
import { readFileSync } from "node:fs";
import type { HostTrustAckData, Item, ServerFrame, ToolResultItem } from "@jeffi/shared/protocol";
import { afterAll, describe, expect, it } from "vitest";
import { createScriptedGuard } from "./fallback-guard.ts";
import { type App, startApp } from "../src/app.ts";
import { RIG_SEED, rigHosts } from "./rig-helpers.ts";
import { answer, fauxModels, removeDir, TestClient, tempDir, testConfig, toolCall, waitFor } from "./helpers.ts";

describe.skipIf(!RIG_SEED)("rig (real SSH via pi-env)", () => {
	let app: App | undefined;
	let dir: string | undefined;
	let client: TestClient | undefined;
	afterAll(async () => {
		client?.close();
		await app?.close();
		if (dir !== undefined) await removeDir(dir);
	});

	it("trusts a host key, then runs bash/read/edit on a rig host", async () => {
		dir = await tempDir("jeffi-rig-");
		const hosts = rigHosts(dir);
		const lab = hosts.find((h) => h.tier === "lab") ?? hosts[0]!;
		const file = `/tmp/jeffi-rig-${process.pid}-${Date.now()}.conf`;
		const faux = fauxModels();
		faux.faux.setResponses([
			toolCall("bash", { host: lab.name, command: `whoami; printf 'listen=80\\nmode=old\\n' > ${file}` }, "c1"),
			toolCall("read", { host: lab.name, path: file }, "c2"),
			toolCall("edit", { host: lab.name, path: file, edits: [{ oldText: "mode=old", newText: "mode=new" }] }, "c3"),
			toolCall("bash", { host: lab.name, command: `cat ${file}; rm -f ${file}; exit 3` }, "c4"),
			toolCall("ls", { host: lab.name, path: "/srv/app" }, "c5"),
			answer("done"),
		]);
		app = await startApp({
			config: testConfig(dir, hosts),
			guard: createScriptedGuard(),

			port: 0,
			bind: "127.0.0.1",
			modelSetup: faux.setup,
			webDist: `${dir}/no-web`,
		});
		client = await TestClient.connect(app.url);
		const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
		expect(hello.hosts.find((h) => h.name === lab.name)?.status).toBe("untrusted");

		const scan = await client.request({ type: "host_trust", host: lab.name, action: "scan" });
		expect(scan.ok).toBe(true);
		const data = (scan.ok ? scan.data : undefined) as unknown as HostTrustAckData;
		expect(data.keys.length).toBeGreaterThan(0);
		expect(data.fingerprint).toMatch(/^SHA256:/);
		expect(data.keyType).toBe(data.keys[0]!.keyType);
		const accept = await client.request({ type: "host_trust", host: lab.name, action: "accept", fingerprint: data.fingerprint });
		expect(accept.ok).toBe(true);
		await client.next((f) => f.type === "hosts" && f.hosts.some((h) => h.name === lab.name && h.status === "unknown"));

		const root = hello.rootConversationId;
		await client.request({ type: "subscribe", conversationId: root });
		await client.request({ type: "submit", conversationId: root, text: "check the rig", requestId: "rig-1" });
		const items = (): Item[] => {
			const byId = new Map<string, Item>();
			for (const f of client!.frames) if ((f.type === "snapshot" || f.type === "items") && f.conversationId === root) for (const i of f.items) byId.set(i.id, i);
			return [...byId.values()].sort((a, b) => Number(a.id) - Number(b.id));
		};
		await waitFor(() => items().some((i) => i.type === "assistant" && i.text === "done"), 60_000, "rig run");
		const results = Object.fromEntries(items().filter((i): i is ToolResultItem => i.type === "tool_result").map((r) => [r.callId, r]));
		expect(results.c1).toMatchObject({ isError: false, exitCode: 0, host: lab.name });
		expect(results.c1!.output.trim()).toBe(lab.user ?? results.c1!.output.trim());
		expect(results.c2!.output).toContain("mode=old");
		expect(results.c3).toMatchObject({ isError: false });
		expect(results.c3!.diff).toContain("+mode=new");
		expect(results.c4).toMatchObject({ isError: true, exitCode: 3 });
		expect(results.c4!.output).toContain("mode=new");
		expect(results.c5).toMatchObject({ isError: false });
		const status = app.runtime.hosts.list().find((h) => h.name === lab.name);
		expect(status).toMatchObject({ status: "connected" });
		expect(status?.platform).toMatch(/^linux\//);

		// Trust survives a restart: the accepted key is in the server's own known_hosts.
		const knownHosts = readFileSync(app.runtime.hosts.knownHostsFile, "utf8");
		console.log("known_hosts:", knownHosts.split("\n")[0]?.slice(0, 60));
		client.close();
		await app.close();
		faux.faux.setResponses([toolCall("bash", { host: lab.name, command: "echo again" }, "d1"), answer("again done")]);
		app = await startApp({
			config: testConfig(dir, hosts),
			guard: createScriptedGuard(),

			port: 0,
			bind: "127.0.0.1",
			modelSetup: faux.setup,
			webDist: `${dir}/no-web`,
		});
		expect(app.runtime.hosts.status(lab.name)).toBe("unknown");
		client = await TestClient.connect(app.url);
		await client.next((f) => f.type === "hello");
		await client.request({ type: "subscribe", conversationId: root });
		await client.request({ type: "submit", conversationId: root, text: "again", requestId: "rig-2" });
		await waitFor(() => items().some((i) => i.type === "assistant" && i.text === "again done"), 60_000, "rig run after restart");
		const again = items().find((i): i is ToolResultItem => i.type === "tool_result" && i.callId === "d1");
		expect(again).toMatchObject({ isError: false, exitCode: 0, output: "again\n" });
	}, 120_000);
});
