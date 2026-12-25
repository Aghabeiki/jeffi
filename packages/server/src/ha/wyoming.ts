/**
 * The door for Home Assistant's Wyoming integration: the wire format and a TCP server. One request per connection:
 * `describe` (what Jeffi is), `ping`, or `transcript` (a sentence, answered by `turn`). An event is one JSON line,
 * `{"type", "data"?, "data_length"?}`, then `data_length` bytes of JSON that add to `data`.
 *
 * Only the one allowed peer is answered; any other address gets no byte. A connection holds at most 32 KB, has 10 s to
 * send its request and a few seconds to take its answer, and there are never more than 8. A sentence that is being
 * answered keeps its place until the turn has ended, also when its connection is gone.
 */
import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import { normalizeAddress } from "../auth/trust.ts";
import type { VoiceRequest } from "./voice.ts";

const REQUEST_MAX_BYTES = 32 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
/** How long a client may take the answer and close. */
const ANSWER_TIMEOUT_MS = 5_000;
/** How long a stopping server waits for that. */
const STOP_GRACE_MS = 300;
const CONNECTIONS_MAX = 8;
const ID_MAX = 200;

export interface WyomingOptions {
	/** The only address that is answered. */
	peer: string;
	/** Jeffi's version, as `describe` tells it. */
	version: string;
	/** The words to say back to a sentence. */
	turn(request: VoiceRequest): Promise<string>;
	/** What a sentence that still waits is told when the server stops. */
	restarting: string;
	/** Tests shorten them. */
	requestTimeoutMs?: number;
	answerTimeoutMs?: number;
}

type Data = Record<string, unknown>;
interface WireEvent {
	type: string;
	data: Data;
}
interface Connection {
	socket: Socket;
	/** A turn is running for it. */
	waiting: boolean;
	answered: boolean;
}

/** A request that cannot be served; the text goes back as an `error` event. */
class Refused extends Error {}

const isObject = (value: unknown): value is Data => typeof value === "object" && value !== null && !Array.isArray(value);

function parseObject(bytes: Buffer): Data {
	try {
		const value: unknown = JSON.parse(bytes.toString("utf8"));
		if (isObject(value)) return value;
	} catch {
		// Not JSON: refused below.
	}
	throw new Refused("an event is a JSON object");
}

/** Collects one event from the chunks of a connection, in a buffer that never grows. */
function eventReader(): (chunk: Buffer) => WireEvent | undefined {
	const buffer = Buffer.alloc(REQUEST_MAX_BYTES);
	let length = 0;
	let head: { event: WireEvent; start: number; end: number } | undefined;
	return (chunk) => {
		const from = length;
		length += chunk.copy(buffer, length);
		if (head === undefined) {
			const newline = buffer.subarray(0, length).indexOf("\n", from);
			if (newline < 0) {
				if (length === buffer.length) throw new Refused("the request is too long");
				return undefined;
			}
			const header = parseObject(buffer.subarray(0, newline));
			const size = header.data_length ?? 0;
			if (typeof header.type !== "string") throw new Refused("an event has a type");
			if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) throw new Refused("data_length is a count of bytes");
			if ((header.payload_length ?? 0) !== 0) throw new Refused("no event here has a payload");
			if (newline + 1 + size > buffer.length) throw new Refused("the request is too long");
			head = { event: { type: header.type, data: isObject(header.data) ? header.data : {} }, start: newline + 1, end: newline + 1 + size };
		}
		if (length < head.end) return undefined;
		const { event, start, end } = head;
		return end === start ? event : { type: event.type, data: { ...event.data, ...parseObject(buffer.subarray(start, end)) } };
	};
}

function encode(type: string, data: Data): Buffer {
	const body = Buffer.from(JSON.stringify(data));
	return Buffer.concat([Buffer.from(`${JSON.stringify({ type, data_length: body.length })}\n`), body]);
}

