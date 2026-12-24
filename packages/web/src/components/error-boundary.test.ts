import { expect, it } from "vitest";
import { afterReload } from "./ErrorBoundary.tsx";

const crashed = { caught: { message: "m", stack: "", componentStack: "" }, attempt: 2, resetKey: "chat-a" };

it("a reload remounts the chat whose Reload was clicked", () => {
	expect(afterReload(crashed, "chat-a")).toEqual({ caught: null, attempt: 3, resetKey: "chat-a" });
});

it("a reload that finishes after the reader opened another chat leaves that chat alone", () => {
	expect(afterReload({ ...crashed, caught: null, resetKey: "chat-b" }, "chat-a")).toBeNull();
});
