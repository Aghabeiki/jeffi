/** `Closers` (src/harness/closers.ts): last added is closed first, one failing closer skips none, unwind runs once (pure, no I/O). */
import { describe, expect, it } from "vitest";
import { Closers } from "../src/harness/closers.ts";

describe("Closers", () => {
	it("closes in reverse order, awaiting async closers, and returns the value it was given", async () => {
		const closers = new Closers();
		const order: string[] = [];
		expect(closers.add("a", (v) => order.push(v))).toBe("a");
		closers.add("b", async (v) => {
			await Promise.resolve();
			order.push(v);
		});
		closers.add("c", (v) => order.push(v));
		await closers.unwind();
		expect(order).toEqual(["c", "b", "a"]);
	});

	it("keeps going when a closer throws or rejects", async () => {
		const closers = new Closers();
		const order: string[] = [];
		closers.add(1, () => order.push("first"));
		closers.add(2, () => {
			throw new Error("sync");
		});
		closers.add(3, async () => {
			throw new Error("async");
		});
		closers.add(4, () => order.push("last"));
		await expect(closers.unwind()).resolves.toBeUndefined();
		expect(order).toEqual(["last", "first"]);
	});

	it("runs each closer once even if unwound twice", async () => {
		const closers = new Closers();
		let n = 0;
		closers.add(0, () => n++);
		await closers.unwind();
		await closers.unwind();
		expect(n).toBe(1);
	});
});
