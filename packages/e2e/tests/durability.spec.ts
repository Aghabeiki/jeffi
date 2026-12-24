import type { ServerFrame } from "@jeffi/shared/protocol";
import { assistant, expect, send, test } from "../lib/fixtures.ts";
import { onRig, uniq } from "../lib/rig.ts";

test("kill -9 while an approval is pending: the UI reconnects, the approval survives, approving completes the run", async ({ app, daemon }) => {
	const tag = uniq();
	await send(app, `touch rig-prod ${tag}`);
	await expect(app.locator(".approval-active")).toBeVisible({ timeout: 30_000 });
	await daemon.kill9();
	await expect(app.locator(".conn-banner")).toContainText("reconnecting");
	await daemon.start();
	await expect(app.locator(".conn-banner")).toHaveCount(0, { timeout: 30_000 });
	const prompt = app.locator(".approval-active");
	await expect(prompt).toBeVisible();
	await expect(prompt.locator(".approval-cmd")).toHaveText(`touch /tmp/e2e-${tag}`);
	await prompt.getByRole("option", { name: /^❯?\s*1\. Yes$/ }).click();
	await expect(assistant(app, "touch on rig-prod finished: ok")).toBeVisible({ timeout: 30_000 });
	expect(onRig("rig-prod", `test -f /tmp/e2e-${tag} && echo yes`)).toBe("yes\n");
});

test("a message sent while the daemon is down is delivered exactly once after reconnect", async ({ app, daemon }) => {
	await daemon.kill9();
	await expect(app.locator(".conn-banner")).toBeVisible();
	const text = `hello while down ${uniq()}`;
	await send(app, text);
	await expect(app.locator(".row-user.outgoing")).toContainText(text);
	await daemon.start();
	await expect(assistant(app, text)).toBeVisible({ timeout: 30_000 });
	await expect(app.locator(".row-user.outgoing")).toHaveCount(0);
	await expect(app.locator(".row-user", { hasText: text })).toHaveCount(1);
	// The server agrees: one user item, one answer.
	const ws = await daemon.ws();
	const hello = await ws.wait<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
	await ws.request({ type: "subscribe", conversationId: hello.rootConversationId });
	const snap = await ws.wait<Extract<ServerFrame, { type: "snapshot" }>>((f) => f.type === "snapshot");
	expect(snap.items.filter((i) => i.type === "user" && i.text === text)).toHaveLength(1);
	expect(snap.items.filter((i) => i.type === "assistant" && i.text.includes(text))).toHaveLength(1);
	ws.close();
	// A reload does not resend it either.
	await app.reload();
	await expect(app.locator(".row-user", { hasText: text })).toHaveCount(1);
});

test("a frozen daemon (no close, no frames) is detected by the heartbeat watchdog, and the UI recovers", async ({ app, daemon }) => {
	test.slow();
	daemon.signal("SIGSTOP");
	try {
		// Nothing closes the socket: only the missing heartbeats can tell (HEARTBEAT_TIMEOUT_MS = 40 s).
		await expect(app.locator(".conn-banner")).toContainText("reconnecting", { timeout: 60_000 });
	} finally {
		daemon.signal("SIGCONT");
	}
	await expect(app.locator(".conn-banner")).toHaveCount(0, { timeout: 30_000 });
	await send(app, "still there?");
	await expect(assistant(app, "You said: “still there?”")).toBeVisible({ timeout: 30_000 });
});
