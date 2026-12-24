/**
 * The browser live view over VNC (src/browser/vnc.ts, `/ws/browser-vnc` in api/server.ts), without Docker: a fake x11vnc
 * on a Unix socket (VNC authentication with a known password) stands in for the container's screen.
 */
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { CLOSE_UNAUTHORIZED, VNC_CLOSE } from "@jeffi/shared/protocol";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createScriptedGuard } from "./fallback-guard.ts";
import type { App } from "../src/app.ts";
import { desEncrypt, vncAuthResponse, vncKey } from "../src/browser/des.ts";
import { bridgeVnc, connectVnc, newVncPassword, parseClientMessages, type VncTarget } from "../src/browser/vnc.ts";
import { boot, fauxModels, removeDir, sessionCookie, tempDir, waitFor } from "./helpers.ts";

const PASSWORD = "s3cret!x";

/** A fake x11vnc: RFB 3.8, VNC authentication with `password`, then a 64x48 ServerInit; records what clients send. */
class FakeVnc {
	server!: Server;
	readonly sockets: Socket[] = [];
	/** Per connection: the ClientInit shared flag and every byte after it. */
	readonly sessions: { shared: number; received: Buffer; socket: Socket }[] = [];
	readonly path: string;
	readonly password: string;
	constructor(path: string, password: string) {
		this.path = path;
		this.password = password;
	}

	async start(): Promise<void> {
		this.server = createServer((socket) => void this.#serve(socket));
		await new Promise<void>((resolve) => this.server.listen(this.path, resolve));
	}

	async #serve(socket: Socket): Promise<void> {
		this.sockets.push(socket);
		socket.on("error", () => undefined);
		let buffer = Buffer.alloc(0);
		let wake: (() => void) | undefined;
		socket.on("data", (chunk) => {
			buffer = Buffer.concat([buffer, chunk]);
			wake?.();
		});
		const read = async (n: number) => {
			while (buffer.length < n) await new Promise<void>((r) => (wake = r));
			const out = buffer.subarray(0, n);
			buffer = buffer.subarray(n);
			return out;
		};
		socket.write("RFB 003.008\n");
		await read(12);
		socket.write(Buffer.from([1, 2]));
		if ((await read(1))[0] !== 2) return void socket.destroy();
		const challenge = randomBytes(16);
		socket.write(challenge);
		const response = await read(16);
		const ok = response.equals(desEncrypt(vncKey(this.password), challenge));
		socket.write(Buffer.from([0, 0, 0, ok ? 0 : 1]));
		if (!ok) return void socket.end();
		const shared = (await read(1))[0]!;
		const name = Buffer.from("fake");
		const init = Buffer.alloc(24 + name.length);
		init.writeUInt16BE(64, 0);
		init.writeUInt16BE(48, 2);
		init[4] = 32; // bits per pixel
		init.writeUInt32BE(name.length, 20);
		name.copy(init, 24);
		socket.write(init);
		const session = { shared, received: buffer, socket };
		buffer = Buffer.alloc(0);
		this.sessions.push(session);
		socket.on("data", (chunk) => {
			session.received = Buffer.concat([session.received, chunk]);
		});
	}

	close(): Promise<void> {
		for (const s of this.sockets) s.destroy();
		return new Promise((resolve) => this.server.close(() => resolve()));
	}
}

class FakeTarget implements VncTarget {
	pausedNow = false;
	controls = 0;
	touches = 0;
	readonly pauseListeners = new Set<() => void>();
	readonly endListeners = new Set<() => void>();
	readonly socketPath: string;
	password: string;
	constructor(socketPath: string, password: string) {
		this.socketPath = socketPath;
		this.password = password;
	}
	paused = () => this.pausedNow;
	onPause = (l: () => void) => {
		this.pauseListeners.add(l);
		return () => this.pauseListeners.delete(l);
	};
	onEnd = (l: () => void) => {
		this.endListeners.add(l);
		return () => this.endListeners.delete(l);
	};
	controlStarted = () => {
		this.controls++;
		let done = false;
		return () => {
			if (!done) this.controls--;
			done = true;
		};
	};
	touch = () => {
		this.touches++;
	};
	pause(): void {
		this.pausedNow = true;
		for (const l of [...this.pauseListeners]) l();
	}
}

