/** The host pool's program path over an SSH connection: output is decoded as a stream, per pipe, and flushed at the end. */
import { describe, expect, it } from "vitest";
import type { Connection } from "@earendil-works/pi-env";
import { HostPool, type Slot } from "../src/hosts/pool.ts";

type Event = { stream: "stdout" | "stderr"; bytes: number[] };
type EventSink = (json: Record<string, unknown>, payload: Uint8Array) => void;

/** A connection whose daemon answers `process` with the given output events, then exits 0; no process, no timers. */
function fakeConnection(events: readonly Event[]): Connection {
	return {
		info: async () => ({ features: ["process"] }),
		request: async (_op: string, _json: unknown, options: { onStart?: (id: number, session: number) => void; onEvent?: EventSink }) => {
			await Promise.resolve(); // the real daemon answers after the request is sent
			options.onStart?.(1, 1);
			options.onEvent?.({ kind: "started", pid: 7 }, new Uint8Array());
			for (const event of events) options.onEvent?.({ kind: "output", stream: event.stream }, Uint8Array.from(event.bytes));
			return { json: { exitCode: 0 } };
		},
	} as unknown as Connection;
}

const run = async (events: readonly Event[]): Promise<string[]> => {
	const pool = new HostPool({} as never);
	const slot = { config: { name: "lab" }, connection: fakeConnection(events) } as unknown as Slot;
	const chunks: string[] = [];
	const process = await pool.process(slot, "observer", ["true"], (text) => chunks.push(text));
	await process.exited;
	return chunks;
};

// "é" is 0xC3 0xA9; "€" is 0xE2 0x82 0xAC.
describe("HostPool.process over a connection", () => {
	it("decodes stdout and stderr as separate streams, so a character split across two chunks arrives whole", async () => {
		const chunks = await run([
			{ stream: "stdout", bytes: [0xc3] },
			{ stream: "stderr", bytes: [0xe2, 0x82] },
			{ stream: "stdout", bytes: [0xa9] },
			{ stream: "stderr", bytes: [0xac] },
		]);
		expect(chunks.join("")).toBe("é€");
		expect(chunks.join("")).not.toContain("�");
	});

	it("flushes both decoders when the program ends inside a character", async () => {
		const chunks = await run([
			{ stream: "stdout", bytes: [0x61, 0xc3] },
			{ stream: "stderr", bytes: [0x62, 0xe2, 0x82] },
		]);
		expect(chunks.join("")).toBe("ab��");
	});
});
