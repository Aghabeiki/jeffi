/**
 * Settings → MCP servers end to end, with an in-process fake MCP server ("cmdb", never a real one): add it with a
 * secret header, Test shows its instructions and tools, set a tool's class, disable/enable, and remove. The header
 * value never reaches the page, the log or the audit trail.
 */
import { CMDB_INSTRUCTIONS, cmdbTools, type FakeMcpHttp, startFakeMcpHttp } from "../../server/test/fixtures/fake-mcp-http.ts";
import { join } from "node:path";
import { McpUiStore } from "../../server/src/mcp/ui-store.ts";
import type { Page } from "@playwright/test";
import { REPO } from "../lib/daemon.ts";
import { allFilesText } from "../lib/files.ts";
import { assistant, expect, send, test, tool } from "../lib/fixtures.ts";
import { openSettings } from "../lib/settings.ts";

const TOKEN = "cmdb-e2e-secret-token-7f3k9q2w";

test.use({ daemonOptions: { trust: [] } });

let mcp: FakeMcpHttp;
test.beforeEach(async () => {
	mcp = await startFakeMcpHttp({ name: "cmdb", token: TOKEN, instructions: CMDB_INSTRUCTIONS, tools: cmdbTools({ web: { id: "dev-1", name: "web-1", address: "10.0.0.1", user: "ubuntu", vault_item: "ssh" } }) });
});
test.afterEach(async () => {
	await mcp.close();
});

test("add, test, label, disable and remove an MCP server", async ({ app, daemon }) => {
	const screen = await openSettings(app, "mcp");
	await expect(screen).toContainText("No MCP servers yet.");

	await screen.getByTestId("mcp-add").click();
	const editor = screen.getByTestId("mcp-editor");
	await editor.getByTestId("mcp-url").fill(mcp.url);
	await expect(editor.getByTestId("mcp-name")).toHaveValue("127-0-0-1"); // filled from the URL host, editable
	await editor.getByTestId("mcp-name").fill("cmdb");
	// Custom headers (advanced): a value with no header name is refused, not dropped.
	await editor.getByTestId("mcp-auth").selectOption("custom");
	await editor.getByTestId("mcp-pair-add").click();
	await editor.getByTestId("mcp-pair-value-0").fill(`Bearer ${TOKEN}`);
	await editor.getByTestId("mcp-editor-test").click();
	await expect(editor.getByTestId("mcp-editor-error")).toHaveText("Header 1 has a value but no name (e.g. Authorization)");
	await expect(editor.getByTestId("mcp-pair-name-0")).toBeFocused();
	await editor.getByTestId("mcp-pair-name-0").fill("Authorization");
	await editor.getByTestId("mcp-pair-value-0").fill(`Bearer ${TOKEN}`);
	await editor.getByTestId("mcp-editor-test").click();
	await expect(editor.getByTestId("mcp-test-ok")).toContainText("4 tools");
	await expect(editor.getByTestId("mcp-test-instructions")).toContainText("CMDB rules");
	await editor.getByTestId("mcp-save").click();

	const row = screen.getByTestId("mcp-server-cmdb");
	await expect(row).toHaveAttribute("data-status", "connected", { timeout: 20_000 });
	await expect(row).toContainText("4 tools");
	await expect(row).toContainText("header Authorization: set ••••");

	await row.getByTestId("mcp-tools-cmdb").click();
	// Default server trust ("readonly-hints") auto-labels readOnlyHint tools; switching trust to "ask" leaves classes unset until Settings → Policy → Tools sets them.
	await expect(row.getByTestId("mcp-class-search")).toContainText("read (server trust)");
	await expect(row.getByTestId("mcp-class-update_record")).toContainText("not set");
	await row.getByTestId("mcp-trust-cmdb").selectOption("ask");
	await expect(row.getByTestId("mcp-class-search")).toContainText("not set");
	await row.getByTestId("mcp-set-classes-cmdb").click();
	await expect(screen).toHaveCount(0);
	const policy = app.getByTestId("policy-screen");
	await expect(policy).toBeVisible();
	await policy.getByTestId("policy-advanced").locator("summary").first().click();
	await policy.getByTestId("policy-tool-class-mcp__cmdb__search").selectOption("read");
	await expect(policy.getByTestId("policy-tool-class-mcp__cmdb__search")).toHaveValue("read");
	await policy.getByTestId("owner-save").click();
	await expect(policy.getByTestId("owner-saved")).toBeVisible();

	// The owner's class reaches the real daemon's guard: the read tool runs with no approval card.
	await app.keyboard.press("Escape");
	await expect(policy).toHaveCount(0);
	await send(app, "mcp search cmdb web-1");
	await expect(assistant(app, /The MCP tool search answered: .*10\.0\.0\.1/)).toBeVisible({ timeout: 30_000 });
	await expect(tool(app, /web-1/).locator(".tool-approval")).toHaveCount(0);
	expect(mcp.calls.map((c) => c.tool)).toEqual(["search"]);
	await openSettings(app, "mcp");
	await expect(screen).toBeVisible();
	await row.getByTestId("mcp-tools-cmdb").click();
	await expect(row.getByTestId("mcp-class-search")).toHaveText("read");

	await row.getByTestId("mcp-test-cmdb").click();
	await expect(row.getByTestId("mcp-test-ok")).toBeVisible();

	await row.getByTestId("mcp-enable-cmdb").click();
	await expect(row).toHaveAttribute("data-status", "disabled");
	await row.getByTestId("mcp-enable-cmdb").click();
	await expect(row).toHaveAttribute("data-status", "connected", { timeout: 20_000 });

	await row.getByTestId("mcp-remove-cmdb").click();
	await row.getByTestId("mcp-remove-cmdb-confirm").click();
	await expect(screen.getByTestId("mcp-server-cmdb")).toHaveCount(0);

	expect(await app.content()).not.toContain(TOKEN);
	expect(daemon.log).not.toContain(TOKEN);
	expect(daemon.auditText()).not.toContain(TOKEN);
	expect(allFilesText(daemon.dataDir)).not.toContain(TOKEN);
});

