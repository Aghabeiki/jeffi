/** One release has one version: every file that states it agrees with the server's (docs/DEVELOPING.md, "Release"). */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { VERSION } from "../src/api/server.ts";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const read = (...path: string[]): string => readFileSync(join(ROOT, ...path), "utf8");

describe("the release version", () => {
	it("is the same in the server, the package, the lock file, the changelog, the add-on config and the build command", () => {
		for (const file of ["package.json", "package-lock.json"]) expect(JSON.parse(read(file)).version).toBe(VERSION);
		expect(/^## (\S+)$/m.exec(read("CHANGELOG.md"))?.[1]).toBe(VERSION);
		expect(read("jeffi", "config.yaml")).toContain(`version: "${VERSION}"`);
		expect(read("docs", "DEVELOPING.md")).toContain(`jeffi:${VERSION} --push`);
	});
});
