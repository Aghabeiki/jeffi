/** The JSON body the Home Assistant integration sends: read once, never past its limit, and a 413 closes the connection. */
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { readJsonBody } from "../src/ha/integration.ts";

/** A request as a stream the test feeds, and a response that records what was sent. */
function exchange(headers: Record<string, string> = {}) {
	const req = Object.assign(new PassThrough(), { headers }) as unknown as IncomingMessage & PassThrough;
	let destroyed = 0;
	req.destroy = () => (destroyed++, req) as never;
	const sent: { status?: number; headers: Record<string, string>; body?: string } = { headers: {} };
	const res = Object.assign(new EventEmitter(), {
		setHeader: (name: string, value: string) => void (sent.headers[name] = value),
		writeHead: (status: number, more: Record<string, string>) => void ((sent.status = status), Object.assign(sent.headers, more)),
		end: (body: string) => void ((sent.body = body), queueMicrotask(() => res.emit("close"))),
	}) as unknown as ServerResponse;
	return { req, res, sent, destroyed: () => destroyed };
}

describe("readJsonBody", () => {
	it("returns the parsed body", async () => {
		const { req, res } = exchange();
		const body = readJsonBody(req, res, 100);
		req.end('{"a":1}');
		expect(await body).toEqual({ a: 1 });
	});

	it("throws a SyntaxError for text that is not JSON", async () => {
		const { req, res } = exchange();
		const body = readJsonBody(req, res, 100);
		req.end("nope");
		await expect(body).rejects.toBeInstanceOf(SyntaxError);
	});

	it("refuses a declared size over the limit with a 413 and closes the connection, without reading it", async () => {
		const { req, res, sent, destroyed } = exchange({ "content-length": "5000" });
		expect(await readJsonBody(req, res, 100)).toBeUndefined();
		expect(sent.status).toBe(413);
		expect(sent.headers.Connection).toBe("close");
		expect(JSON.parse(sent.body!)).toEqual({ error: "body larger than 100 bytes" });
		await Promise.resolve();
		expect(destroyed()).toBeGreaterThan(0);
		expect(req.isPaused()).toBe(true);
	});

	it("stops reading a stream that grows past the limit, answers 413 once and closes after it", async () => {
		const { req, res, sent, destroyed } = exchange();
		const body = readJsonBody(req, res, 10);
		req.write("x".repeat(6));
		req.write("x".repeat(6));
		expect(await body).toBeUndefined();
		expect(sent.status).toBe(413);
		expect(req.listenerCount("data")).toBe(0);
		await Promise.resolve();
		expect(destroyed()).toBeGreaterThan(0);
	});
});
