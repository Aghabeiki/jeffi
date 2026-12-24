import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PackageManager } from "../../src/packages/manager.ts";
import { PACKAGES_SECTION, parsePackageSource } from "../../src/packages/store.ts";
import type { SettingsStore } from "../../src/store/settings.ts";

/** Write `files` (relative path to text) under `root`. */
export function writeTree(root: string, files: Record<string, string>): void {
	for (const [name, text] of Object.entries(files)) {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		writeFileSync(join(root, name), text);
	}
}

/** Put a git-kind package on disk as if it had been installed, store it as enabled, and return its id and root. */
export function installFixture(
	dataDir: string,
	settings: SettingsStore,
	name: string,
	files: Record<string, string>,
): { id: string; root: string } {
	const source = `https://fixtures.example.com/${name}`;
	const { id } = parsePackageSource(source);
	const root = join(dataDir, "packages", "installed", id);
	writeTree(root, files);
	settings.update(PACKAGES_SECTION, (current) => void current.packages.push({ id, source, enabled: true, installedAt: 1 }));
	return { id, root };
}

export const loadAll = (dataDir: string, settings: SettingsStore) => new PackageManager({ dataDir, settings, env: {} }).reload();

/**
 * Modelled on `@earendil-works/pi-claude-code`: a TypeScript entry using TS parameter properties (needs
 * `--experimental-transform-types` outside `node_modules`), a type-only `pi-coding-agent` import, and real runtime
 * imports from `@earendil-works/pi-ai` and `@earendil-works/pi-ai/providers/all`.
 */
export const PROVIDER_PACKAGE: Record<string, string> = {
	"package.json": JSON.stringify({
		name: "@earendil-works/pi-provider-fixture",
		version: "0.1.0",
		type: "module",
		keywords: ["pi-package"],
		pi: { extensions: ["./src/index.ts"] },
		peerDependencies: { "@earendil-works/pi-ai": "*", "@earendil-works/pi-coding-agent": "*" },
		bin: { "provider-mcp": "./src/cli.js" },
	}),
	"src/index.ts": `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createProvider } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";

class TurnRelay {
	constructor(private readonly providerId: string) {}
	id(): string {
		return this.providerId;
	}
}

export default function providerExtension(pi: ExtensionAPI): void {
	if (getBuiltinModels("anthropic").length === 0) throw new Error("pi-ai catalog is empty");
	const relay = new TurnRelay("fixture-cc");
	pi.registerProvider(
		createProvider({
			id: relay.id(),
			name: "Fixture CC",
			baseUrl: "process://fixture-cc",
			auth: {},
			models: [],
			api: {
				stream() {
					throw new Error("stub");
				},
				streamSimple() {
					throw new Error("stub");
				},
			} as never,
		}),
	);
	pi.registerCommand("fixture-status", { description: "status", handler: async () => undefined } as never);
}
`,
	"src/cli.js": "#!/usr/bin/env node\n",
};
