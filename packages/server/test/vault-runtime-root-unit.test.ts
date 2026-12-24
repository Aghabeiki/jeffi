/** The vault's private runtime directory is made without blocking the event loop, once per root. */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { vaultRuntimeRoot } from "../src/vault/bw.ts";

const roots: string[] = [];
const fresh = () => {
	const root = mkdtempSync(join(tmpdir(), "vault-root-"));
	roots.push(root);
	return root;
};
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const uid = typeof process.getuid === "function" ? process.getuid() : 0;

describe("vaultRuntimeRoot", () => {
	it("creates jeffi-<uid> with mode 0700, asynchronously, and remembers the answer", async () => {
		const root = fresh();
		const pending = vaultRuntimeRoot(root);
		expect(pending).toBeInstanceOf(Promise);
		const dir = await pending;
		expect(dir).toBe(join(root, `jeffi-${uid}`));
		expect(statSync(dir).mode & 0o777).toBe(0o700);
		expect(vaultRuntimeRoot(root)).toBe(pending);
	});

	it("refuses a directory open to the group and does not remember the refusal", async () => {
		const root = fresh();
		const dir = join(root, `jeffi-${uid}`);
		mkdirSync(dir, { mode: 0o755 });
		chmodSync(dir, 0o755);
		await expect(vaultRuntimeRoot(root)).rejects.toThrow(/not a 0700 directory/);
		chmodSync(dir, 0o700);
		await expect(vaultRuntimeRoot(root)).resolves.toBe(dir);
	});

	it("refuses a symlink in its place", async () => {
		const root = fresh();
		const elsewhere = fresh();
		symlinkSync(elsewhere, join(root, `jeffi-${uid}`));
		await expect(vaultRuntimeRoot(root)).rejects.toThrow(/not a 0700 directory/);
	});
});
