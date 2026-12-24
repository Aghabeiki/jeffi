import { spawn } from "node:child_process";
import { sshArguments, type SshConnectOptions } from "@earendil-works/pi-env";
import { firstLine } from "../first-line.ts";

/** pi-env's own words for a host it ships no daemon for (`detectPlatform`), or a daemon the host cannot execute. */
const UNSUPPORTED = /Unsupported remote (architecture|system)|Unexpected answer from|Exec format error|cannot execute binary/i;

/**
 * When `error` says pi-env cannot run on the host, `unsupported platform: <uname -a>` (one read-only probe over the same
 * route; the pi-env word when the host has no usable `uname`). Undefined for any other error.
 */
export async function unsupportedPlatform(error: unknown, target: SshConnectOptions): Promise<string | undefined> {
	const message = (error as Error)?.message ?? String(error);
	if (!UNSUPPORTED.test(message)) return undefined;
	const uname = await new Promise<string>((resolve) => {
		let out = "";
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(target.ssh ?? "ssh", [...sshArguments(target), "uname -a"], { stdio: ["ignore", "pipe", "ignore"] });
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
	const line = uname.split("\n").map((l) => l.trim()).find((l) => l !== "");
	return `unsupported platform: ${line ?? firstLine(message).replace(/^.*?(Unsupported remote \w+: )/, "$1")}`;
}

