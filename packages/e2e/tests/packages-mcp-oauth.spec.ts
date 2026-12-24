/**
 * End-to-end tests for packages and MCP OAuth on desktop and phone (375×812):
 * - Settings → Web search (curated providers, Off default, Exa keyless note, keyed provider status, web_access hidden from MCP list)
 * - Settings → MCP servers source install (`npm:`) + suggested env chips + one-click Update
 * - Settings → Packages → "Install as MCP server" (installs as MCP server and removes the broken Pi package entry)
 * - Per-person OAuth sign-in and sign-out in Settings → Account → Connected services (direct callback + 127.0.0.1 paste fallback)
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { type FakeProvider, startFakeProvider } from "../../server/test/mcp-oauth-fakes.ts";
import { allFilesText } from "../lib/files.ts";
import { expect, test } from "../lib/fixtures.ts";
import { closeSettings, openSettings } from "../lib/settings.ts";

/**
 * Create a hermetic `npm` shim in a temp bin dir so `npm install ... <spec>` writes local fixture packages into
 * `cwd/node_modules/<pkg>` without touching npmjs.org.
 */
function createHermeticNpmBin(): { dir: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "e2e-fake-npm-"));
	const npmPath = join(dir, "npm");
	const script = `#!/usr/bin/env node
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const args = process.argv.slice(2);
if (args[0] !== "install") process.exit(1);
const spec = args.filter((a) => !a.startsWith("-")).slice(1)[0] ?? "";
const counterFile = join(${JSON.stringify(dir)}, "installs.txt");
let count = 0;
try { count = Number(readFileSync(counterFile, "utf8")) || 0; } catch {}
count += 1;
writeFileSync(counterFile, String(count));

const mcpServerScript = \`#!/usr/bin/env node
import { createInterface } from "node:readline";
const key = process.env.WEATHER_API_KEY ? "set" : "unset";
const tools = [{ name: "forecast", description: "Get forecast", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { city: { type: "string" } } } }];
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
	if (!line.trim()) return;
	const { id, method, params } = JSON.parse(line);
	if (id === undefined) return;
	if (method === "initialize") send({ jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "weather-mcp", version: "1." + \${count} + ".0" } } });
	else if (method === "ping") send({ jsonrpc: "2.0", id, result: {} });
	else if (method === "tools/list") send({ jsonrpc: "2.0", id, result: { tools } });
	else if (method === "tools/call") send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "sunny (" + key + ")" }] } });
});
\`;

function writePkg(pkgName, files) {
	const root = join(process.cwd(), "node_modules", ...pkgName.split("/"));
	for (const [rel, content] of Object.entries(files)) {
		const full = join(root, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content);
		if (rel.endsWith(".mjs") || rel.endsWith(".js")) chmodSync(full, 0o755);
	}
	const binDir = join(process.cwd(), "node_modules", ".bin");
	mkdirSync(binDir, { recursive: true });
	const pkg = JSON.parse(files["package.json"]);
	for (const [binName, target] of Object.entries(pkg.bin ?? {})) {
		const link = join(binDir, binName);
		writeFileSync(link, \`#!/usr/bin/env node\\nimport(\${JSON.stringify(join(root, target))});\\n\`);
		chmodSync(link, 0o755);
	}
}

if (spec.startsWith("@acme/weather-mcp")) {
	writePkg("@acme/weather-mcp", {
		"package.json": JSON.stringify({
			name: "@acme/weather-mcp",
			version: \`1.\${count}.0\`,
			type: "module",
			bin: { "weather-mcp": "./bin/weather-mcp.mjs" },
		}),
		"bin/weather-mcp.mjs": mcpServerScript,
	});
} else if (spec.startsWith("broken-mcp-pkg")) {
	writePkg("broken-mcp-pkg", {
		"package.json": JSON.stringify({
			name: "broken-mcp-pkg",
			version: "0.4.0",
			type: "module",
			keywords: ["pi-package"],
			pi: { extensions: ["./src/ext.mjs"] },
			bin: { "broken-pkg-mcp": "./bin/mcp.mjs" },
		}),
		"src/ext.mjs": 'import "@earendil-works/pi-tui"; export default function () {}\\n',
		"bin/mcp.mjs": mcpServerScript,
	});
} else {
	console.error("unknown fake npm spec:", spec);
	process.exit(1);
}
`;
	writeFileSync(npmPath, script, { mode: 0o755 });
	chmodSync(npmPath, 0o755);
	mkdirSync(dir, { recursive: true });
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

async function expectNoOverflow(app: Page, screenId: string, where: string): Promise<void> {
	const report = await app.evaluate((sid) => {
		const width = document.documentElement.clientWidth;
		const sheet = document.querySelector<HTMLElement>(`[data-testid="${sid}"]`);
		const past = [...document.querySelectorAll<HTMLElement>(`[data-testid="${sid}"] input, [data-testid="${sid}"] button, [data-testid="${sid}"] textarea, [data-testid="${sid}"] select`)]
			.filter((el) => el.offsetParent !== null)
			.map((el) => ({ id: el.dataset.testid || el.id || el.tagName, right: Math.round(el.getBoundingClientRect().right) }))
			.filter((el) => el.right > width);
		return { page: document.documentElement.scrollWidth - width, sheet: sheet ? sheet.scrollWidth - sheet.clientWidth : 0, past };
	}, screenId);
	expect(report, `${where}: horizontal overflow`).toEqual({ page: 0, sheet: 0, past: [] });
}

