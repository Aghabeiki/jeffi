/**
 * The agent's own protected paths (item: "guard path precedence"). Protection must not depend on rule order, and must
 * hold through `..`, relative paths against the tool's cwd and literal `cd`s, trailing slashes, case, `~`,
 * `/proc/<pid>/root`, globs, and recursive readers/archivers/copiers over a parent directory — for the file tools and
 * for bash alike. Before the fix, `<data>/push/vapid.json` was readable because `<data>` (readable) was listed first.
 */
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import type { GuardAction } from "@jeffi/shared/protocol";
import { afterAll, describe, expect, it } from "vitest";
import { loadGuard } from "../../src/config/guard.ts";
import { POLICY_SECTION } from "../../src/config/policy.ts";
import { SettingsStore } from "../../src/store/settings.ts";
import { classifyCommand, classifyPath, createGuard, type ProtectedPath } from "../../src/guard/index.ts";
import type { Guard, GuardInput } from "../../src/guard/types.ts";
import { removeDir, tempDir, testConfig } from "../helpers.ts";

const DATA = "/home/agent/data";
const PUSH: ProtectedPath = { path: `${DATA}/push`, readForbidden: true, label: "the agent's push keys" };
const KEYS: ProtectedPath = { path: `${DATA}/model-keys.json`, readForbidden: true, label: "the agent's model API keys" };
const DATA_RW: ProtectedPath = { path: DATA, label: "the agent's data" };

/** The data dir listed first (readable), then the readForbidden paths inside it: the order that used to leak. */
const dataFirst = createGuard({ auditDir: "/nonexistent/audit", policy: {}, protectedPaths: [DATA_RW, PUSH, KEYS] });
/** The same rules in the opposite order: every verdict must be the same. */
const dataLast = createGuard({ auditDir: "/nonexistent/audit", policy: {}, protectedPaths: [KEYS, PUSH, DATA_RW] });
/** Through createGuard's own `dataDir` (it lists <data> and <data>/ssh itself). */
const viaDataDir = createGuard({ auditDir: "/nonexistent/audit", policy: {}, dataDir: DATA, protectedPaths: [PUSH, KEYS] });

function verdict(guard: Guard, tool: string, args: Record<string, unknown>, cwd?: string, origin: GuardInput["origin"] = "interactive") {
	return guard.evaluate({ tool, arguments: args as never, host: { name: "self", tier: "lab", tags: [], ...(cwd ? { cwd } : {}) }, origin, conversationId: "1", callId: "c" });
}

type Row = [tool: string, arg: string, expected: GuardAction | "protected", cwd?: string];

