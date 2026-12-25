/** The Wyoming listener (src/ha/wyoming.ts): the wire format, its limits and who is answered. Loopback only. */
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import type { VoiceRequest } from "../src/ha/voice.ts";
import { type WyomingOptions, WyomingServer } from "../src/ha/wyoming.ts";
import { ask, open, replyOf, wire } from "./wyoming-client.ts";

const servers: WyomingServer[] = [];
afterEach(async () => {
	for (const server of servers.splice(0)) await server.close();
});

async function start(over: Partial<WyomingOptions> = {}) {
	const heard: VoiceRequest[] = [];
	const answers: ((text: string) => void)[] = [];
	let held = false;
	const server = new WyomingServer({
		peer: "127.0.0.1",
		version: "9.9.9",
		restarting: "Jeffi is restarting.",
		turn: (request) => {
			heard.push(request);
			return held ? new Promise<string>((resolve) => answers.push(resolve)) : Promise.resolve(`You said ${request.text}`);
		},
		...over,
	});
	servers.push(server);
	const { port } = await server.listen(0, "127.0.0.1");
	const send = async (...parts: (string | Buffer)[]) => {
		const socket = await open(port);
		const reply = replyOf(socket);
		for (const part of parts) {
			socket.write(part);
			await sleep(1);
		}
		return reply;
	};
	return { server, port, heard, answers, send, hold: () => void (held = true) };
}

const transcript = wire("transcript", { text: "light on", context: { conversation_id: "c1", satellite_id: "assist_satellite.kitchen", device_id: "d1" }, language: "en" });
const handled = (text: string) => ({ type: "handled", data: { text } });

describe("what is answered", () => {
	it("tells what Jeffi is, with every field the protocol requires and no model language", async () => {
		const { port } = await start();
		const reply = await ask(port, "describe");
		expect(reply?.type).toBe("info");
		const programs = reply!.data.handle as Record<string, unknown>[];
		expect(programs).toHaveLength(1);
		// Artifact: name, attribution (name, url), installed, description, version; HandleProgram: models.
		expect(programs[0]).toEqual({
			name: "Jeffi",
			attribution: { name: "Jeffi", url: expect.stringMatching(/^https:\/\//) },
			installed: true,
			description: expect.any(String),
			version: "9.9.9",
			models: [],
			supports_handled_streaming: false,
			supports_home_control: true,
		});
	});

	it("answers a ping with its text, and a sentence with the turn's words", async () => {
		const { port, heard } = await start();
		expect(await ask(port, "ping", { text: "hi" })).toEqual({ type: "pong", data: { text: "hi" } });
		expect(await ask(port, "ping")).toEqual({ type: "pong", data: { text: null } });
		const socket = await open(port);
		const reply = replyOf(socket);
		socket.write(transcript);
		expect(await reply).toEqual(handled("You said light on"));
		expect(heard).toEqual([{ text: "light on", conversationId: "c1", satelliteId: "assist_satellite.kitchen", language: "en" }]);
	});

	it("reads a request that comes byte by byte, one with its data in the header, and only the first of two", async () => {
		const { send, heard } = await start();
		const bytes = [...transcript].map((byte) => Buffer.from([byte]));
		expect(await send(...bytes)).toEqual(handled("You said light on"));
		expect(await send('{"type":"transcript","data":{"text":"inline"}}\n')).toEqual(handled("You said inline"));
		expect(await send(Buffer.concat([wire("transcript", { text: "first" }), wire("transcript", { text: "second" })]))).toEqual(handled("You said first"));
		expect(heard.map((r) => r.text)).toEqual(["light on", "inline", "first"]);
	});

	it.each([
		["no JSON", "hello\n"],
		["no object", "[1]\n"],
		["no type", "{}\n"],
		["a negative length", '{"type":"ping","data_length":-1}\n'],
		["a length that is no number", '{"type":"ping","data_length":"4"}\n'],
		["a huge length", '{"type":"ping","data_length":1000000000}\n'],
		["a payload", '{"type":"ping","payload_length":5}\n'],
		["data that is no JSON", '{"type":"ping","data_length":2}\nxx'],
		["no newline", "x".repeat(40_000)],
		["a line over 32 KB", `{"type":"ping","data":{"text":"${"x".repeat(33_000)}"}}\n`],
		["another event", wire("audio-start", { rate: 16000 })],
		["a sentence without text", wire("transcript", {})],
	])("answers %s with an error and closes", async (_name, request) => {
		const { send, heard } = await start();
		expect((await send(request))?.type).toBe("error");
		expect(heard).toHaveLength(0);
	});
});

describe("limits", () => {
	it("sends no byte to another address", async () => {
		const { port, heard } = await start({ peer: "172.30.32.1" });
		expect(await ask(port, "describe")).toBeUndefined();
		expect(heard).toHaveLength(0);
	});

	it("closes a connection that does not send its request in time", async () => {
		const { send } = await start({ requestTimeoutMs: 30 });
		expect(await send('{"type":"ping"')).toBeUndefined();
	});

	it("closes a connection whose client neither reads nor closes", async () => {
		const { port } = await start({ answerTimeoutMs: 30 });
		const socket = await open(port);
		socket.allowHalfOpen = true;
		socket.on("error", () => undefined);
		socket.pause();
		socket.write(wire("ping"));
		await sleep(100);
		socket.resume();
		await new Promise((resolve) => socket.once("end", resolve));
		socket.destroy();
	});

	it("holds 8 connections and closes more, also while a sentence of a gone client is still answered", async () => {
		const s = await start();
		s.hold();
		const sockets = await Promise.all(Array.from({ length: 8 }, () => open(s.port)));
		for (const socket of sockets) socket.write(transcript);
		while (s.answers.length < 8) await sleep(2);
		expect(await ask(s.port, "ping")).toBeUndefined();
		for (const socket of sockets) socket.destroy();
		await sleep(20);
		expect(await ask(s.port, "ping")).toBeUndefined();
		s.answers[0]!("late");
		await sleep(5);
		expect((await ask(s.port, "ping"))?.type).toBe("pong");
		for (const answer of s.answers.slice(1)) answer("late");
	});

	it("tells what still waits that it restarts, when it stops", async () => {
		const s = await start();
		s.hold();
		const socket = await open(s.port);
		const reply = replyOf(socket);
		socket.write(transcript);
		const idle = await open(s.port);
		const nothing = replyOf(idle);
		while (s.answers.length < 1) await sleep(2);
		await s.server.close();
		servers.length = 0;
		expect(await reply).toEqual(handled("Jeffi is restarting."));
		expect(await nothing).toBeUndefined();
		s.answers[0]!("too late");
	});
});
