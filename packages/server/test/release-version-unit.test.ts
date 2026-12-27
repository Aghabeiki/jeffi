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

	it("is the tag of every image in the Swarm files, and of every image a release publishes", () => {
		for (const file of ["swarm-stack.yml", join("remote-browser", "swarm-stack.yml")]) {
			const tags = [...read("deploy", file).matchAll(/ghcr\.io\/aghabeiki\/jeffi[\w/-]*:(\S+)/g)].map((m) => m[1]);
			expect(tags.length).toBeGreaterThan(3);
			expect(new Set(tags)).toEqual(new Set([VERSION]));
		}
		const joins = [...read(".github", "workflows", "release.yml").matchAll(/^ +join \S+ ghcr\.io\S+ (.+)$/gm)].map((m) => m[1]);
		expect(joins).toHaveLength(4);
		for (const tags of joins) expect(tags).toContain('"$GITHUB_REF_NAME"');
	});

	it("reaches the branch `stable` only after the images are published, and no other job may write to the repository", () => {
		const workflow = read(".github", "workflows", "release.yml");
		expect(workflow).toMatch(/^  stable:\n    needs: publish\n/m);
		expect(workflow.match(/contents: write/g)).toHaveLength(1);
		expect(workflow.indexOf("contents: write")).toBeGreaterThan(workflow.indexOf("\n  stable:\n"));
	});
});
