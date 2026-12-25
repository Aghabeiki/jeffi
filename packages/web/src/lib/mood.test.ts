import { describe, expect, it } from "vitest";
import { iconMood, type MoodInput, watchRun } from "./mood.ts";

const calm: MoodInput = { status: "idle", compacting: false, asked: false, long: false, ended: false };
const mood = (patch: Partial<MoodInput>) => iconMood({ ...calm, ...patch });

describe("the icon's mood", () => {
	it("follows what the chat is doing", () => {
		expect(mood({})).toBe("idle");
		expect(mood({ status: "running" })).toBe("working");
		expect(mood({ status: "running", long: true })).toBe("long");
		expect(mood({ compacting: true })).toBe("working");
		expect(mood({ status: "failed" })).toBe("failed");
		expect(mood({ ended: true })).toBe("done");
	});

	it("asks for the person's yes above everything, and only for theirs", () => {
		expect(mood({ status: "waiting_approval", asked: true, long: true })).toBe("waiting");
		expect(mood({ status: "waiting_approval" })).toBe("working");
	});

	it("a new run or a failure wins over a tick still showing", () => {
		expect(mood({ status: "running", ended: true })).toBe("working");
		expect(mood({ status: "failed", ended: true })).toBe("failed");
	});
});

describe("a run that ends in front of the person", () => {
	const chat = (status: "idle" | "running" | "waiting_approval" | "failed", id = "a", cut = false) => ({ id, loaded: true, status, cut });

	it("counts once, after it was seen going", () => {
		const going = watchRun(undefined, chat("running"), true);
		expect(going).toEqual({ watched: "a", ended: false });
		const over = watchRun(going.watched, chat("idle"), true);
		expect(over).toEqual({ watched: undefined, ended: true });
		expect(watchRun(over.watched, chat("idle"), true).ended).toBe(false);
		expect(watchRun("a", chat("waiting_approval"), true).watched).toBe("a");
	});

	it("does not count a chat that was already idle, another chat, a stopped or a failed run", () => {
		expect(watchRun(undefined, chat("idle"), true).ended).toBe(false);
		expect(watchRun("a", chat("idle", "b"), true).ended).toBe(false);
		expect(watchRun("a", chat("idle", "a", true), true).ended).toBe(false);
		expect(watchRun("a", chat("failed"), true).ended).toBe(false);
	});

	it("is forgotten while the page is hidden or the chat is loading", () => {
		expect(watchRun("a", chat("running"), false).watched).toBeUndefined();
		expect(watchRun("a", { ...chat("idle", "b"), loaded: false }, true).watched).toBeUndefined();
		expect(watchRun("a", undefined, true).watched).toBeUndefined();
	});
});
