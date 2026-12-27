/**
 * The gatekeeper-ssh forced command (docker/gatekeeper-ssh/gk-shell) in a plain alpine container: what it refuses before
 * it touches a socket or a file, and that it waits for a slow gatekeeper. Skipped (loudly) when docker or an image is
 * missing.
 */
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { chmodSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { removeDir, tempDir } from "./helpers.ts";

const SHELL_DIR = join(import.meta.dirname, "..", "..", "..", "docker", "gatekeeper-ssh");

/** Has socat; the gk-shell in it is replaced by this tree's. */
const SSH_IMAGE = "jeffi-gatekeeper-ssh:1";

function problem(image: string): string | undefined {
	try {
		execFileSync("docker", ["image", "inspect", image], { stdio: "ignore", timeout: 15_000 });
		return undefined;
	} catch {
		return `docker or the image ${image} is not available`;
	}
}

const missing = problem("alpine:3.25");
const noSocat = problem(SSH_IMAGE);
for (const why of [missing, noSocat]) if (why !== undefined) console.warn(`\n[gk-shell.test] SKIPPED: ${why}\n`);

/** gk-shell's answer (stderr) and exit code for one SSH_ORIGINAL_COMMAND. */
function gk(command: string): { said: string; code: number | null } {
	const run = spawnSync("docker", ["run", "--rm", "--network", "none", "-i", "-v", `${SHELL_DIR}:/gk:ro`, "-e", "SSH_ORIGINAL_COMMAND", "alpine:3.25", "sh", "/gk/gk-shell"], {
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

describe.skipIf(noSocat !== undefined)("gk-shell answers", { timeout: 60_000 }, () => {
	it("waits for a gatekeeper that takes longer than half a second", async () => {
		const dir = await tempDir("gk-slow-");
		const asked: string[] = [];
		// Like the real one, it still answers after the asker has finished sending.
		const gatekeeper = createServer({ allowHalfOpen: true }, (socket) => {
			socket.on("error", () => undefined); // the asker went away: the empty answer below shows it
			socket.once("data", (line) => {
				asked.push(line.toString());
				setTimeout(() => socket.end('{"ok":true}\n'), 1_000);
			});
		});
		try {
			await new Promise<void>((resolve) => gatekeeper.listen(join(dir, "gatekeeper.sock"), resolve));
			chmodSync(dir, 0o755);
			chmodSync(join(dir, "gatekeeper.sock"), 0o666);
			const commands = ["gk list", "gk stop abcdefgh", "gk start abcdefgh Europe/Berlin de-DE"];
			const answers = await Promise.all(
				commands.map((command) =>
					promisify(execFile)("docker", ["run", "--rm", "--network", "none", "-v", `${SHELL_DIR}:/gk:ro`, "-v", `${dir}:/run/gatekeeper`, "-e", `SSH_ORIGINAL_COMMAND=${command}`, "--entrypoint", "sh", SSH_IMAGE, "/gk/gk-shell"], { timeout: 30_000 }),
				),
			);
			expect(answers.map((a) => a.stdout)).toEqual(commands.map(() => '{"ok":true}\n'));
			expect(asked.sort()).toEqual(["list\n", "start abcdefgh Europe/Berlin de-DE\n", "stop abcdefgh\n"]);
		} finally {
			gatekeeper.close();
			await removeDir(dir);
		}
	});
});
