/**
 * kill -9 with everything in flight at once: a sub-agent parked on an approval, an approved privileged call parked on
 * the locked vault. After a restart every piece is found again from the durable store, and
 * answering / unlocking completes both runs exactly once.
 */
import { execFileSync } from "node:child_process";
import type { ApprovalRequest, ServerFrame, VaultStatus } from "@jeffi/shared/protocol";
import { E2E_VAULT_PASSWORD, type WsClient } from "../lib/daemon.ts";
import { expect, test } from "../lib/fixtures.ts";
import { uniq } from "../lib/rig.ts";

test.use({ daemonOptions: { vault: true } });

const ownerOn = (container: string, path: string): string | null => {
	try {
		return execFileSync("docker", ["exec", container, "stat", "-c", "%U", path], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
	} catch {
		return null;
	}
};

const latest = <T extends ServerFrame["type"]>(ws: WsClient, type: T) => [...ws.frames].reverse().find((f) => f.type === type) as Extract<ServerFrame, { type: T }> | undefined;

async function until<T>(what: string, check: () => T | undefined, timeoutMs = 30_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = check();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 50));
	}
}

const approvals = (ws: WsClient): ApprovalRequest[] => latest(ws, "approvals")?.approvals ?? [];
const vault = (ws: WsClient): VaultStatus | undefined => latest(ws, "vault")?.vault;

test("kill -9 mid-everything: pending approval, running sub-agent, and parked vault call all recover", async ({ daemon }) => {
	const prodTag = uniq();
	const labTag = uniq();
	let ws = await daemon.ws();
	const hello = await ws.wait<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
	const root = hello.rootConversationId;

	// 1. An operator sub-agent on rig-prod, waiting for the owner's approval of a privileged write.
	expect((await ws.request({ type: "submit", conversationId: root, text: `operate rig-prod ${prodTag}`, requestId: `r-${prodTag}` })).ok).toBe(true);
	const operator = await until("operator approval", () => approvals(ws).find((a) => a.subagent?.role === "operator"));
	expect(operator).toMatchObject({ host: "rig-prod", identity: { kind: "privileged", user: "admin" } });

	// 2. In another conversation: a privileged write on rig-lab, approved, parked on the locked vault.
	const created = await ws.request({ type: "new_conversation", title: "lab work" });
	const other = (created as unknown as { data: { conversationId: string } }).data.conversationId;
	expect((await ws.request({ type: "submit", conversationId: other, text: `privileged rig-lab ${labTag}`, requestId: `r-${labTag}` })).ok).toBe(true);
	const lab = await until("lab approval", () => approvals(ws).find((a) => a.conversationId === other && a.host === "rig-lab"));
	expect((await ws.request({ type: "approve", approvalId: lab.id, decision: "allow_once" })).ok).toBe(true);
	const parked = await until("parked vault call", () => vault(ws)?.waiting.find((w) => w.conversationId === other));

	ws.close();
	await daemon.kill9();
	await daemon.start();
	ws = await daemon.ws();

	// Everything is found again from the store.
	const operatorAgain = await until("operator approval after restart", () => approvals(ws).find((a) => a.callId === operator.callId));
	expect(operatorAgain).toMatchObject({ subagent: { role: "operator" }, identity: { kind: "privileged" } });
	expect(vault(ws)?.state).toBe("locked"); // every restart locks the vault
	await until("parked call after restart", () => vault(ws)?.waiting.find((w) => w.callId === parked.callId));
	expect(ownerOn("jeffi-rig-prod", `/tmp/e2e-${prodTag}`)).toBeNull();
	expect(ownerOn("jeffi-rig-lab", `/srv/admin/e2e-${labTag}`)).toBeNull();

	// Approve the sub-agent's call: it now parks on the vault too. One unlock releases both.
	expect((await ws.request({ type: "approve", approvalId: operatorAgain.id, decision: "allow_once" })).ok).toBe(true);
	await until("two parked calls", () => ((vault(ws)?.waiting.length ?? 0) >= 2 ? true : undefined));
	expect((await ws.request({ type: "vault_unlock", password: E2E_VAULT_PASSWORD })).ok).toBe(true);
	await until("both writes", () => (ownerOn("jeffi-rig-prod", `/tmp/e2e-${prodTag}`) === "admin" && ownerOn("jeffi-rig-lab", `/srv/admin/e2e-${labTag}`) === "admin" ? true : undefined));
	await until("no parked calls", () => (vault(ws)?.waiting.length === 0 ? true : undefined));
	await until("no approvals", () => (approvals(ws).length === 0 ? true : undefined));
	execFileSync("docker", ["exec", "jeffi-rig-prod", "rm", "-f", `/tmp/e2e-${prodTag}`]);
	execFileSync("docker", ["exec", "jeffi-rig-lab", "rm", "-f", `/srv/admin/e2e-${labTag}`]);

	expect(daemon.log).not.toMatch(/unhandled rejection|UnhandledPromiseRejection/i);
	ws.close();
});
