import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runQualityGate } from "../../../scripts/quality-gate.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const roots: string[] = [];

function fixture(files: Record<string, string>): string {
	const root = mkdtempSync(join(tmpdir(), "quality-gate-"));
	roots.push(root);
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text);
	}
	return root;
}

// Fixtures are tiny, so the registry's "owner matches no file" check is silenced except in its own test.
const gate = (root: string, options?: { tighten?: boolean }) => runQualityGate(root, options).filter((v) => v.rule !== "capability-registry");
const rules = (root: string, options?: { tighten?: boolean }): string[] => gate(root, options).map((v) => `${v.rule}:${v.file}`);
const messages = (root: string): string[] => gate(root).map((v) => v.message);

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("quality gate", () => {
	it("passes on the real repository", { timeout: 5_000 }, () => {
		expect(runQualityGate(REPO_ROOT)).toEqual([]);
	});

	it("reports a capability owner that matches no file", () => {
		const root = fixture({ "packages/server/src/x.ts": "export {};\n" });
		expect(runQualityGate(root, { capabilities: [{ id: "demo", summary: "", owners: ["packages/server/src/nope/"], entrypoints: [] }] }).map((v) => v.rule)).toEqual(["capability-registry"]);
	});

	it("reports an import cycle with its chain", () => {
		const root = fixture({
			"packages/server/src/a.ts": 'import { b } from "./b.ts";\nexport const a = b;\n',
			"packages/server/src/b.ts": 'import { a } from "./a.ts";\nexport const b = a;\n',
		});
		expect(messages(root)).toContain("import cycle: packages/server/src/a.ts -> packages/server/src/b.ts -> packages/server/src/a.ts");
	});

	it("does not count type-only imports as a runtime cycle", () => {
		const root = fixture({
			"packages/server/src/a.ts": 'import type { B } from "./b.ts";\nexport type A = B;\n',
			"packages/server/src/b.ts": 'import { type A } from "./a.ts";\nexport type B = A | 1;\n',
		});
		expect(rules(root)).toEqual([]);
	});

	it("reports layer violations and a non-leaf call-context.ts", () => {
		const root = fixture({
			"packages/server/src/y.ts": "export const y = 1;\n",
			"packages/web/src/x.ts": 'import { y } from "../../server/src/y.ts";\nexport const x = y;\n',
			"packages/server/src/approvals/call-context.ts": 'import { y } from "../y.ts";\nexport const CALL_MEMO = { y };\n',
		});
		expect(rules(root)).toEqual(expect.arrayContaining(["layer:packages/web/src/x.ts", "layer:packages/server/src/approvals/call-context.ts"]));
	});

	it("reports node:sqlite and redaction exports outside their owners with the entrypoint", () => {
		const root = fixture({
			"packages/server/src/rogue/db.ts": 'import { DatabaseSync } from "node:sqlite";\nexport const db = DatabaseSync;\n',
			"packages/server/src/rogue/redact.ts": "export function redactText(text: string): string {\n\treturn text;\n}\n",
		});
		const found = messages(root).join("\n");
		expect(found).toContain('imports "node:sqlite" — capability "sqlite-persistence"');
		expect(found).toContain("SettingsDb (packages/server/src/store/db.ts)");
		expect(found).toContain('exports "redactText" — capability "secret-redaction"');
		expect(found).toContain("SecretMask (packages/server/src/vault/mask.ts)");
	});

	it("reports literal memo keys and hidden process.env reads but allows injected env", () => {
		const root = fixture({
			"packages/server/src/bad.ts": 'export async function f(o: { memo(k: string): Promise<unknown> }) {\n\tawait o.memo("jeffi.foo");\n\treturn process.env.SECRET_FLAG;\n}\n',
			"packages/server/src/good.ts": "export function g(env: NodeJS.ProcessEnv = process.env, o: { env?: NodeJS.ProcessEnv } = {}) {\n\treturn (o.env ?? process.env).X ?? env.Y;\n}\nexport const child = { env: { PATH: process.env.PATH } };\n",
		});
		const found = gate(root);
		expect(found.map((v) => `${v.rule}:${v.file}`).sort()).toEqual(["injectable-env:packages/server/src/bad.ts", "memo-key:packages/server/src/bad.ts"]);
	});

	it("reports every literal memo key, with or without the jeffi. prefix", () => {
		const root = fixture({ "packages/server/src/bad.ts": 'export async function f(o: { memo(k: string): Promise<unknown> }) {\n\tawait o.memo("incident.id");\n\tawait o.memo(`memory.id`);\n}\n', "packages/server/src/good.ts": "export async function g(o: { memo(k: string): Promise<unknown> }, key: string) {\n\tawait o.memo(key);\n}\n" });
		expect(gate(root).map((v) => `${v.rule}:${v.file}`)).toEqual(["memo-key:packages/server/src/bad.ts", "memo-key:packages/server/src/bad.ts"]);
	});

	it("rejects a new bespoke settings frame", () => {
		const root = fixture({ "packages/shared/src/protocol.ts": 'export type F = { type: "fancy_save"; x: 1 };\n' });
		expect(messages(root).join("\n")).toContain("Settings CRUD frames belong in SETTINGS_SPECS");
	});

	it("enforces the 650-line limit, the baseline ratchet and --tighten", () => {
		const lines = (n: number): string => `${"export {};\n".repeat(n)}`;
		const root = fixture({
			"packages/server/src/big.ts": lines(651),
			"packages/server/src/legacy.ts": lines(700),
			"packages/server/src/shrunk.ts": lines(660),
			"scripts/quality-baseline.json": JSON.stringify({ fileMaxLines: { "packages/server/src/legacy.ts": 690, "packages/server/src/shrunk.ts": 800 }, allowedActionFrames: [] }),
		});
		expect(rules(root, { tighten: true }).sort()).toEqual(["file-size:packages/server/src/big.ts", "file-size:packages/server/src/legacy.ts"]);
		const after = JSON.parse(readFileSync(join(root, "scripts/quality-baseline.json"), "utf8")) as { fileMaxLines: Record<string, number> };
		expect(after.fileMaxLines).toEqual({ "packages/server/src/legacy.ts": 690, "packages/server/src/shrunk.ts": 660 });
	});

	it("reports a dead doc path in README.md", () => {
		const root = fixture({ "README.md": "See `docs/NONEXISTENT.md` and `packages/*/src` and `docs/real.md`.\n", "docs/real.md": "x\n" });
		const found = gate(root);
		expect(found.map((v) => v.rule)).toEqual(["doc-paths"]);
		expect(found[0]?.message).toContain("docs/NONEXISTENT.md");
	});

	describe("program-list", () => {
		const WRAPPERS = 'export const SUDO_LIKE = new Set(["sudo", "doas"]);\nexport const RUNNERS = { time: "time" } as const;\nconst WRAPPER_OPTIONS = { env: [], timeout: [] };\n';
		const OWNER = "packages/server/src/guard/parse/wrappers.ts";
		const list = (files: Record<string, string>): string[] => rules(fixture({ [OWNER]: WRAPPERS, ...files }));

		it("reports two owner names in a Set under guard/ and in an array under guard/", () => {
			expect(list({ "packages/server/src/guard/x.ts": 'export const A = new Set(["sudo", "doas"]);\n' })).toEqual(["program-list:packages/server/src/guard/x.ts"]);
			expect(list({ "packages/server/src/guard/y.ts": 'export const B = ["env", "timeout"];\n' })).toEqual(["program-list:packages/server/src/guard/y.ts"]);
		});

		it("names the programs it found in its message", () => {
			const found = gate(fixture({ [OWNER]: WRAPPERS, "packages/server/src/guard/x.ts": 'export const A = ["sudo", "time"];\n', "packages/server/src/guard/y.ts": 'export const A = ["sudo", "time", "env"];\n' }));
			expect(found[0]?.message).toContain('list of shell programs ("sudo", "time") outside guard/parse/wrappers.ts.');
			expect(found[0]?.message).toContain("import its sets (SUDO_LIKE, SHELLS, OPAQUE_WRAPPERS, runsOtherCommands");
			expect(found[1]?.message).toContain('("sudo", "time", ...)');
		});

		it("fails loudly when the owner is missing or defines no programs", () => {
			const broken = ["program-list:packages/server/src/guard/parse/wrappers.ts"];
			expect(rules(fixture({ "packages/server/src/guard/x.ts": "export const A = 1;\n" }))).toEqual(broken);
			expect(rules(fixture({ [OWNER]: "export {};\n", "packages/server/src/guard/x.ts": "export const A = 1;\n" }))).toEqual(broken);
			expect(rules(fixture({ "packages/server/src/other/x.ts": "export const A = 1;\n" }))).toEqual([]);
		});

		it("reads WRAPPER_OPTIONS keys through satisfies", () => {
			const root = fixture({ [OWNER]: "const WRAPPER_OPTIONS = { gosu: [], tini: [] } satisfies Record<string, string[]>;\n", "packages/server/src/guard/x.ts": 'export const A = ["gosu", "tini"];\n' });
			expect(rules(root)).toEqual(["program-list:packages/server/src/guard/x.ts"]);
		});

		it("allows one owner name, no owner names, single comparisons and the owner itself", () => {
			expect(list({ "packages/server/src/guard/a.ts": 'export const A = ["sudo", "ls"];\nexport const B = ["ls", "cat"];\nexport const c = (n: string) => n === "trap";\n' })).toEqual([]);
		});

		it("ignores vendor code and files outside guard/", () => {
			expect(list({ "packages/server/src/guard/vendor/v.ts": 'export const A = ["sudo", "doas"];\n', "packages/server/src/other/z.ts": 'export const A = ["sudo", "doas"];\n' })).toEqual([]);
		});

		it("reads the owner names from the fixture's own wrappers.ts", () => {
			const other = { "packages/server/src/guard/x.ts": 'export const A = ["gosu", "tini"];\n' };
			expect(list(other)).toEqual([]);
			const root = fixture({ [OWNER]: `${WRAPPERS}export const OPAQUE_WRAPPERS = new Set(["gosu", "tini"]);\n`, ...other });
			expect(rules(root)).toEqual(["program-list:packages/server/src/guard/x.ts"]);
		});

		it("derives RUNNERS values and WRAPPER_OPTIONS keys", () => {
			expect(list({ "packages/server/src/guard/x.ts": 'export const A = ["time", "env"];\n' })).toEqual(["program-list:packages/server/src/guard/x.ts"]);
			expect(list({ "packages/server/src/guard/y.ts": 'export const A = ["timeout", "env"];\n' })).toEqual(["program-list:packages/server/src/guard/y.ts"]);
		});

		it("finds none in the real repository", { timeout: 5_000 }, () => {
			expect(runQualityGate(REPO_ROOT).filter((v) => v.rule === "program-list")).toEqual([]);
		});
	});
});