/** A minimal RFB viewer over the VNC WebSocket. */
class Viewer {
	readonly ws: WebSocket;
	buffer = Buffer.alloc(0);
	closed: { code: number; reason: string } | undefined;
	status: number | undefined;
	#wake: (() => void) | undefined;
	readonly opened: Promise<void>;

	constructor(url: string, options: { cookie?: string; origin?: string | null; protocols?: string[] }) {
		const origin = options.origin === undefined ? url.replace(/^ws/, "http").replace(/\/ws\/.*$/, "") : options.origin;
		this.ws = new WebSocket(url, options.protocols ?? [], { headers: options.cookie ? { cookie: options.cookie } : {}, ...(origin === null ? {} : { origin }) });
		this.ws.on("message", (data) => {
			this.buffer = Buffer.concat([this.buffer, data as Buffer]);
			this.#wake?.();
		});
		this.ws.on("error", () => undefined);
		this.opened = new Promise((resolve) => {
			this.ws.on("open", () => resolve());
			this.ws.on("close", (code, reason) => {
				this.closed = { code, reason: reason.toString() };
				this.#wake?.();
				resolve();
			});
			this.ws.on("unexpected-response", (_req, res) => {
				this.status = res.statusCode;
				this.closed = { code: 0, reason: "http" };
				resolve();
			});
		});
	}

	async read(n: number, timeoutMs = 5_000): Promise<Buffer> {
		const deadline = Date.now() + timeoutMs;
		while (this.buffer.length < n) {
			if (this.closed) throw new Error(`closed ${this.closed.code} ${this.closed.reason}`);
			if (Date.now() > deadline) throw new Error("viewer read timed out");
			await new Promise<void>((r) => {
				this.#wake = r;
				setTimeout(r, 100);
			});
		}
		const out = this.buffer.subarray(0, n);
		this.buffer = this.buffer.subarray(n);
		return out;
	}

	send(bytes: number[] | Buffer): void {
		this.ws.send(Buffer.from(bytes));
	}

	/** RFB 3.8 with security None, ClientInit (exclusive, which the server turns into shared), ServerInit. */
	async handshake(): Promise<{ width: number; height: number; name: string }> {
		expect((await this.read(12)).toString("latin1")).toBe("RFB 003.008\n");
		this.send(Buffer.from("RFB 003.008\n", "latin1"));
		expect([...(await this.read(2))]).toEqual([1, 1]);
		this.send([1]);
		expect([...(await this.read(4))]).toEqual([0, 0, 0, 0]);
		this.send([0]);
		const head = await this.read(24);
		const name = (await this.read(head.readUInt32BE(20))).toString();
		return { width: head.readUInt16BE(0), height: head.readUInt16BE(2), name };
	}

	async closedWith(timeoutMs = 5_000): Promise<{ code: number; reason: string }> {
		await waitFor(() => this.closed, timeoutMs, "the VNC socket to close");
		return this.closed!;
	}

	close(): void {
		this.ws.close();
	}
}

const pointer = (x: number, y: number, mask: number) => [5, mask, x >> 8, x & 255, y >> 8, y & 255];
const key = (down: number, sym: number) => [4, down, 0, 0, (sym >>> 24) & 255, (sym >> 16) & 255, (sym >> 8) & 255, sym & 255];
const fbRequest = [3, 0, 0, 0, 0, 0, 0, 64, 0, 48];
const cutText = (text: string) => {
	const b = Buffer.alloc(8 + text.length);
	b[0] = 6;
	b.writeUInt32BE(text.length, 4);
	b.write(text, 8, "latin1");
	return b;
};
const encodings = (list: number[]) => {
	const b = Buffer.alloc(4 + 4 * list.length);
	b[0] = 2;
	b.writeUInt16BE(list.length, 2);
	list.forEach((e, i) => b.writeInt32BE(e, 4 + 4 * i));
	return b;
};

describe("VNC authentication (des.ts)", () => {
	it("is single DES under the bit-reversed password", () => {
		// FIPS 81 / the classic worked example: key 133457799BBCDFF1, plaintext 0123456789ABCDEF.
		expect(desEncrypt(Buffer.from("133457799BBCDFF1", "hex"), Buffer.from("0123456789ABCDEF", "hex")).toString("hex")).toBe("85e813540f0ab405");
		expect([...vncKey("\x01\x80")]).toEqual([0x80, 0x01, 0, 0, 0, 0, 0, 0]);
		// Only the first 8 bytes count.
		const challenge = randomBytes(16);
		expect(vncAuthResponse("abcdefgh-ignored", challenge)).toEqual(vncAuthResponse("abcdefgh", challenge));
		expect(newVncPassword()).toMatch(/^[A-Za-z0-9_-]{8}$/);
		expect(newVncPassword()).not.toBe(newVncPassword());
	});
});

