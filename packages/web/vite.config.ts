import { readFileSync } from "node:fs";
import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

// Slow MockServer simulations; `unit` is the exact complement so no test file is orphaned.
const INTEGRATION_TESTS = [
	"src/state/browser-mock.test.ts",
	"src/state/brain-mock.test.ts",
	"src/state/vault.test.ts",
	"src/components/settings/vault.test.ts",
	"src/components/settings/hosts.test.ts",
	"src/components/settings/prompt.test.ts",
];

/** The web app's files are served to browsers, so the licenses of what is in them are too (Settings links to it). */
const notices = (): Plugin => ({
	name: "jeffi-third-party-notices",
	apply: "build",
	generateBundle() {
		this.emitFile({ type: "asset", fileName: "third-party-notices.txt", source: readFileSync(new URL("../../THIRD_PARTY_NOTICES.md", import.meta.url), "utf8") });
	},
});

const agent = process.env.AGENT_URL ?? "http://127.0.0.1:7420"; // the server's default port

export default defineConfig({
	base: "./",
	plugins: [react(), notices()],
	server: {
		host: true,
		proxy: {
			"/ws": { target: agent.replace(/^http/, "ws"), ws: true },
			"/api": { target: agent },
		},
	},
	build: {
		outDir: "dist",
		sourcemap: true,
		target: "es2022",
		rollupOptions: {
			output: {
				manualChunks(id) {
					if (/node_modules\/(react|react-dom|scheduler)\//.test(id)) return "react";
					if (/node_modules\/react-virtuoso\//.test(id)) return "virtuoso";
					if (/node_modules\/@novnc\/novnc\//.test(id)) return undefined;
					// xterm only downloads when Settings → Terminal is opened (TerminalScreen loads it lazily).
					if (/node_modules\/@xterm\//.test(id)) return undefined;
					if (id.includes("node_modules/")) return "vendor";
				},
			},
		},
	},
	test: {
		slowTestThreshold: 100, // root-only option
		projects: [
			{
				extends: true,
				test: {
					name: "unit",
					environment: "node",
					include: ["src/**/*.test.ts"],
					exclude: INTEGRATION_TESTS,
					testTimeout: 1000,
				},
			},
			{
				extends: true,
				test: {
					name: "integration",
					environment: "node",
					include: INTEGRATION_TESTS,
				},
			},
		],
	},
});
