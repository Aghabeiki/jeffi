/** A real headless Chromium for the tests that need one (browser-passkey-real, browser-owner-fill-real): found, launched, driven over CDP. */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";
import type { CdpTransport } from "../src/browser/cdp.ts";

/** CHROME_BIN, else the newest Playwright-installed Chromium (npx playwright install chromium), else none. */
export const chromePath = ((): string | undefined => {
	const fromEnv = process.env.CHROME_BIN;
	if (fromEnv !== undefined && existsSync(fromEnv)) return fromEnv;
	const root = join(process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), ".cache", "ms-playwright"));
	try {
		const builds = readdirSync(root).filter((d) => /^chromium-\d+$/.test(d)).sort((x, y) => Number(y.slice(9)) - Number(x.slice(9)));
		return builds.map((d) => join(root, d, "chrome-linux64", "chrome")).find((path) => existsSync(path));
	} catch {
		return undefined;
	}
})();
export const problem = chromePath === undefined ? "no Chromium installed (npx playwright install chromium)" : undefined;
if (problem !== undefined) console.warn(`\n[real Chromium test] SKIPPED: ${problem}\n`);


/** Chromium over CDP on a WebSocket (the guard only needs a CdpConnection). */
export function wsTransport(ws: WebSocket): CdpTransport {
	return {
		send: (message) => ws.send(message),
		onMessage: (listener) => ws.on("message", (data) => listener(String(data))),
		onClose: (listener) => ws.on("close", () => listener()),
		close: () => ws.close(),
	};
}

export async function launch(profile: string): Promise<{ child: ChildProcess; url: string }> {
	const child = spawn(
		chromePath!,
		["--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--window-size=1000,700", "about:blank"],
		{ stdio: ["ignore", "ignore", "pipe"] },
	);
	const url = await new Promise<string>((resolve, reject) => {
		let seen = "";
		const timer = setTimeout(() => reject(new Error(`Chromium did not start: ${seen.slice(-500)}`)), 30_000);
		child.stderr!.on("data", (chunk) => {
			seen += String(chunk);
			const found = /DevTools listening on (ws:\/\/\S+)/.exec(seen);
			if (found) (clearTimeout(timer), resolve(found[1]!));
		});
		child.on("exit", () => reject(new Error(`Chromium exited: ${seen.slice(-500)}`)));
	});
	return { child, url };
}
