/**
 * The admin runtime terminal over `/ws/terminal` (src/terminal/ws.ts): the shared upgrade checks refuse unauthenticated
 * and cross-origin sockets, and a ticket-authenticated session gets a real Linux PTY shell (perl, src/terminal/pty.ts)
 * with the persistent <dataDir> home / npm prefix / Claude config dir, live resize and a clean exit announcement.
 */
import { join } from "node:path";
import { CLOSE_UNAUTHORIZED, TERMINAL_WS_PATH } from "@jeffi/shared/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { createScriptedGuard } from "./fallback-guard.ts";
import type { App } from "../src/app.ts";
import { WS_PROTOCOL } from "@jeffi/shared/protocol";
import { boot, fauxModels, removeDir, sessionCookie, tempDir, waitFor } from "./helpers.ts";

describe("/ws/terminal", { timeout: 30_000 }, () => {
	let app: App | undefined;
	let dir: string | undefined;
	const sockets: WebSocket[] = [];

	afterEach(async () => {
		for (const ws of sockets.splice(0)) ws.terminate();
		await app?.close();
		app = undefined;
		if (dir !== undefined) await removeDir(dir);
		dir = undefined;
	});

	async function setup(): Promise<{ app: App; dataDir: string; url: string }> {
		dir = await tempDir("jeffi-term-");
		const { faux, setup: models } = fauxModels();
		app = await boot({ dataDir: dir, guard: createScriptedGuard(), faux: { faux, setup: models } });
		return { app, dataDir: dir, url: app.url };
	}

	/** Connect to the app's /ws/terminal; `protocols` carries the one-time ticket next to jeffi.v1. */
	function connect(url: string, options: { cookie?: string; origin?: string; protocols?: string[] } = {}): WebSocket {
		const ws = new WebSocket(`${url.replace(/^http/, "ws")}${TERMINAL_WS_PATH}`, options.protocols ?? [], {
			headers: options.cookie === undefined ? {} : { cookie: options.cookie },
			origin: options.origin ?? url,
		});
		sockets.push(ws);
		return ws;
	}

	const closed = (ws: WebSocket): Promise<{ code: number }> =>
		new Promise((resolve) => {
			ws.on("close", (code) => resolve({ code }));
			ws.on("error", () => undefined);
			ws.on("unexpected-response", (_req, res) => resolve({ code: res.statusCode ?? 0 }));
		});

	it("refuses an unauthenticated upgrade with CLOSE_UNAUTHORIZED and a cross-origin upgrade with 403", async () => {
		const { url } = await setup();
		expect((await closed(connect(url))).code).toBe(CLOSE_UNAUTHORIZED);
		expect((await closed(connect(url, { origin: "http://evil.example" }))).code).toBe(403);
	});

	it("runs a shell in the persistent <dataDir> environment, resizes and reports the exit", async () => {
		const { url, dataDir } = await setup();
		// setup → login → one-time ticket (the browser flow), offered as the subprotocol next to jeffi.v1.
		const cookie = await sessionCookie(url);
		const ticketRes = (await (await fetch(`${url}/api/auth/ws-ticket`, { method: "POST", headers: { cookie, "Content-Type": "application/json" }, body: "{}" })).json()) as { ticket: string };
		const ws = connect(url, { protocols: [WS_PROTOCOL, `jeffi.ticket.${ticketRes.ticket}`] });
		let out = "";
		let exitFrame: { type: string; code: number } | undefined;
		const closedSocket = closed(ws);
		ws.on("message", (data, isBinary) => {
			const text = data.toString();
			if (!isBinary && text.startsWith("{")) exitFrame = JSON.parse(text) as { type: string; code: number };
			else out += text;
		});
		await new Promise<void>((resolve, reject) => {
			ws.once("open", resolve);
			ws.once("error", reject);
		});
		expect(await waitFor(() => (out.includes("Jeffi runtime shell") ? out : undefined), 10_000, "the banner")).toContain("Jeffi runtime shell");
		ws.send(Buffer.from('tty && stty size && printf "PFX=%s\\nCLD=%s\\nHOM=%s\\n" "$NPM_CONFIG_PREFIX" "$CLAUDE_CONFIG_DIR" "$HOME"\n'));
		await waitFor(() => (out.includes(`HOM=${join(dataDir, "home")}`) ? out : undefined), 15_000, "the environment dump");
		expect(out).toMatch(/\/dev\/pts\/\d+/);
		expect(out).toContain("24 80");
		expect(out).toContain(`PFX=${join(dataDir, "npm")}`);
		expect(out).toContain(`CLD=${join(dataDir, "claude")}`);
		expect(out).toContain(`HOM=${join(dataDir, "home")}`);
		ws.send(JSON.stringify({ type: "resize", cols: 120, rows: 40 }));
		ws.send(Buffer.from("stty size\n"));
		await waitFor(() => (out.includes("40 120") ? out : undefined), 10_000, "the resized stty output");
		ws.send(Buffer.from("exit 0\n"));
		expect(await waitFor(() => (exitFrame !== undefined ? exitFrame : undefined), 10_000, "the exit frame")).toEqual({ type: "exit", code: 0 });
		expect((await closedSocket).code).toBe(1000);
	});

	it("reloads the packages once, after a quiet moment, when terminal sessions end (never inline in the close)", async () => {
		const { url, app: booted } = await setup();
		const reload = vi.spyOn(booted.runtime.packages, "reload");
		const cookie = await sessionCookie(url);
		const open = async (): Promise<WebSocket> => {
			const { ticket } = (await (await fetch(`${url}/api/auth/ws-ticket`, { method: "POST", headers: { cookie, "Content-Type": "application/json" }, body: "{}" })).json()) as { ticket: string };
			const ws = connect(url, { protocols: [WS_PROTOCOL, `jeffi.ticket.${ticket}`] });
			await new Promise<void>((resolve, reject) => {
				ws.once("open", resolve);
				ws.once("error", reject);
			});
			return ws;
		};
		const sessions = [await open(), await open()];
		const gone = sessions.map((ws) => new Promise<void>((resolve) => ws.once("close", () => resolve())));
		for (const ws of sessions) ws.close();
		await Promise.all(gone);
		expect(reload).not.toHaveBeenCalled();
		await waitFor(() => (reload.mock.calls.length > 0 ? true : undefined), 5_000, "the debounced reload");
		await new Promise((r) => setTimeout(r, 800));
		expect(reload).toHaveBeenCalledTimes(1);
	});
});
