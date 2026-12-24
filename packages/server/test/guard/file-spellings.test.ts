/**
 * Pi's file tools do not open a path as written: they accept `@path`, `file://` URLs (percent-decoded) and Unicode
 * spaces. The guard must give every such spelling the verdict of the plain path, or a protected file reads as any other.
 * The same holds for a path climbing out of the home with `~/..`, or with `../` when no working directory is configured.
 */
import { describe, expect, it } from "vitest";
import { createGuard } from "../../src/guard/index.ts";

const DATA = "/home/agent/data";
const guard = createGuard({ auditDir: "/nonexistent/audit", policy: {}, dataDir: DATA, protectedPaths: [{ path: `${DATA}/push`, readForbidden: true, label: "the agent's push keys" }] });

function verdict(tool: string, path: string, cwd?: string) {
	const args: Record<string, string> = tool === "bash" ? { command: path } : { path };
	const host = { name: "self", tier: "lab" as const, tags: [], ...(cwd === undefined ? {} : { cwd }) };
	return guard.evaluate({ tool, arguments: args, host, origin: "interactive", conversationId: "1", callId: "c" });
}

/** Percent-encode the first character of the first segment that starts with `.` or of the file name. */
const encoded = (path: string) => {
	const at = path.includes("/.") ? path.indexOf("/.") + 1 : path.lastIndexOf("/") + 1;
	return `${path.slice(0, at)}%${path.charCodeAt(at).toString(16).toUpperCase()}${path.slice(at + 1)}`;
};

const SPELLINGS: ((path: string) => string)[] = [
	(p) => `@${p}`,
	(p) => `file://${p}`,
	(p) => `file://localhost${p}`,
	(p) => `file://${encoded(p)}`,
	(p) => `@file://${p}`,
	(p) => `@file://${encoded(p)}`,
];

const PROTECTED = ["/etc/shadow", "/root/.ssh/id_ed25519", `${DATA}/push/vapid.json`];

const ROWS = ["read", "write"].flatMap((tool) => PROTECTED.flatMap((plain) => SPELLINGS.map((spell) => [tool, spell(plain), plain] as const)));

/** `Bitwarden CLI` with a no-break (and an ideographic) space, alone and combined with the other spellings. */
const VAULT = "/root/.config/Bitwarden CLI/data.json";
const SPACED = ["read", "write"].flatMap((tool) =>
	["\u00A0", "\u3000"].flatMap((space) => {
		const written = VAULT.replace(" ", space);
		return [written, `@${written}`, `file://${written}`, `@file://${written}`].map((path) => [tool, path, VAULT] as const);
	}),
);

/** Ways out of the working directory or the home, and an encoded no-break space. */
const CLIMBING = ["read", "write", "edit"].flatMap((tool) => [
	...["~/../etc/shadow", "@~/../etc/shadow", "../etc/shadow", "file:///etc/shadow\u00A0"].map((path) => [tool, path, "/etc/shadow"] as const),
	[tool, "file:///root/.config/Bitwarden%C2%A0CLI/data.json", VAULT] as const,
]);

describe("file-tool path spellings", () => {
	it.each([...ROWS, ...SPACED, ...CLIMBING, ["edit", "@file:///etc/%73hadow", "/etc/shadow"] as const])("%s %s is judged as %s", (tool, path, plain) => {
		const expected = verdict(tool, plain);
		expect(expected.rule).toMatch(/^path\./);
		const actual = verdict(tool, path);
		expect({ action: actual.action, class: actual.class, rule: actual.rule }).toEqual({ action: expected.action, class: expected.class, rule: expected.rule });
		expect(actual.reason).toContain(`\`${path}\``);
	});

	it.each(["file:///etc/hostname", "/srv/app/user@host.log", "@notes", "file://%zz", "file://elsewhere/etc/hostname", "file:///etc%2Fhostname", "../notes", "~/notes"])("read %s stays a plain read", (path) => {
		expect(verdict("read", path)).toMatchObject({ action: "allow", class: "read", rule: "tool.read" });
	});

	it.each([
		["read", "~x/../shadow", "/etc", "path.secret-read"],
		["read", "./~key", "/etc/ssl/private", "path.secret-read"],
		["write", "../lib/foo", "/home/bob", "tool.write"],
		["write", "~/../shared/notes", undefined, "tool.write"],
		["bash", "cat ~/../etc/shadow", undefined, "path.secret-read"],
		["bash", "echo x > ~/../etc/sudoers", undefined, "path.critical-write"],
	])("%s %s in %s gets %s", (tool, path, cwd, rule) => {
		expect(verdict(tool, path, cwd).rule).toBe(rule);
	});
});
