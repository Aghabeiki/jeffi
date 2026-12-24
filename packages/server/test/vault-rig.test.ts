/**
 * Opt-in: the two-tier SSH credential split over real SSH against the Docker rig (`rig/up.sh`), with the fake `bw`
 * holding the rig's admin key. Reads run as `ops` with the server's own key; an approved write runs as `admin` with
 * the key from the vault, loaded into the server's own ssh-agent. Run with RIG_SEED set (as for rig.test.ts).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { HostTrustAckData, Item, ServerFrame, ToolResultItem } from "@jeffi/shared/protocol";
import { afterAll, describe, expect, it } from "vitest";
import { type App, startApp } from "../src/app.ts";
import { RIG_SEED, rigHosts, rigSeed } from "./rig-helpers.ts";
import { createGuard } from "../src/guard/index.ts";
import { policyWithDefaultLabels } from "./policy-labels-fixture.ts";
import { answer, fauxModels, removeDir, TestClient, tempDir, testConfig, toolCall, waitFor } from "./helpers.ts";
import { allFilesText, FOLDER_ID, MASTER, seedState, vaultSeed, writeFakeVault } from "./vault-helpers.ts";

const ADMIN_KEY = RIG_SEED === undefined || !existsSync(RIG_SEED) ? undefined : rigSeed().adminKey;

describe.skipIf(!RIG_SEED || !existsSync(ADMIN_KEY ?? ""))("vault identities on the rig (real SSH)", () => {
	let app: App | undefined;
	const dirs: string[] = [];
	let client: TestClient | undefined;
	afterAll(async () => {
		client?.close();
		await app?.close();
		for (const d of dirs) await removeDir(d);
	});

	it("reads as the observer, writes as the vault identity after approval", async () => {
		const dataDir = await tempDir("jeffi-vrig-");
		const hosts = rigHosts(dataDir, { vault: true });
		const prod = hosts.find((h) => h.name === "rig-prod")!;
		const appDir = await tempDir("jeffi-vrig-bw-");
		dirs.push(dataDir, appDir);
		const privateKey = readFileSync(ADMIN_KEY!, "utf8");
		const publicKey = readFileSync(`${ADMIN_KEY!}.pub`, "utf8").trim();
		writeFakeVault(appDir, seedState([{ id: "item-rig-admin", type: 5, name: "rig-admin", folderId: FOLDER_ID, sshKey: { privateKey, publicKey } }]));
		const marker = `/srv/admin/vault-${process.pid}-${Date.now()}`;
		const faux = fauxModels();
		faux.faux.setResponses([
			toolCall("bash", { host: prod.name, command: "whoami" }, "r1"),
			toolCall("bash", { host: prod.name, command: `whoami; touch ${marker}; ls -l ${marker}` }, "w1"),
			toolCall("bash", { host: prod.name, command: "whoami" }, "r2"),
			answer("done"),
		]);
		const config = testConfig(dataDir, hosts);
		const vault = vaultSeed(dataDir, appDir);
		app = await startApp({
			config,
			vault,
			guard: createGuard({ auditDir: join(dataDir, "audit"), dataDir, policy: policyWithDefaultLabels(undefined) }),

			port: 0,
			bind: "127.0.0.1",
			modelSetup: faux.setup,
			webDist: join(dataDir, "no-web"),
			onReport: () => undefined,
		});
		client = await TestClient.connect(app.url);
		const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
		const root = hello.rootConversationId;
		const scan = await client.request({ type: "host_trust", host: prod.name, action: "scan" });
		const fp = ((scan.ok ? scan.data : undefined) as unknown as HostTrustAckData).fingerprint;
		expect((await client.request({ type: "host_trust", host: prod.name, action: "accept", fingerprint: fp })).ok).toBe(true);
		await client.request({ type: "subscribe", conversationId: root });
		await client.request({ type: "submit", conversationId: root, text: "go", requestId: "a" });

		const results = () => {
			const byId = new Map<string, Item>();
			for (const f of client!.frames) if ((f.type === "snapshot" || f.type === "items") && f.conversationId === root) for (const i of f.items) byId.set(i.id, i);
			return [...byId.values()].filter((i): i is ToolResultItem => i.type === "tool_result");
		};
		const result = (id: string) => waitFor(() => results().find((r) => r.callId === id), 60_000, id);

		expect((await result("r1")).output.trim()).toBe("ops");
		const approvals = await client.next<Extract<ServerFrame, { type: "approvals" }>>((f) => f.type === "approvals" && f.approvals.some((a) => a.callId === "w1"), 30_000);
		const request = approvals.approvals.find((a) => a.callId === "w1")!;
		expect(request.vault).toMatchObject({ action: "privileged", user: "admin", items: ["rig-admin"] });
		await client.request({ type: "approve", approvalId: request.id, decision: "allow_once" });
		await client.next((f) => f.type === "vault" && f.vault.waiting.some((w) => w.callId === "w1"), 30_000);
		expect((await client.request({ type: "vault_unlock", password: MASTER })).ok).toBe(true);
		const write = await result("w1");
		expect(write.isError).toBe(false);
		expect(write.output).toMatch(/^admin\n/);
		expect(write.output).toMatch(/admin\s+admin/);
		// The next read goes back to the observer identity.
		expect((await result("r2")).output.trim()).toBe("ops");
		expect(execFileSync("docker", ["exec", "jeffi-rig-prod", "stat", "-c", "%U", marker]).toString().trim()).toBe("admin");
		execFileSync("docker", ["exec", "jeffi-rig-prod", "rm", "-f", marker]);
		// The private key never reached a frame or the server's files.
		const keyLine = privateKey.split("\n")[2]!;
		expect(client.frames.map((f) => JSON.stringify(f)).join("\n")).not.toContain(keyLine);
		expect(allFilesText(dataDir)).not.toContain(keyLine);
	}, 120_000);
});
