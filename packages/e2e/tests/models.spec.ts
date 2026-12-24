/**
 * Settings → Models end to end: a custom OpenAI-compatible endpoint (a local stub server, never a real provider) is
 * added in the UI, a wrong key shows the provider's own error, the right key connects and discovers models, Test
 * connection makes a real request, selecting a default model makes the next message go to the stub, a chat picks its
 * own from the status bar, and both survive a daemon restart. The key never reaches the page, the log or the audit trail.
 */
import { SettingsStore } from "../../server/src/store/settings.ts";
import { DEFAULT_STUB_MODELS, type Stub, startOpenAIStub } from "../../server/test/openai-stub.ts";
import { allFilesText } from "../lib/files.ts";
import { assistant, expect, send, test } from "../lib/fixtures.ts";
import { openSettings } from "../lib/settings.ts";

const KEY = "sk-e2e-stub-endpoint-key-9q7w";

// No host is used: leave the rig untrusted so this spec does not depend on it.
test.use({ daemonOptions: { trust: [] } });

let stub: Stub;
test.beforeEach(async () => {
	stub = await startOpenAIStub({ key: KEY, models: DEFAULT_STUB_MODELS });
});
test.afterEach(async () => {
	await stub.close();
});

test("add a custom endpoint, test it, select it, chat through it, and keep it across a restart", async ({ app, daemon }) => {
	// /model → Settings → Models.
	await expect(app.getByTestId("footer-model")).toContainText("scripted-1");
	await send(app, "/model");
	const screen = app.getByTestId("models-screen");
	await expect(screen).toBeVisible();
	await expect(screen.getByTestId("role-default-model")).toContainText("scripted-1");

	await screen.getByTestId("add-endpoint").click();
	const editor = screen.getByTestId("custom-endpoint-editor");
	await editor.getByTestId("custom-name-input").fill("Stub box");
	await editor.getByTestId("custom-baseurl-input").fill(stub.baseUrl);
	await editor.getByTestId("custom-key-input").fill("sk-e2e-wrong-key-0000");

	// Plain http needs the owner's confirmation first.
	await editor.getByTestId("custom-save").click();
	await expect(editor.getByTestId("custom-error")).toContainText("plain http");
	await editor.getByTestId("custom-allow-http").check();

	// A wrong key: the provider's own error text, and nothing saved.
	await editor.getByTestId("custom-save").click();
	await expect(editor.getByTestId("custom-error")).toContainText("Incorrect API key provided");
	await expect(screen.getByTestId("endpoint-stub-box")).toHaveCount(0);

	await editor.getByTestId("custom-key-input").fill(KEY);
	await editor.getByTestId("custom-save").click();
	const row = screen.getByTestId("endpoint-stub-box");
	await expect(row.getByTestId("custom-notice")).toContainText("2 models discovered");
	await expect(row.getByTestId("custom-endpoint-status")).toContainText(`${stub.baseUrl} · 2 models · API key`);
	await expect(row.getByTestId("custom-key-input")).toHaveValue("");

	// Test connection: a real request to the stub.
	await row.getByTestId("custom-test").click();
	await expect(row.getByTestId("test-ok")).toBeVisible();

	// Select a discovered model as the default, by keyboard.
	await screen.getByTestId("role-default-change").click();
	await app.keyboard.type("stub-large");
	await app.keyboard.press("Enter");
	await expect(screen.getByTestId("role-default-model")).toContainText("Stub box / stub-large");
	await app.keyboard.press("Escape");
	await expect(screen).toHaveCount(0);
	await expect(app.getByTestId("footer-model")).toContainText("stub-large");

	// The next message goes to the stub.
	await send(app, "hello stub");
	await expect(assistant(app, "stub stub-large says: hello stub")).toBeVisible({ timeout: 30_000 });
	const chat = stub.requests.filter((r) => r.path === "/v1/chat/completions");
	expect(chat.at(-1)?.auth).toBe(`Bearer ${KEY}`);

	// This chat picks its own model: saved at once, the card stays open, the next message uses it.
	await app.getByTestId("footer-model").click();
	const card = app.getByRole("dialog", { name: "Model for this chat" });
	await card.getByTestId("pick-stub-box-stub-small").click();
	await expect(app.getByTestId("footer-model")).toContainText("stub-small");
	await expect(card).toBeVisible();
	await app.keyboard.press("Escape");
	await expect(card).toHaveCount(0);
	await expect(app.getByTestId("footer-model")).toBeFocused();
	await send(app, "my own model");
	await expect(assistant(app, "stub stub-small says: my own model")).toBeVisible({ timeout: 30_000 });

	// Restart: still selected, still answered by the stub.
	await daemon.stop();
	await daemon.start();
	// start() returns once the log says "listening on", which the first run already wrote: wait for the new process.
	await expect.poll(async () => fetch(daemon.url).then((r) => r.ok, () => false), { timeout: 30_000 }).toBe(true);
	await app.reload();
	await expect(app.locator(".conn-banner")).toHaveCount(0, { timeout: 30_000 });
	await send(app, "/model");
	const again = app.getByTestId("models-screen");
	await expect(again.getByTestId("role-default-model")).toContainText("Stub box / stub-large");
	await expect(again.getByTestId("endpoint-stub-box")).toContainText("API key");
	await app.keyboard.press("Escape");
	await send(app, "after restart");
	await expect(assistant(app, "stub stub-small says: after restart")).toBeVisible({ timeout: 30_000 });

	// The key is a secret in the settings database (0600) only: never in a settings row or anywhere else.
	const settings = SettingsStore.open(daemon.dataDir);
	expect(settings.secrets.values("models/")).toContain(KEY);
	expect(JSON.stringify(settings.db.prepare("SELECT * FROM settings").all())).not.toContain(KEY);
	settings.close();
	expect(allFilesText(daemon.dataDir, [], (name) => name.startsWith("jeffi.sqlite"))).not.toContain(KEY);
	expect(daemon.auditText()).not.toContain(KEY);
	expect(daemon.log).not.toContain(KEY);
	expect(daemon.log).not.toContain("sk-e2e-wrong-key-0000");
	expect(await app.content()).not.toContain(KEY);
});
