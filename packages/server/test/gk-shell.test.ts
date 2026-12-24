/**
 * The gatekeeper-ssh forced command (docker/gatekeeper-ssh/gk-shell) in a plain alpine container: what it refuses before
 * it touches a socket or a file. Skipped (loudly) when docker or alpine:3.21 is missing.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SHELL_DIR = join(import.meta.dirname, "..", "..", "..", "docker", "gatekeeper-ssh");

function problem(): string | undefined {
	try {
		execFileSync("docker", ["image", "inspect", "alpine:3.21"], { stdio: "ignore", timeout: 15_000 });
		return undefined;
	} catch {
		return "docker or the image alpine:3.21 is not available";
	}
}

const missing = problem();
if (missing !== undefined) console.warn(`\n[gk-shell.test] SKIPPED: ${missing}\n`);

/** gk-shell's answer (stderr) and exit code for one SSH_ORIGINAL_COMMAND. */
function gk(command: string): { said: string; code: number | null } {
	const run = spawnSync("docker", ["run", "--rm", "--network", "none", "-i", "-v", `${SHELL_DIR}:/gk:ro`, "-e", "SSH_ORIGINAL_COMMAND", "alpine:3.21", "sh", "/gk/gk-shell"], {
		env: { ...process.env, SSH_ORIGINAL_COMMAND: command },
		input: "",
		encoding: "utf8",
		timeout: 30_000,
	});
	return { said: run.stderr.trim(), code: run.status };
}

describe.skipIf(missing !== undefined)("gk-shell refusals", { timeout: 60_000 }, () => {
	it("refuses a command with a control character anywhere", () => {
		for (const command of ["gk list\u0001", "gk stop abcdefgh\u0009x", "gk list\u001b[0m"]) expect(gk(command)).toEqual({ said: "forbidden command", code: 1 });
	});

	it("refuses a hex file name that loses a NUL, a newline or carries a control character once decoded", () => {
		for (const hex of ["6100", "610a", "6101", "00"]) expect(gk(`put-upload abcdefgh2 ${hex}`)).toEqual({ said: "bad file name", code: 1 });
	});
});
