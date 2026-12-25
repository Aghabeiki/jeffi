import { afterEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT_DISABLED } from "@jeffi/shared/protocol";
import { isIngressPage } from "../lib/base-url.ts";
import { fetchAuthStatePatiently, forgetIfNoUser, newPasswordProblem, noAnswerCard, onSignOut, signedOut } from "./auth.ts";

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

/** A server (or what stands in front of it) that answers each ask with the next status; the last one repeats. */
function answers(...statuses: number[]) {
	const ask = vi.fn(async () => {
		const status = statuses.length > 1 ? statuses.shift()! : statuses[0]!;
		if (status === 0) throw new TypeError("no answer");
		return new Response(JSON.stringify({ needsSetup: false, user: { username: "robin" } }), { status });
	});
	vi.stubGlobal("fetch", ask);
	return ask;
}

function fakePage(state: DocumentVisibilityState = "visible") {
	const listeners = new Set<() => void>();
	return {
		visibilityState: state,
		listeners,
		addEventListener: (_: string, fn: () => void) => void listeners.add(fn),
		removeEventListener: (_: string, fn: () => void) => void listeners.delete(fn),
		show() {
			this.visibilityState = "visible";
			for (const fn of [...listeners]) fn();
		},
	};
}

describe("the patient state check", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("sits out a refusal and a restart, outside Ingress too", async () => {
		vi.useFakeTimers();
		const ask = answers(401, 403, 0, 502, 504, 200);
		const result = fetchAuthStatePatiently(false, fakePage());
		await vi.advanceTimersByTimeAsync(11_000);
		expect(await result).toMatchObject({ ok: true });
		expect(ask).toHaveBeenCalledTimes(6);
	});

	it("gives up after about 10 s with growing waits, and asks no more", async () => {
		vi.useFakeTimers();
		const ask = answers(401);
		const result = fetchAuthStatePatiently(true, fakePage());
		await vi.advanceTimersByTimeAsync(499);
		expect(ask).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(ask).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(await result).toMatchObject({ ok: false, status: 401 });
		expect(ask).toHaveBeenCalledTimes(6);
	});

	it("takes Jeffi's word that the account is turned off: an answer, not a refusal to sit out", async () => {
		const ask = vi.fn(async () => new Response(JSON.stringify({ error: ACCOUNT_DISABLED }), { status: 403 }));
		vi.stubGlobal("fetch", ask);
		const result = await fetchAuthStatePatiently(true, fakePage());
		expect(result).toEqual({ ok: false, status: 403, error: ACCOUNT_DISABLED });
		expect(ask).toHaveBeenCalledTimes(1);
		expect(noAnswerCard({ status: 403, error: ACCOUNT_DISABLED }, true)).toEqual({ text: "This account is turned off. An admin can turn it on again.", reload: false });
	});

	it("another failure is waited out behind Ingress only", async () => {
		vi.useFakeTimers();
		const direct = answers(500, 200);
		expect(await fetchAuthStatePatiently(false, fakePage())).toMatchObject({ ok: false, status: 500 });
		expect(direct).toHaveBeenCalledTimes(1);
		answers(500, 200);
		const behind = fetchAuthStatePatiently(true, fakePage());
		await vi.advanceTimersByTimeAsync(500);
		expect(await behind).toMatchObject({ ok: true });
	});

	it("a hidden page asks nothing until it is shown", async () => {
		vi.useFakeTimers();
		const ask = answers(200);
		const page = fakePage("hidden");
		const result = fetchAuthStatePatiently(true, page);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(ask).not.toHaveBeenCalled();
		page.show();
		expect(await result).toMatchObject({ ok: true });
		expect(page.listeners.size).toBe(0);
	});
});

describe("the card when waiting did not help", () => {
	it("speaks of Home Assistant only behind Ingress, never of a status number", () => {
		expect(noAnswerCard({ status: 401, error: "" }, true)).toEqual({ text: "Home Assistant needs to sign you in again.", reload: true });
		expect(noAnswerCard({ status: 403, error: "" }, false)).toEqual({ text: "Something in front of Jeffi refused this page.", reload: true });
		for (const status of [0, 502, 503, 504]) expect(noAnswerCard({ status: status, error: "" }, true)).toEqual({ text: "Can't reach Jeffi. It may be restarting.", reload: false });
		expect(noAnswerCard({ status: 500, error: "" }, false)).toEqual({ text: "Jeffi could not answer.", reload: false });
	});

	it("knows an Ingress page by its address", () => {
		expect(isIngressPage({ pathname: "/api/hassio_ingress/tok/" })).toBe(true);
		expect(isIngressPage({ pathname: "/api/hassio_ingress/tok/index.html" })).toBe(true);
		expect(isIngressPage({ pathname: "/" })).toBe(false);
		expect(isIngressPage({ pathname: "/jeffi/" })).toBe(false);
	});
});
