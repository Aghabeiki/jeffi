import { describe, expect, it } from "vitest";
import { forgetIfNoUser, newPasswordProblem, onSignOut, signedOut } from "./auth.ts";

describe("new password checks (Create admin, Settings → Account)", () => {
	it("needs 8 characters, at most 1024, typed the same twice", () => {
		expect(newPasswordProblem("short", "short")).toBe("At least 8 characters.");
		expect(newPasswordProblem("x".repeat(1025), "x".repeat(1025))).toBe("At most 1024 characters.");
		expect(newPasswordProblem("long enough", "long enougj")).toBe("The two passwords differ.");
		expect(newPasswordProblem("long enough", "long enough")).toBeUndefined();
	});
});

describe("signedOut (the sign-out hooks run on an expired session too)", () => {
	it("runs every registered per-person reset", () => {
		const calls: string[] = [];
		onSignOut(() => calls.push("history"));
		onSignOut(() => calls.push("undone"));
		signedOut();
		expect(calls).toEqual(["history", "undone"]);
	});

	it("the session check runs it whenever it finds no user, with or without a notice; never for a signed-in user or an unreachable server", () => {
		let n = 0;
		onSignOut(() => n++);
		const before = n;
		forgetIfNoUser({ ok: true, data: { needsSetup: false } });
		expect(n).toBe(before + 1);
		forgetIfNoUser({ ok: true, data: { needsSetup: true } });
		expect(n).toBe(before + 2);
		forgetIfNoUser({ ok: true, data: { needsSetup: false, user: { username: "robin" } } });
		forgetIfNoUser({ ok: false, status: 0, error: "Can't reach Jeffi" });
		expect(n).toBe(before + 2);
	});
});