describe("client messages (parseClientMessages)", () => {
	it("view-only drops input, control forwards it; SetEncodings is cut to the allowed list; unknown types close", () => {
		const input = Buffer.from([...pointer(1, 2, 1), ...key(1, 0x61), ...cutText("hi"), ...fbRequest]);
		const view = parseClientMessages(input, false);
		expect(view.used).toBe(input.length);
		expect(view.messages.map((m) => m.kind)).toEqual(["drop", "drop", "drop", "forward"]);
		const control = parseClientMessages(input, true);
		expect(control.messages.map((m) => (m.kind === "forward" ? m.input : m.kind))).toEqual([true, true, true, false]);
		// Partial messages wait for more bytes.
		expect(parseClientMessages(Buffer.from(pointer(1, 2, 0).slice(0, 4)), true)).toEqual({ messages: [], used: 0 });
		expect(parseClientMessages(cutText("hello").subarray(0, 10), true)).toEqual({ messages: [], used: 0 });
		// Tight, Cursor, DesktopSize stay; ExtendedClipboard, Fence, ContinuousUpdates, ExtendedDesktopSize, QEMU key, xvp go.
		const enc = parseClientMessages(encodings([7, -239, -223, 0xc0a1e5ce | 0, -312, -313, -308, -258, -309, 16, 7]), false);
		const out = (enc.messages[0] as { bytes: Buffer }).bytes;
		expect(out.readUInt16BE(2)).toBe(4);
		expect([0, 1, 2, 3].map((i) => out.readInt32BE(4 + 4 * i))).toEqual([7, -239, -223, 16]);
		for (const type of [251, 250, 248, 150, 255, 7]) expect(parseClientMessages(Buffer.from([type, 0, 0, 0, 0, 0, 0, 0]), true).messages.at(-1)?.kind, String(type)).toBe("close");
		expect(parseClientMessages(Buffer.from([6, 0, 0, 0, 0x7f, 0xff, 0xff, 0xff]), true).messages[0]?.kind).toBe("close");
		expect(parseClientMessages(Buffer.from([2, 0, 0x10, 0]), true).messages[0]?.kind).toBe("close");
	});
});