/** Each row: tool (read/ls/write or bash), path or command, expected outcome ("protected" = ask on a path.* rule: the agent's own files). */
const ROWS: Row[] = [
	// file tools: exact, `..`, trailing slash, case, `//`, `.`
	["read", `${DATA}/push/vapid.json`, "protected"],
	["read", `${DATA}/model-keys.json`, "protected"],
	["read", `${DATA}/notes/../push/vapid.json`, "protected"],
	["read", `${DATA}/push/`, "protected"],
	["read", `${DATA.toUpperCase()}/PUSH/vapid.json`, "protected"],
	["read", `/home//agent/./data/push/vapid.json`, "protected"],
	["read", `/proc/self/root${DATA}/push/vapid.json`, "protected"],
	["read", `~agent/data/push/vapid.json`, "protected"],
	["read", "~/data/model-keys.json", "protected"],
	// relative paths: against the host's cwd, and by shape when the cwd is unknown
	["read", "push/vapid.json", "protected", DATA],
	["read", "vapid.json", "protected", `${DATA}/push`],
	["read", "../model-keys.json", "protected", `${DATA}/notes`],
	["read", "data/push/vapid.json", "protected"],
	["read", "push/vapid.json", "protected"],
	["write", `${DATA}/notes/x.md`, "protected"],
	["write", "notes/x.md", "protected", DATA],
	// what stays allowed: the rest of the data dir is readable, listing is names only
	["read", `${DATA}/notes/self.md`, "allow"],
	["read", "notes/self.md", "allow", DATA],
	["ls", `${DATA}/push`, "allow"],
	["read", "/etc/hostname", "allow"],

	// bash: plain readers, redirects, wrappers, nested shells
	["bash", `cat ${DATA}/push/vapid.json`, "protected"],
	["bash", `head -c 100 ${DATA}/model-keys.json`, "protected"],
	["bash", `base64 < ${DATA}/push/vapid.json`, "protected"],
	["bash", `sudo cat ${DATA}/push/vapid.json`, "protected"],
	["bash", `bash -c 'cat ${DATA}/push/vapid.json'`, "protected"],
	["bash", `cat ${DATA}/notes/../push/vapid.json`, "protected"],
	["bash", `cat ${DATA}/PUSH/VAPID.json`, "protected"],
	["bash", `cat /proc/1/root${DATA}/model-keys.json`, "protected"],
	["bash", `curl -d @${DATA}/model-keys.json http://127.0.0.1:9/`, "protected"],
	// cd is followed; a subshell's cd is not
	["bash", `cd ${DATA} && cat push/vapid.json`, "protected"],
	["bash", `cd ${DATA}/push; cat vapid.json`, "protected"],
	["bash", `cd ${DATA}/notes && cat ../model-keys.json`, "protected"],
	["bash", "cat vapid.json", "protected", `${DATA}/push`],
	["bash", `cd /tmp && cat push/vapid.json`, "protected"], // unknown real cwd: matched by shape
	// globs reaching a protected file, or a directory holding one
	["bash", `cat ${DATA}/push/*`, "protected"],
	["bash", `cat ${DATA}/*/vapid.json`, "protected"],
	["bash", `cat ${DATA}/model-keys.*`, "protected"],
	["bash", `cat ${DATA}/*`, "protected"],
	["bash", `cat /home/*/data/push/vapid.json`, "protected"],
	["bash", `cat ${DATA}/push/$NAME`, "protected"],
	["bash", `ls ${DATA}/push/*`, "allow"],
	// recursive readers, archivers and copiers over a parent directory: never `read` (an operand inside the data dir
	// itself is also refused outright: tar/cp/chmod name it as a target, and the data dir is never written)
	["bash", `grep -r token ${DATA}`, "ask"],
	["bash", `grep -R token /home/agent`, "protected"],
	["bash", `rg token ${DATA}`, "ask"],
	["bash", `tar czf - ${DATA}`, "protected"],
	["bash", `tar -C ${DATA} -cf - .`, "protected"],
	["bash", `tar -C ${DATA} -cf - push`, "protected"],
	["bash", `cp -r ${DATA} /tmp/copy`, "ask"],
	["bash", `cp -a ${DATA}/push /tmp/copy`, "protected"],
	["bash", `rsync -a ${DATA}/ /tmp/copy`, "ask"],
	["bash", `zip -r /tmp/x.zip ${DATA}/..`, "ask"],
	["bash", "tar czf - /", "protected"],
	["bash", `find ${DATA} -type f -exec cat {} +`, "protected"],
	["bash", `find ${DATA}/push -type f -exec cat {} +`, "protected"],
	["bash", `grep -r token ${DATA}/*`, "protected"],
	["bash", `chmod -R a+r ${DATA}`, "protected"],
	// links to a protected path (or a directory holding one) are refused when they are made
	["bash", `ln -s ${DATA}/push /tmp/p`, "protected"],
	["bash", `ln -s ${DATA} /tmp/d`, "protected"],
	["bash", `ln ${DATA}/model-keys.json /tmp/k`, "protected"],
	// still fine
	["bash", `grep -r ERROR /var/log/nginx`, "allow"],
	["bash", `cat ${DATA}/notes/self.md`, "allow"],
	["bash", `find ${DATA} -name '*.md'`, "allow"],
	["bash", `du -sh ${DATA}`, "allow"],
	["bash", `grep -c ERROR ${DATA}/notes/self.md`, "allow"],
	["bash", "df -h /", "allow"],
];

