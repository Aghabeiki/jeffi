/** The other end of a Wyoming connection, writing and reading as the Python library Home Assistant uses does. */
import { connect, type Socket } from "node:net";

/** `json.dumps` puts a space after every comma and colon. */
function dumps(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(dumps).join(", ")}]`;
	if (value !== null && typeof value === "object") {
		return `{${Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => `${JSON.stringify(k)}: ${dumps(v)}`).join(", ")}}`;
	}
	return JSON.stringify(value);
}

/** An event as it goes on the wire: the header line, then the data. */
export function wire(type: string, data?: Record<string, unknown>): Buffer {
	const body = data === undefined || Object.keys(data).length === 0 ? Buffer.alloc(0) : Buffer.from(dumps(data));
	return Buffer.concat([Buffer.from(`${dumps({ type, version: "1.8.0", ...(body.length === 0 ? {} : { data_length: body.length }) })}\n`), body]);
}

export interface Reply {
	type: string;
	data: Record<string, unknown>;
}

/** Everything the server sends until it closes, as one event (undefined when it sends no byte). */
export function replyOf(socket: Socket): Promise<Reply | undefined> {
	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		socket.on("data", (chunk: Buffer) => chunks.push(chunk));
		socket.on("error", () => undefined);
		socket.on("close", () => {
			const all = Buffer.concat(chunks);
			if (all.length === 0) return resolve(undefined);
			const newline = all.indexOf("\n");
			const header = JSON.parse(all.subarray(0, newline).toString("utf8")) as { type: string; data?: object; data_length?: number };
			const rest = all.subarray(newline + 1);
			if (rest.length !== (header.data_length ?? 0)) throw new Error(`${rest.length} bytes after the header`);
			resolve({ type: header.type, data: { ...header.data, ...(rest.length === 0 ? {} : (JSON.parse(rest.toString("utf8")) as object)) } });
		});
	});
}

/** A new connection; resolves once it is open. */
export function open(port: number): Promise<Socket> {
	return new Promise((resolve, reject) => {
		const socket = connect({ port, host: "127.0.0.1" }, () => resolve(socket));
		socket.once("error", reject);
	});
}

/** One request on its own connection and its answer. */
export async function ask(port: number, type: string, data?: Record<string, unknown>): Promise<Reply | undefined> {
	const socket = await open(port);
	const reply = replyOf(socket);
	socket.write(wire(type, data));
	return reply;
}
