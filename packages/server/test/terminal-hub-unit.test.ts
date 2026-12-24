/** TerminalHub (src/terminal/ws.ts) when the socket or the shell setup goes wrong: hermetic, no real socket or shell. */
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { TERMINAL_CLOSE } from "@jeffi/shared/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import type { PtyHandle } from "../src/terminal/pty.ts";

const spawn = vi.hoisted(() => ({ run: undefined as undefined | (() => Promise<unknown>) }));
vi.mock("../src/terminal/pty.ts", () => ({ spawnPty: () => spawn.run!() }));

const { TerminalHub } = await import("../src/terminal/ws.ts");

class FakeSocket extends EventEmitter {
	static readonly OPEN = 1;
	readonly OPEN = 1;
	readyState = 1;
	readonly sent: unknown[] = [];
	readonly closed: [number, string][] = [];
	send(data: unknown): void {
		if (this.readyState !== this.OPEN) throw new Error("WebSocket is not open");
		this.sent.push(data);
	}
	close(code: number, reason: string): void {
		if (Buffer.byteLength(reason) > 123) throw new RangeError("The message must not be greater than 123 bytes");
		this.closed.push([code, reason]);
	}
}

function open(): { ws: FakeSocket; ended: () => number } {
	const ws = new FakeSocket();
	let ended = 0;
	const hub = new TerminalHub({ dataDir: "/nonexistent", env: {}, enabled: true, onSessionEnd: () => ended++ });
	vi.spyOn(WebSocketServer.prototype, "handleUpgrade").mockImplementation((_req, _socket, _head, cb) => cb(ws as never, {} as IncomingMessage));
	hub.handleUpgrade({} as IncomingMessage, {} as Duplex, Buffer.alloc(0), "hash", new URL("http://x/ws/terminal"));
	return { ws, ended: () => ended };
}

afterEach(() => vi.restoreAllMocks());

describe("TerminalHub shell setup", () => {
	it("kills the shell and ends the session when the socket is closing by the time the shell is up", async () => {
		const kill = vi.fn();
		let up!: (pty: unknown) => void;
		spawn.run = () => new Promise((resolve) => (up = resolve));
		const { ws, ended } = open();
		ws.readyState = 2; // CLOSING: `close` has not fired yet, so the session is not ended.
		up({ kill, onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), resize: vi.fn() } satisfies Partial<PtyHandle>);
		await new Promise((r) => setTimeout(r, 0));
		expect(kill).toHaveBeenCalledTimes(1);
		expect(ws.sent).toEqual([]);
		expect(ended()).toBe(1);
	});

	it("closes with a fixed short reason when the shell fails to start, never the error text", async () => {
		spawn.run = () => Promise.reject(new Error(`spawn failed in /home/someone/${"deep/".repeat(40)}secret-dir`));
		const { ws, ended } = open();
		await new Promise((r) => setTimeout(r, 0));
		expect(ws.closed).toEqual([[TERMINAL_CLOSE.FAILED, "terminal failed"]]);
		expect(ended()).toBe(1);
	});
});
