/**
 * Without a configured working directory every shell and file tool starts in the login's home (src/hosts/pool.ts), so
 * a relative path, or one through `~`, is judged from there.
 */
import { describe, expect, it } from "vitest";
import { createGuard } from "../../src/guard/index.ts";

const guard = createGuard({ auditDir: "/nonexistent/audit", policy: {}, dataDir: "/data" });

function verdict(command: string) {
	return guard.evaluate({ tool: "bash", arguments: { command }, host: { name: "self", tier: "lab", tags: [] }, origin: "interactive", conversationId: "1", callId: "c" });
}

describe("shell paths from the login's home", () => {
	it.each([
		["cat ../etc/shadow", "path.secret-read"],
		["cd ~ && cat ../etc/shadow", "path.secret-read"],
		["echo x > ../etc/sudoers", "path.critical-write"],
		["cat ~/../etc/shad*", "path.secret-glob"],
		["tar cz ~/../etc/ssh", "path.secret-dir"],
		["tar cz ../etc/ssh", "path.secret-dir"],
		["cd /etc/sudoers.d && echo x > ./~local", "path.critical-write"],
		["cd /etc && cat '~/../shadow'", "path.secret-read"],
		// The home holds `.ssh`, so reading all of it reads the keys.
		["grep -r foo .", "path.secret-dir"],
	])("%s asks (%s)", (command, rule) => {
		expect(verdict(command)).toMatchObject({ action: "ask", rule });
	});

	it.each(["cd /etc/netplan && cp 01-net.yaml ~/01-net.yaml.bak", "cat ../notes", "cat ../bob/notes", "ls ..", "cd ~/app && git pull", "cat notes.txt", "tar czf b.tgz app"])("%s stays allowed", (command) => {
		expect(verdict(command).action).toBe("allow");
	});
});