test("a hidden value in the address survives a trust change and an edit", async ({ app, daemon }) => {
	const url = `${mcp.url}?api_key=abc123`;
	const stored = () => {
		const store = new McpUiStore(daemon.dataDir);
		try {
			return store.get("cmdb")?.url;
		} finally {
			store.close();
		}
	};
	const screen = await openSettings(app, "mcp");
	await screen.getByTestId("mcp-add").click();
	const editor = screen.getByTestId("mcp-editor");
	await editor.getByTestId("mcp-url").fill(url);
	await editor.getByTestId("mcp-name").fill("cmdb");
	await editor.getByTestId("mcp-token").fill(TOKEN);
	await editor.getByTestId("mcp-save").click();
	const row = screen.getByTestId("mcp-server-cmdb");
	await expect(row).toContainText("api_key=[REDACTED]", { timeout: 20_000 });

	await row.getByTestId("mcp-trust-cmdb").selectOption("ask");
	await expect(row.getByTestId("mcp-trust-cmdb")).toHaveValue("ask");
	expect(stored()).toBe(url);

	await row.getByTestId("mcp-edit-cmdb").click();
	await editor.getByTestId("mcp-url").fill(`${mcp.url}?api_key=[REDACTED]&v=2`);
	await editor.getByTestId("mcp-save").click();
	await expect(editor.getByTestId("mcp-editor-error")).toHaveText("cmdb: replace [REDACTED] with the real value, or leave the field as it was");
	expect(stored()).toBe(url);
	await editor.getByTestId("mcp-url").fill(`${mcp.url}?api_key=[REDACTED]`); // as shown: untouched
	await editor.getByTestId("mcp-save").click();
	await expect(editor).toHaveCount(0);
	expect(stored()).toBe(url);
});

/** No horizontal overflow: neither the page, nor the settings sheet, nor any field past the viewport's right edge. */
async function expectNoOverflow(app: Page, where: string): Promise<void> {
	const report = await app.evaluate(() => {
		const width = document.documentElement.clientWidth;
		const sheet = document.querySelector<HTMLElement>('[data-testid="mcp-screen"]');
		const past = [...document.querySelectorAll<HTMLElement>('[data-testid="mcp-screen"] input, [data-testid="mcp-screen"] select, [data-testid="mcp-screen"] textarea, [data-testid="mcp-screen"] button')]
			.filter((el) => el.offsetParent !== null)
			.map((el) => ({ id: el.dataset.testid ?? el.getAttribute("aria-label") ?? el.tagName, right: Math.round(el.getBoundingClientRect().right) }))
			.filter((el) => el.right > width);
		return { page: document.documentElement.scrollWidth - width, sheet: sheet ? sheet.scrollWidth - sheet.clientWidth : 0, past };
	});
	expect(report, `${where}: horizontal overflow`).toEqual({ page: 0, sheet: 0, past: [] });
}