/** Every field the protocol's classes require. No model names a language, so Home Assistant takes all of them. */
function info(version: string): Data {
	return {
		handle: [
			{
				name: "Jeffi",
				attribution: { name: "Jeffi", url: "https://github.com/Aghabeiki/jeffi" },
				installed: true,
				description: "Jeffi, the AI agent for your home",
				version,
				models: [],
				supports_handled_streaming: false,
				supports_home_control: true,
			},
		],
	};
}

const optionalId = (value: unknown): string | undefined => (typeof value === "string" && value !== "" && value.length <= ID_MAX ? value : undefined);

export class WyomingServer {
	readonly #options: WyomingOptions;
	readonly #server: Server;
	readonly #connections = new Set<Connection>();

	constructor(options: WyomingOptions) {
		this.#options = options;
		this.#server = createServer((socket) => this.#accept(socket));
	}

	listen(port: number, host: string): Promise<AddressInfo> {
		return new Promise((resolve, reject) => {
			this.#server.once("error", reject);
			this.#server.listen(port, host, () => {
				this.#server.off("error", reject);
				this.#server.on("error", (error) => console.error("[voice] the listener:", error));
				resolve(this.#server.address() as AddressInfo);
			});
		});
	}

	/** Answers every sentence that still waits, then closes. */
	async close(): Promise<void> {
		const closed = new Promise<void>((resolve) => this.#server.close(() => resolve()));
		for (const connection of this.#connections) {
			if (connection.waiting) this.#answer(connection, "handled", { text: this.#options.restarting });
			else if (!connection.answered) connection.socket.destroy();
		}
		const force = setTimeout(() => {
			for (const connection of this.#connections) connection.socket.destroy();
		}, STOP_GRACE_MS);
		await closed;
		clearTimeout(force);
	}

	#accept(socket: Socket): void {
		socket.on("error", () => undefined);
		if (normalizeAddress(socket.remoteAddress) !== this.#options.peer || this.#connections.size >= CONNECTIONS_MAX) return void socket.destroy();
		const connection: Connection = { socket, waiting: false, answered: false };
		this.#connections.add(connection);
		const deadline = setTimeout(() => socket.destroy(), this.#options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
		let read: ((chunk: Buffer) => WireEvent | undefined) | undefined = eventReader();
		socket.on("data", (chunk: Buffer) => {
			if (read === undefined) return;
			try {
				const event = read(chunk);
				if (event === undefined) return;
				read = undefined;
				clearTimeout(deadline);
				this.#serve(connection, event);
			} catch (error) {
				read = undefined;
				clearTimeout(deadline);
				this.#answer(connection, "error", { text: error instanceof Refused ? error.message : "the request failed" });
			}
		});
		socket.once("close", () => {
			clearTimeout(deadline);
			if (!connection.waiting) this.#connections.delete(connection);
		});
	}

	#serve(connection: Connection, { type, data }: WireEvent): void {
		if (type === "describe") return this.#answer(connection, "info", info(this.#options.version));
		if (type === "ping") return this.#answer(connection, "pong", { text: typeof data.text === "string" ? data.text : null });
		if (type !== "transcript" || typeof data.text !== "string") throw new Refused("only describe, ping and a transcript with its text are answered");
		const context = isObject(data.context) ? data.context : {};
		const request = { text: data.text, conversationId: optionalId(context.conversation_id), satelliteId: optionalId(context.satellite_id), language: optionalId(data.language) };
		connection.waiting = true;
		const done = () => {
			connection.waiting = false;
			if (connection.socket.destroyed) this.#connections.delete(connection);
		};
		void this.#options.turn(request).then(
			(text) => {
				done();
				this.#answer(connection, "handled", { text });
			},
			() => {
				done();
				connection.socket.destroy();
			},
		);
	}

	/** The one answer of a connection; a later one (the turn's, after "restarting") is dropped. */
	#answer(connection: Connection, type: string, data: Data): void {
		const { socket } = connection;
		if (connection.answered || socket.destroyed) return;
		connection.answered = true;
		socket.end(encode(type, data));
		const linger = setTimeout(() => socket.destroy(), this.#options.answerTimeoutMs ?? ANSWER_TIMEOUT_MS);
		socket.once("close", () => clearTimeout(linger));
	}
}
