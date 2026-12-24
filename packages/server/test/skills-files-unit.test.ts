import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SkillsLibrary } from "../src/memory/skills.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function library(setup: (skill: string, outside: string) => void) {
	const base = mkdtempSync(join(tmpdir(), "skills-"));
	dirs.push(base);
	const skill = join(base, "builtin", "demo");
	const outside = join(base, "outside");
	mkdirSync(skill, { recursive: true });
	mkdirSync(outside);
	writeFileSync(join(skill, "SKILL.md"), "---\nname: demo\ndescription: A demo skill.\n---\nBody\n");
	writeFileSync(join(outside, "secret.txt"), "host file");
	setup(skill, outside);
	return new SkillsLibrary(undefined, join(base, "builtin"));
}

describe("skill file list", () => {
	it("lists the files inside the skill, nested ones included", async () => {
		const lib = library((skill) => {
			mkdirSync(join(skill, "refs"));
			writeFileSync(join(skill, "refs", "a.md"), "a");
		});
		expect((await lib.read("demo")).files).toEqual(["SKILL.md", join("refs", "a.md")]);
	});

	it("skips a link to a directory or a file outside the skill root", async () => {
		const lib = library((skill, outside) => {
			symlinkSync(outside, join(skill, "out-dir"));
			symlinkSync(join(outside, "secret.txt"), join(skill, "out-file"));
			symlinkSync(join(skill, "missing"), join(skill, "dangling"));
		});
		expect((await lib.read("demo")).files).toEqual(["SKILL.md"]);
	});

	it("survives a link loop and stops at depth 6", async () => {
		const lib = library((skill) => {
			mkdirSync(join(skill, "a"));
			symlinkSync(skill, join(skill, "a", "up"));
			let dir = skill;
			for (const name of ["d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8"]) {
				dir = join(dir, name);
				mkdirSync(dir);
				writeFileSync(join(dir, "f.txt"), name);
			}
		});
		const files = (await lib.read("demo")).files;
		expect(files).toContain(join("d1", "d2", "d3", "d4", "d5", "d6", "f.txt"));
		expect(files).not.toContain(join("d1", "d2", "d3", "d4", "d5", "d6", "d7", "f.txt"));
		expect(files.some((f) => f.includes("up"))).toBe(false);
	});

	it("rejects (not throws) when the skill file is missing or too large, and reads a built-in without blocking", async () => {
		const lib = library((skill) => {
			writeFileSync(join(skill, "big.txt"), "x".repeat(300_000));
		});
		await expect(lib.read("demo", "nope.txt")).rejects.toThrow(/ENOENT/);
		await expect(lib.read("demo", "big.txt")).rejects.toThrow(/too large/);
		expect(await lib.readBuiltin("demo")).toContain("Body");
		await expect(lib.readBuiltin("ghost")).rejects.toThrow(/No built-in/);
		expect(lib.builtinBytes("demo")).toBeGreaterThan(20);
	});
});
