/** A real shell on a real pty (needs perl and /bin/sh): closing the terminal ends every job it started. */
import { afterEach, describe, expect, it } from "vitest";
import { spawnPty } from "../src/terminal/pty.ts";
import { removeDir, tempDir } from "./helpers.ts";

const dirs: string[] = [];
afterEach(async () => {
	for (const d of dirs.splice(0)) await removeDir(d);
});

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

// The job says when it ignores HUP: closed before that, HUP alone would end it. The marker is printed in two parts, so
// that the terminal's echo of the command does not match it.
const HUP_IGNORING_JOB = `perl -e '$SIG{HUP}="IGNORE"; print "IGN", "ORING\\n"; sleep 300' &`;

/**
 * A shell with job control, as a person gets: the job runs in a process group of its own and, unlike `nohup`, really
 * holds the terminal open (it keeps /dev/pts/N as its stdio, like `tail -f log &`).
 */
async function shellWithJob(shell: string, jobCommand: string, env?: NodeJS.ProcessEnv) {
	const dataDir = await tempDir("jeffi-pty-");
	dirs.push(dataDir);
	const pty = await spawnPty({ dataDir, cols: 80, rows: 24, shell, env });
	let output = "";
	pty.onData((chunk) => (output += chunk.toString()));
	const exited = new Promise<number>((resolve) => pty.onExit(resolve));
	pty.write(`${jobCommand}\necho JOB=$!=\n`);
	const job = await new Promise<number>((resolve, reject) => {
		const timer = setInterval(() => {
			const found = /JOB=(\d+)=/.exec(output);
			const ready = jobCommand !== HUP_IGNORING_JOB || output.includes("IGNORING");
			if (found !== null && ready) (clearInterval(timer), resolve(Number(found[1])));
		}, 25);
		setTimeout(() => (clearInterval(timer), reject(new Error(`no job pid or no HUP marker in: ${output}`))), 8000);
	});
	expect(alive(job)).toBe(true);
	return { pty, exited, job };
}

const gone = async (pid: number): Promise<boolean> => {
	for (let i = 0; i < 100; i++) {
		if (!alive(pid)) return true;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return false;
};

describe("closing a terminal", () => {
	for (const shell of ["/bin/sh", "/bin/bash"]) {
		for (const [name, jobCommand] of [["a plain job", "sleep 300 &"], ["a job that ignores HUP", HUP_IGNORING_JOB]] as const) {
			it(`kills ${name} when the terminal is closed (${shell})`, { timeout: 15_000 }, async () => {
				const { pty, exited, job } = await shellWithJob(shell, jobCommand);
				pty.kill();
				await exited;
				expect(await gone(job)).toBe(true);
			});

			it(`ends the terminal when the shell exits while ${name} holds it, and kills the job (${shell})`, { timeout: 15_000 }, async () => {
				const { pty, exited, job } = await shellWithJob(shell, jobCommand);
				pty.write("exit 3\n");
				expect(await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve("hung"), 5000))])).toBe(3);
				expect(await gone(job)).toBe(true);
			});
		}
	}

	it("still finds the shell's session when perl warns about an uninstalled locale first", { timeout: 15_000 }, async () => {
		const { pty, exited, job } = await shellWithJob("/bin/bash", HUP_IGNORING_JOB, { ...process.env, LC_ALL: "xx_XX.nonexistent" });
		pty.kill();
		await exited;
		expect(await gone(job)).toBe(true);
	});
});