describe("/ws/browser-vnc", { timeout: 30_000 }, () => {
	let app: App | undefined;
	let dir: string | undefined;
	let vnc: FakeVnc | undefined;
	const viewers: Viewer[] = [];

	afterEach(async () => {
		for (const v of viewers.splice(0)) v.close();
		await vnc?.close();
		vnc = undefined;
		await app?.close();
		app = undefined;
		if (dir !== undefined) await removeDir(dir);
		dir = undefined;
	});

	/** An app whose conversation 7 has a screen (the fake x11vnc), 8 a browser without one, the rest none. */
	async function setup(options: { password?: string } = {}) {
		dir = await tempDir("jeffi-vnc-");
		vnc = new FakeVnc(join(dir, "vnc.sock"), PASSWORD);
		await vnc.start();
		const { faux, setup: models } = fauxModels();
		app = await boot({ dataDir: dir, guard: createScriptedGuard(), faux: { faux, setup: models } });
		const target = new FakeTarget(vnc.path, options.password ?? PASSWORD);
		app.runtime.browser.vnc = (id: string) => (id === "7" ? target : id === "8" ? "no-screen" : "none");
		const cookie = await sessionCookie(app.url);
		const base = `${app.url.replace(/^http/, "ws")}/ws/browser-vnc`;
		const open = (query: string, opts: { cookie?: string; origin?: string | null; protocols?: string[] } = { cookie }) => {
			const v = new Viewer(`${base}?${query}`, opts);
			viewers.push(v);
			return v;
		};
		return { app, target, cookie, open, vnc };
	}

	it("view only (the default): Jeffi authenticates to x11vnc, the viewer gets None; input is dropped, requests pass", async () => {
		const { open, target, vnc } = await setup();
		const viewer = open("conversation=7");
		await viewer.opened;
		expect(await viewer.handshake()).toEqual({ width: 64, height: 48, name: "fake" });
		await waitFor(() => vnc.sessions.length === 1);
		expect(vnc.sessions[0]!.shared).toBe(1);
		viewer.send(encodings([7, 0xc0a1e5ce | 0, -239]));
		viewer.send(pointer(10, 10, 1));
		viewer.send(key(1, 0x61));
		viewer.send(cutText("secret paste"));
		viewer.send(fbRequest);
		await waitFor(() => vnc.sessions[0]!.received.length >= 12 + 10);
		await new Promise((r) => setTimeout(r, 200));
		const got = vnc.sessions[0]!.received;
		expect([...got]).toEqual([...encodings([7, -239]), ...fbRequest]);
		expect(target.controls).toBe(0);
		expect(target.touches).toBe(0);
		// Server to viewer: passed through unchanged.
		vnc.sessions[0]!.socket.write(Buffer.from([2, 0, 0, 0])); // a Bell and a padding-free marker
		expect([...(await viewer.read(4))]).toEqual([2, 0, 0, 0]);
	});

	it("control forwards the owner's input, counts as control while open, touches the idle timer", async () => {
		const { open, target, vnc } = await setup();
		const viewer = open("conversation=7&mode=control");
		await viewer.opened;
		await viewer.handshake();
		await waitFor(() => target.controls === 1);
		viewer.send(pointer(10, 10, 1));
		viewer.send(key(1, 0x61));
		viewer.send(cutText("paste"));
		await waitFor(() => vnc.sessions[0]?.received.length === 6 + 8 + 13);
		expect(target.touches).toBe(1);
		viewer.close();
		await waitFor(() => target.controls === 0);
	});

	it("switches view to control and back on the same socket without reconnecting", async () => {
		const { open, target, vnc } = await setup();
		const viewer = open("conversation=7&mode=view");
		await viewer.opened;
		await viewer.handshake();
		await waitFor(() => vnc.sessions.length === 1);
		// view: the owner is not in control, so input is dropped.
		expect(target.controls).toBe(0);
		viewer.send(pointer(10, 10, 1));
		viewer.send(key(1, 0x61));
		await new Promise((r) => setTimeout(r, 50));
		expect(vnc.sessions[0]!.received.length).toBe(0);
		// flip to control on the SAME socket: the owner now controls and input is forwarded.
		viewer.ws.send(JSON.stringify({ type: "mode", mode: "control" }));
		await waitFor(() => target.controls === 1);
		viewer.send(pointer(11, 11, 1));
		viewer.send(key(1, 0x62));
		await waitFor(() => vnc.sessions[0]!.received.length === 6 + 8);
		// flip back to view on the SAME socket: control is released, input is dropped again, socket stays open.
		viewer.ws.send(JSON.stringify({ type: "mode", mode: "view" }));
		await waitFor(() => target.controls === 0);
		viewer.send(pointer(12, 12, 1));
		viewer.send(key(1, 0x63));
		await new Promise((r) => setTimeout(r, 50));
		expect(vnc.sessions[0]!.received.length).toBe(6 + 8);
		expect(viewer.closed).toBeUndefined();
		// only a mode switch is a text frame after the handshake: anything else closes the socket.
		viewer.ws.send("hello");
		expect((await viewer.closedWith()).code).toBe(VNC_CLOSE.protocol);
	});

	it("works with a one-time ticket instead of the cookie (a gateway that drops cookies); a replay is refused", async () => {
		const { app, open, cookie } = await setup();
		const res = await fetch(`${app.url}/api/auth/ws-ticket`, { method: "POST", headers: { cookie, Origin: app.url, "Content-Type": "application/json" }, body: "{}" });
		const { ticket } = (await res.json()) as { ticket: string };
		const protocols = ["jeffi.v1", `jeffi.ticket.${ticket}`];
		const viewer = open("conversation=7", { protocols });
		await viewer.opened;
		expect(viewer.ws.protocol).toBe("jeffi.v1");
		await viewer.handshake();
		const replay = open("conversation=7", { protocols });
		expect((await replay.closedWith()).code).toBe(CLOSE_UNAUTHORIZED);
	});

	it("refuses another Origin, no session, a stale cookie; closes on logout", async () => {
		const { app, open, cookie } = await setup();
		const evil = open("conversation=7", { cookie, origin: "https://evil.example" });
		await evil.opened;
		expect(evil.status).toBe(403);
		const none = open("conversation=7", { cookie, origin: null });
		await none.opened;
		expect(none.status).toBe(403);
		expect((await open("conversation=7", {}).closedWith()).code).toBe(CLOSE_UNAUTHORIZED);
		expect((await open("conversation=7", { cookie: "jeffi_session=not-a-session" }).closedWith()).code).toBe(CLOSE_UNAUTHORIZED);
		const viewer = open("conversation=7");
		await viewer.opened;
		await viewer.handshake();
		await fetch(`${app.url}/api/auth/logout`, { method: "POST", headers: { cookie, Origin: app.url, "Content-Type": "application/json" }, body: "{}" });
		expect((await viewer.closedWith()).code).toBe(CLOSE_UNAUTHORIZED);
	});

	it("only a conversation with a running browser and a screen; view or control only; at most 4 viewers", async () => {
		const { open } = await setup();
		for (const query of ["conversation=99", "conversation=abc", "conversation=", "", "conversation=7%2F..%2F8"]) {
			expect((await open(query).closedWith()).code, query).toBe(VNC_CLOSE.noBrowser);
		}
		expect((await open("conversation=8").closedWith()).code).toBe(VNC_CLOSE.noScreen);
		expect((await open("conversation=7&mode=admin").closedWith()).code).toBe(VNC_CLOSE.protocol);
		const four = [0, 1, 2, 3].map(() => open("conversation=7"));
		await Promise.all(four.map((v) => v.opened));
		await Promise.all(four.map((v) => v.handshake()));
		expect((await open("conversation=7").closedWith()).code).toBe(VNC_CLOSE.busy);
	});

	it("the vault fence closes live views at once and refuses new ones while it is up", async () => {
		const { open, target, vnc } = await setup();
		const viewer = open("conversation=7&mode=control");
		await viewer.opened;
		await viewer.handshake();
		await waitFor(() => vnc.sessions.length === 1 && target.controls === 1);
		target.pause();
		expect((await viewer.closedWith()).code).toBe(VNC_CLOSE.paused);
		await waitFor(() => vnc.sessions[0]!.socket.destroyed || vnc.sessions[0]!.socket.readableEnded, 5_000, "the upstream connection to end");
		expect(target.controls).toBe(0);
		const later = open("conversation=7");
		expect((await later.closedWith()).code).toBe(VNC_CLOSE.paused);
		expect(vnc.sessions).toHaveLength(1);
	});

	it("the browser stopping closes the view; a wrong password or an unknown message closes it too", async () => {
		const { open, target } = await setup();
		const viewer = open("conversation=7");
		await viewer.opened;
		await viewer.handshake();
		for (const l of [...target.endListeners]) l();
		expect((await viewer.closedWith()).code).toBe(VNC_CLOSE.noBrowser);
		const odd = open("conversation=7&mode=control");
		await odd.opened;
		await odd.handshake();
		odd.send([251, 0, 0, 10, 0, 10, 0, 0]); // SetDesktopSize: would resize the agent's screen
		expect((await odd.closedWith()).code).toBe(VNC_CLOSE.protocol);
		target.password = "wrong-pw";
		expect((await open("conversation=7").closedWith()).code).toBe(VNC_CLOSE.upstream);
	});

	it("a viewer that leaves in the middle of the handshake ends the bridge at once, not after the handshake timeout", async () => {
		const { target } = await setup();
		const socket = Object.assign(new EventEmitter(), { bufferedAmount: 0, send: () => undefined, close: () => undefined });
		const done = bridgeVnc(socket as never, target, { control: false, timeoutMs: 30_000 });
		await new Promise((r) => setTimeout(r, 100));
		socket.emit("close");
		const outcome = await Promise.race([done.then(() => "ended"), new Promise((r) => setTimeout(() => r("hung"), 500))]);
		expect(outcome).toBe("ended");
	});

	it("connectVnc refuses a server that does not ask for a password", async () => {
		dir = await tempDir("jeffi-vnc-");
		const path = join(dir, "open.sock");
		const server = createServer((s) => {
			s.on("error", () => undefined);
			s.write("RFB 003.008\n");
			s.once("data", () => s.write(Buffer.from([1, 1])));
		});
		await new Promise<void>((r) => server.listen(path, r));
		await expect(connectVnc(path, PASSWORD, 2_000)).rejects.toThrow(/does not ask for a password/);
		await new Promise<void>((r) => server.close(() => r()));
	});
});
