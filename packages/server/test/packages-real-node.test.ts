/**
 * Installed Pi packages loaded by a real Node process (`--experimental-transform-types`), the way the daemon loads them:
 * npm: and git: TypeScript provider packages, and the two failures a package can hit (it needs the full Pi coding agent,
 * it imports something pi-ai does not export). Spawns node and loads the real module graph, so it is not a unit test.
 */
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { InstalledPackageInfo } from "@jeffi/shared/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REPO_ROOT } from "../src/config/index.ts";
import { PackageManager } from "../src/packages/manager.ts";
import { SettingsStore } from "../src/store/settings.ts";
import { installFixture, PROVIDER_PACKAGE, writeTree } from "./fixtures/packages-fixture.ts";
import { removeDir, tempDir } from "./helpers.ts";

const execFileAsync = promisify(execFile);

describe("PackageManager under real Node", () => {
	let dir: string;
	let store: SettingsStore;
	beforeEach(async () => {
		dir = await tempDir("jeffi-packages-realnode-");
		store = SettingsStore.open(dir);
	});
	afterEach(async () => {
		store.close();
		await removeDir(dir);
	});

	it("loads TypeScript provider packages from both npm: and git: under real Node --experimental-transform-types", async () => {
		const fakeBin = join(dir, "fake-bin");
		const npmStageSrc = join(dir, "npm-provider-src");
		mkdirSync(fakeBin);
		writeTree(npmStageSrc, PROVIDER_PACKAGE);
		const npmScript = [
			"#!/bin/sh",
			"set -e",
			"mkdir -p node_modules/@earendil-works node_modules/.bin node_modules/left-pad",
			`cp -R "${npmStageSrc}" node_modules/@earendil-works/pi-provider-fixture`,
			`echo '{"name":"left-pad","version":"1.0.0"}' > node_modules/left-pad/package.json`,
			"ln -s ../@earendil-works/pi-provider-fixture/src/cli.js node_modules/.bin/provider-mcp",
		].join("\n");
		writeFileSync(join(fakeBin, "npm"), `${npmScript}\n`);
		chmodSync(join(fakeBin, "npm"), 0o755);

		// Install via npm: (moves package root out of node_modules/) and add git:, missing-shim-export, and pi-ai-error fixtures.
		const installer = new PackageManager({ dataDir: dir, settings: store, env: { PATH: `${fakeBin}:/usr/bin:/bin` } });
		await installer.install("npm:@earendil-works/pi-provider-fixture");
		const gitPkg = installFixture(dir, store, "git-provider", PROVIDER_PACKAGE);
		const needFullPi = installFixture(dir, store, "needs-full-pi", {
			"package.json": JSON.stringify({ name: "needs-full-pi", type: "module", pi: { extensions: ["./index.ts"] } }),
			"index.ts": `import { buildSessionContext } from "@earendil-works/pi-coding-agent";\nexport default () => buildSessionContext;\n`,
		});
		const piAiSkew = installFixture(dir, store, "pi-ai-skew", {
			"package.json": JSON.stringify({ name: "pi-ai-skew", type: "module", pi: { extensions: ["./index.ts"] } }),
			"index.ts": `import { notAnActualPiAiExport } from "@earendil-works/pi-ai";\nexport default () => notAnActualPiAiExport;\n`,
		});
		store.close();

		const runner = join(dir, "run-real-node.mts");
		const managerUrl = pathToFileURL(join(REPO_ROOT, "packages/server/src/packages/manager.ts")).href;
		const settingsUrl = pathToFileURL(join(REPO_ROOT, "packages/server/src/store/settings.ts")).href;
		writeFileSync(
			runner,
			`import { enableCompileCache } from "node:module";
enableCompileCache();
const { PackageManager } = await import(${JSON.stringify(managerUrl)});
const { SettingsStore } = await import(${JSON.stringify(settingsUrl)});
const s = SettingsStore.open(${JSON.stringify(dir)});
try {
	const pm = new PackageManager({ dataDir: ${JSON.stringify(dir)}, settings: s, env: {} });
	await pm.reload();
	process.stdout.write(JSON.stringify(pm.infos()));
} finally {
	s.close();
}
`,
		);
		const { stdout } = await execFileAsync(process.execPath, [
			"--experimental-transform-types",
			"--no-warnings=ExperimentalWarning",
			runner,
		]);
		const infos = JSON.parse(stdout) as InstalledPackageInfo[];
		const byId = new Map(infos.map((i) => [i.id, i]));

		const npmInfo = byId.get("npm-earendil-works-pi-provider-fixture")!;
		expect(npmInfo.error).toBeUndefined();
		expect(npmInfo.providers).toEqual([{ id: "fixture-cc", name: "Fixture CC", ready: false }]);
		expect(npmInfo.commands).toEqual(["fixture-status"]);
		expect(npmInfo.mcpBin).toBeUndefined();

		const gitInfo = byId.get(gitPkg.id)!;
		expect(gitInfo.error).toBeUndefined();
		expect(gitInfo.providers).toEqual([{ id: "fixture-cc", name: "Fixture CC", ready: false }]);
		expect(gitInfo.commands).toEqual(["fixture-status"]);
		expect(gitInfo.mcpBin).toBeUndefined();

		expect(byId.get(needFullPi.id)!.error).toBe(
			"This package needs the full Pi coding agent (it needs buildSessionContext from @earendil-works/pi-coding-agent); it can't run inside Jeffi",
		);
		expect(byId.get(piAiSkew.id)!.error).toContain("does not provide an export named 'notAnActualPiAiExport'");
		expect(byId.get(piAiSkew.id)!.error).not.toContain("needs the full Pi coding agent");
	});
});