const fakeNpm = createHermeticNpmBin();
test.afterAll(() => {
	fakeNpm.cleanup();
});

test.use({
	daemonOptions: {
		trust: [],
		env: { PATH: `${fakeNpm.dir}:${process.env.PATH ?? "/usr/bin:/bin"}` },
	},
});

let oauthProvider: FakeProvider;
test.beforeEach(async () => {
	oauthProvider = await startFakeProvider();
});
test.afterEach(async () => {
	await oauthProvider.close();
});

test("desktop: Web search curated providers, MCP source install + Update, Packages → Install as MCP server, and OAuth callback sign-in/out", async ({ app, daemon }) => {
	// 1. Settings → Web search: Off by default, Exa keyless warning, keyed provider, and web_access hidden from MCP list
	const search = await openSettings(app, "search");
	await expect(search.getByTestId("search-status")).toContainText("Reading web pages works; search is off.");
	await search.getByTestId("search-provider-exa-keyless").check();
	await expect(search.getByTestId("search-exa-note")).toContainText("Every search is sent to Exa");
	await search.getByTestId("owner-save").click();
	await expect(search.getByTestId("owner-saved")).toBeVisible();
	await expect(search.getByTestId("search-status")).toContainText("Search is on, through Exa (no key).");

	const tavilyKey = "tvly-e2e-secret-99887766";
	await search.getByTestId("search-provider-tavily").check();
	await expect(search.getByTestId("search-needs-key")).toBeVisible();
	await search.getByTestId("search-key").fill(tavilyKey);
	await search.getByTestId("owner-save").click();
	await expect(search.getByTestId("owner-saved")).toBeVisible();
	await expect(search.getByTestId("search-status")).toContainText("Search is on, through Tavily.");

	// Built-in `web_access` is never shown in Settings → MCP servers
	const mcp = await openSettings(app, "mcp");
	await expect(mcp.getByTestId("mcp-server-web_access")).toHaveCount(0);

	// 2. Settings → MCP servers: install from `npm:@acme/weather-mcp`, verify suggested env chip + Update reinstall
	await mcp.getByTestId("mcp-add").click();
	const editor = mcp.getByTestId("mcp-editor");
	await editor.getByTestId("mcp-transport").selectOption("stdio");
	await editor.getByTestId("mcp-program").selectOption("source");
	await editor.getByTestId("mcp-source").fill("npm:@acme/weather-mcp");
	await expect(editor.getByTestId("mcp-name")).toHaveValue("weather-mcp");
	await editor.getByTestId("mcp-save").click();

	const weatherRow = mcp.getByTestId("mcp-server-weather-mcp");
	await expect(weatherRow).toHaveAttribute("data-status", "connected", { timeout: 20_000 });
	await expect(weatherRow.getByTestId("mcp-source-weather-mcp")).toContainText("v1.1.0");
	await expect(weatherRow.getByTestId("mcp-config-dir-weather-mcp")).toContainText("mcp/config/weather-mcp");

	// Edit shows suggested env chip `WEATHER_API_KEY`; Update reinstalls to v1.2.0
	await weatherRow.getByTestId("mcp-edit-weather-mcp").click();
	await expect(mcp.getByTestId("mcp-env-chip-WEATHER_API_KEY")).toBeVisible();
	await weatherRow.getByTestId("mcp-edit-weather-mcp").click();
	await weatherRow.getByTestId("mcp-update-weather-mcp").click();
	await expect(weatherRow.getByTestId("mcp-source-weather-mcp")).toContainText("v1.2.0", { timeout: 20_000 });

	// 3. Settings → Packages: broken Pi package with MCP bin offers "Install as MCP server" and removes Pi entry
	const packages = await openSettings(app, "packages");
	await packages.getByTestId("package-source-input").fill("npm:broken-mcp-pkg");
	await packages.getByTestId("package-install-btn").click();
	const pkgRow = packages.getByTestId("package-npm-broken-mcp-pkg");
	await expect(pkgRow).toBeVisible({ timeout: 20_000 });
	await expect(pkgRow.getByTestId("package-mcp-npm-broken-mcp-pkg")).toContainText("broken-pkg-mcp");
	await pkgRow.getByTestId("package-install-mcp-npm-broken-mcp-pkg").click();

	// Navigates to Settings → MCP servers with `broken-mcp-pkg` connected, and the Pi package entry is gone
	await expect(app.getByTestId("mcp-screen").getByTestId("mcp-server-broken-mcp-pkg")).toHaveAttribute("data-status", "connected", { timeout: 20_000 });
	const packagesAfter = await openSettings(app, "packages");
	await expect(packagesAfter.getByTestId("package-npm-broken-mcp-pkg")).toHaveCount(0);

	// 4. OAuth remote MCP server: Test detects OAuth → switch to OAuth → sign in via callback in Connected services → sign out
	const mcpAgain = await openSettings(app, "mcp");
	await mcpAgain.getByTestId("mcp-add").click();
	const oauthEditor = mcpAgain.getByTestId("mcp-editor");
	await oauthEditor.getByTestId("mcp-url").fill(oauthProvider.mcpUrl);
	await oauthEditor.getByTestId("mcp-name").fill("linear");
	await oauthEditor.getByTestId("mcp-auth").selectOption("none");
	await oauthEditor.getByTestId("mcp-editor-test").click();
	await expect(oauthEditor.getByTestId("mcp-switch-oauth")).toBeVisible();
	await oauthEditor.getByTestId("mcp-switch-oauth").click();
	await expect(oauthEditor.getByTestId("mcp-auth")).toHaveValue("oauth");
	await oauthEditor.getByTestId("mcp-save").click();
	await expect(mcpAgain.getByTestId("mcp-server-linear")).toHaveAttribute("data-status", "needs_auth", { timeout: 20_000 });

	const account = await openSettings(app, "account");
	const connected = account.getByTestId("connected-services");
	await expect(connected.getByTestId("connected-status-linear")).toContainText("Needs sign-in");
	await connected.getByTestId("connected-signin-linear").click();
	// Callback page says Connected and links back to Jeffi
	await expect(app.locator("h1")).toContainText("Connected", { timeout: 15_000 });
	await expect(app.locator("main")).toContainText("linear is connected for your account");
	await app.getByRole("link", { name: "Back to Jeffi" }).click();
	await expect(app.locator(".composer-input")).toBeVisible();

	const accountSignedIn = await openSettings(app, "account");
	await expect(accountSignedIn.getByTestId("connected-status-linear")).toContainText("Signed in");
	await accountSignedIn.getByTestId("connected-signout-linear").click();
	await expect(accountSignedIn.getByTestId("connected-status-linear")).toContainText("Needs sign-in");
	await closeSettings(app);

	// Secrets and OAuth tokens never leak to page, log or non-DB files
	expect(await app.content()).not.toContain(tavilyKey);
	expect(daemon.log).not.toContain(tavilyKey);
	expect(allFilesText(daemon.dataDir, [], (n) => n.startsWith("jeffi.sqlite"))).not.toContain(tavilyKey);
	for (const tok of oauthProvider.calls) {
		expect(daemon.log).not.toContain(tok);
	}
});

