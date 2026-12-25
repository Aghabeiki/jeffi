import { spawn } from "node:child_process";
import { sshArguments, type SshConnectOptions } from "@earendil-works/pi-env";
import { firstLine } from "../first-line.ts";

/** pi-env's own words for a host it ships no daemon for (`detectPlatform`), or a daemon the host cannot execute. */
const UNSUPPORTED = /Unsupported remote (architecture|system)|Unexpected answer from|Exec format error|cannot execute binary/i;

/** One read-only command over the host's own route; its output, or "" when it did not exit with 0. */
function probe(target: SshConnectOptions, command: string): Promise<string> {
	return new Promise<string>((resolve) => {
		let out = "";
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(target.ssh ?? "ssh", [...sshArguments(target), command], { stdio: ["ignore", "pipe", "ignore"] });
		} catch {
			return resolve("");
		}
		const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
		child.stdout?.on("data", (chunk: Buffer) => {
			if (out.length < 2000) out += chunk.toString("utf8");
		});
		child.on("error", () => {
			clearTimeout(timer);
			resolve("");
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve(code === 0 ? out : "");
		});
	});
}

/** What the plain fallback (src/hosts/plain-shell.ts) needs of a host: Linux, a `/bin/sh` with `read -t` (dash has none), and these programs. */
const SHELL_PROBE = `exec /bin/sh -c 'uname -s && uname -m && read -t 0 -r _ </dev/null && command -v setsid >/dev/null && command -v head >/dev/null && command -v cat >/dev/null && printf "%s\\n" "$HOME"'`;

/**
 * When `error` says pi-env ships no helper for the host's processor and the host is a Linux with a usable `/bin/sh`: its
 * processor and home folder. Undefined for everything else.
 */
export async function basicShell(error: unknown, target: SshConnectOptions): Promise<{ arch: string; home: string } | undefined> {
	if (!/Unsupported remote architecture/.test((error as Error)?.message ?? String(error))) return undefined;
	const [system, arch, home] = (await probe(target, SHELL_PROBE)).split("\n");
	return system === "Linux" && arch && home?.startsWith("/") ? { arch, home } : undefined;
}

/**
 * When `error` says pi-env cannot run on the host, `unsupported platform: <uname -a>` (one read-only probe over the same
 * route; the pi-env word when the host has no usable `uname`). Undefined for any other error.
 */
export async function unsupportedPlatform(error: unknown, target: SshConnectOptions): Promise<string | undefined> {
	const message = (error as Error)?.message ?? String(error);
	if (!UNSUPPORTED.test(message)) return undefined;
	const uname = await probe(target, "uname -a");
	const line = uname.split("\n").map((l) => l.trim()).find((l) => l !== "");
	return `unsupported platform: ${line ?? firstLine(message).replace(/^.*?(Unsupported remote \w+: )/, "$1")}`;
}