test.describe("phone (390×844)", () => {
	test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

	async function openAdd(app: Page) {
		const screen = await openSettings(app, "mcp");
		await screen.getByTestId("mcp-add").click();
		return { screen, editor: screen.getByTestId("mcp-editor") };
	}

	test("paste a Claude Desktop config with a bearer header: tested, added, connected; no horizontal overflow", async ({ app, daemon }) => {
		const { screen, editor } = await openAdd(app);
		await expectNoOverflow(app, "empty editor");
		await editor.getByTestId("mcp-paste-toggle").click();
		const config = { mcpServers: { cmdb: { url: mcp.url, headers: { Authorization: `Bearer ${TOKEN}` } }, other: { command: "npx", args: ["-y", "some-mcp-server"] } } };
		await editor.getByTestId("mcp-paste-text").fill(JSON.stringify(config, null, 2));
		await editor.getByTestId("mcp-paste-apply").click();
		// Two servers: pick one. The picker shows names and where they point, never values.
		await expect(editor.getByTestId("mcp-paste-picks")).toContainText("cmdb");
		await expect(editor.getByTestId("mcp-paste-text")).toHaveValue("");
		await editor.getByTestId("mcp-paste-pick-0").click();
		await expect(editor.getByTestId("mcp-name")).toHaveValue("cmdb");
		await expect(editor.getByTestId("mcp-url")).toHaveValue(mcp.url);
		await expect(editor.getByTestId("mcp-auth")).toHaveValue("bearer");
		await expect(editor.getByTestId("mcp-token")).toHaveAttribute("type", "password");
		await expect(editor.getByTestId("mcp-token")).toHaveValue(TOKEN);
		await expectNoOverflow(app, "filled editor");
		await app.screenshot({ path: join(REPO, "packages", "e2e", "screens", "mcp-add-phone.png") });

		await editor.getByTestId("mcp-save").click(); // tests first, then adds
		const row = screen.getByTestId("mcp-server-cmdb");
		await expect(row).toHaveAttribute("data-status", "connected", { timeout: 20_000 });
		await expect(row).toContainText("4 tools");
		await expect(screen.getByTestId("mcp-editor")).toHaveCount(0);
		await expectNoOverflow(app, "server list");
		await app.screenshot({ path: join(REPO, "packages", "e2e", "screens", "mcp-connected-phone.png") });

		expect(new Set(mcp.auth)).toEqual(new Set([`Bearer ${TOKEN}`]));
		expect(await app.content()).not.toContain(TOKEN);
		expect(daemon.log).not.toContain(TOKEN);
		expect(daemon.auditText()).not.toContain(TOKEN);
	});

	test("a wrong token is explained, focuses the token field, and nothing is added", async ({ app, daemon }) => {
		const { screen, editor } = await openAdd(app);
		await editor.getByTestId("mcp-url").fill(mcp.url);
		await editor.getByTestId("mcp-name").fill("cmdb");
		await editor.getByTestId("mcp-token").fill("Bearer not-the-right-token-123456");
		await editor.getByTestId("mcp-save").click();
		await expect(editor.getByTestId("mcp-test-error")).toHaveText("✗ The server rejected the credentials — check the token");
		await expect(editor.getByTestId("mcp-token")).toBeFocused();
		await expect(screen.getByTestId("mcp-server-cmdb")).toHaveCount(0);
		await expect(editor.getByTestId("mcp-save")).toHaveText("Add anyway");
		await expectNoOverflow(app, "credentials error");
		await app.screenshot({ path: join(REPO, "packages", "e2e", "screens", "mcp-wrong-token-phone.png") });

		// The right token (pasted with its "Bearer " prefix) works without doubling it.
		await editor.getByTestId("mcp-token").fill(`Bearer ${TOKEN}`);
		await expect(editor.getByTestId("mcp-save")).toHaveText("Add");
		await editor.getByTestId("mcp-save").click();
		await expect(screen.getByTestId("mcp-server-cmdb")).toHaveAttribute("data-status", "connected", { timeout: 20_000 });
		expect(new Set(mcp.auth)).toEqual(new Set([`Bearer ${TOKEN}`]));
		expect(daemon.log).not.toContain("not-the-right-token-123456");
	});
});