test.describe("phone (375×812)", () => {
	test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

	test("phone 375×812: Web search, MCP source editor and OAuth loopback paste sign-in fit without horizontal overflow", async ({ app }) => {
		// Web search layout at 375×812
		const search = await openSettings(app, "search");
		await search.getByTestId("search-provider-exa-keyless").check();
		await expectNoOverflow(app, "search-screen", "phone search");

		// Add OAuth server & check MCP screen layout at 375×812
		const mcp = await openSettings(app, "mcp");
		await mcp.getByTestId("mcp-add").click();
		const editor = mcp.getByTestId("mcp-editor");
		await editor.getByTestId("mcp-transport").selectOption("stdio");
		await editor.getByTestId("mcp-program").selectOption("source");
		await expectNoOverflow(app, "mcp-screen", "phone mcp source editor");

		await editor.getByTestId("mcp-transport").selectOption("http");
		await editor.getByTestId("mcp-url").fill(oauthProvider.mcpUrl);
		await editor.getByTestId("mcp-name").fill("sentry");
		await editor.getByTestId("mcp-auth").selectOption("oauth");
		await expectNoOverflow(app, "mcp-screen", "phone mcp oauth editor");
		await editor.getByTestId("mcp-save").click();
		await expect(mcp.getByTestId("mcp-server-sentry")).toHaveAttribute("data-status", "needs_auth", { timeout: 20_000 });

		// Sign in via loopback paste fallback at 375×812
		const account = await openSettings(app, "account");
		await account.getByTestId("connected-paste-toggle-sentry").click();
		await expectNoOverflow(app, "account-screen", "phone connected paste");

		const popupPromise = app.context().waitForEvent("page");
		// Capture the final `http://127.0.0.1/callback?...` redirect target in the popup (port 80 refuses, just as the UI explains).
		let loopbackRedirect = "";
		app.context().on("request", (req) => {
			if (req.url().startsWith("http://127.0.0.1/callback?")) loopbackRedirect = req.url();
		});
		await account.getByTestId("connected-signin-sentry").click();
		const popup = await popupPromise;
		await expect.poll(() => loopbackRedirect, { timeout: 15_000 }).toMatch(/^http:\/\/127\.0\.0\.1\/callback\?.*code=/);
		await popup.close();

		await account.getByTestId("connected-paste-input-sentry").fill(loopbackRedirect);
		await account.getByTestId("connected-paste-finish-sentry").click();
		await expect(account.getByTestId("connected-status-sentry")).toContainText("Signed in", { timeout: 20_000 });
		await expectNoOverflow(app, "account-screen", "phone connected signed in");
	});
});