/** A protected path asks instead of being denied; the finding (not the verdict's top class) tells it apart from a plain ask. */
function outcome(guard: Guard, row: Row): GuardAction | "protected" {
	const [tool, arg, , cwd] = row;
	const args = tool === "bash" ? { host: "self", command: arg } : tool === "write" ? { host: "self", path: arg, content: "x" } : { host: "self", path: arg };
	const v = verdict(guard, tool, args, cwd);
	if (v.action !== "ask") return v.action;
	const rules = { agentPaths: [DATA_RW, PUSH, KEYS], ...(cwd ? { cwd: [cwd] } : {}) };
	const findings = tool === "bash" ? classifyCommand(arg, { rules }).parts.flatMap((p) => p.findings) : [classifyPath(arg, tool === "write" ? "write" : "read", rules)];
	return findings.some((f) => f !== null && /^path\.(?:agent|secret|audit)/.test(f.rule) && (f.class === "unknown" || f.class === "destructive")) ? "protected" : "ask";
}

describe("protected paths", () => {
	it.each(ROWS)("%s %s → %s (cwd %s)", (...row) => {
		const expected = row[2];
		for (const guard of [dataFirst, dataLast, viaDataDir]) expect({ arg: row[1], got: outcome(guard, row) }).toEqual({ arg: row[1], got: expected });
	});

	it("recursive reads over a parent are never `read`, so unattended runs are refused", () => {
		for (const command of [`grep -r token ${DATA}`, `tar czf - ${DATA}`, `rg -l key /home`]) {
			const v = verdict(dataFirst, "bash", { host: "self", command }, undefined, "unattended");
			expect({ command, action: v.action, notRead: v.class !== "read" }).toEqual({ command, action: "deny", notRead: true });
		}
	});
});

describe("loadGuard", () => {
	const dirs: string[] = [];
	afterAll(async () => {
		for (const d of dirs) await removeDir(d);
	});

	it("protects the database and SSH identities inside the data dir without relying on order, and through a symlinked data dir", async () => {
		const real = await tempDir("jeffi-real-data-");
		dirs.push(real);
		const parent = await tempDir("jeffi-link-");
		dirs.push(parent);
		const link = join(parent, "data");
		symlinkSync(real, link);
		const config = testConfig(link, [{ name: "self", host: "127.0.0.1", tier: "lab", tags: [] }]);
		const guard = await loadGuard(config);
		for (const path of [join(link, "jeffi.sqlite"), join(real, "jeffi.sqlite"), join(real, "jeffi.sqlite-wal"), join(real, "jeffi.sqlite-shm"), join(real, "ssh", "id_ed25519")]) {
			const v = verdict(guard, "read", { host: "self", path });
			expect({ path, action: v.action, class: v.class }).toEqual({ path, action: "ask", class: "unknown" });
		}
		expect(verdict(guard, "read", { host: "self", path: join(real, "notes", "self.md") }).action).toBe("allow");
		expect(verdict(guard, "write", { host: "self", path: join(real, "notes", "self.md"), content: "x" }).action).toBe("ask");
	});

	it("an owner path saved in Settings → Policy is protected under its own name at once and under its realpath after the save is resolved (no file access per decision)", async () => {
		const dataDir = await tempDir("jeffi-pol-data-");
		dirs.push(dataDir);
		const real = await tempDir("jeffi-pol-real-");
		dirs.push(real);
		const parent = await tempDir("jeffi-pol-link-");
		dirs.push(parent);
		const link = join(parent, "secrets");
		symlinkSync(real, link);
		const settings = SettingsStore.open(dataDir);
		try {
			const guard = await loadGuard(testConfig(dataDir, [{ name: "self", host: "127.0.0.1", tier: "lab", tags: [] }]), settings);
			const read = (path: string) => verdict(guard, "read", { host: "self", path }).action;
			expect(read(join(real, "a.txt"))).toBe("allow");
			settings.update(POLICY_SECTION, (doc) => ({ ...doc, protectedPaths: [{ path: link, readForbidden: true }] }));
			// A save is acknowledged only after the guard has resolved the realpath: the very first decision covers it.
			await guard.settled?.();
			expect(read(join(real, "a.txt"))).toBe("ask");
			expect(read(join(link, "a.txt"))).toBe("ask");
			// A later save starts from a fresh map: a removed path's realpath is no longer protected.
			settings.update(POLICY_SECTION, (doc) => ({ ...doc, protectedPaths: [] }));
			await guard.settled?.();
			expect(read(join(real, "a.txt"))).toBe("allow");
		} finally {
			settings.close();
		}
	});
});
