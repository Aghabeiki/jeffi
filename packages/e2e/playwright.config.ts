import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end tests against the real stack: the server (scripted faux model, real guard) serving the built web UI, and the
 * Docker sshd rig. One worker: tests share the rig containers. Run from the repo root with `npm run e2e`.
 *
 * Each run writes to its own directories (test-results/<run>/, playwright-report/<run>/), so traces and reports of one
 * run are never deleted by another. The rig itself cannot be shared: global-setup takes a lock (rig/.state/e2e.lock)
 * and a second concurrent run stops at once with a clear message.
 */
// Set once in the main process; worker processes re-load this file and inherit the variable.
process.env.E2E_RUN_ID ??= `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`;
const run = process.env.E2E_RUN_ID;

export default defineConfig({
	testDir: "./tests",
	globalSetup: "./global-setup.ts",
	globalTeardown: "./global-teardown.ts",
	outputDir: `./test-results/${run}`,
	workers: 1,
	fullyParallel: false,
	timeout: 90_000,
	expect: { timeout: 15_000 },
	retries: 0,
	reporter: [["list"], ["html", { open: "never", outputFolder: `./playwright-report/${run}` }]],
	use: {
		...devices["Desktop Chrome"],
		viewport: { width: 1440, height: 900 },
		trace: "retain-on-failure",
		screenshot: "only-on-failure",
	},
});
