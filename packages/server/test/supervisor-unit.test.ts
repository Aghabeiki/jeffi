/** The Supervisor's own API (src/ha/supervisor.ts), against a stand-in `fetch`. */
import { describe, expect, it } from "vitest";
import { Supervisor } from "../src/ha/supervisor.ts";

/** Each request takes the next answer; `null` never answers (until the caller gives up). */
function standIn(...answers: ({ status?: number; body: string } | null)[]) {
	const asked: unknown[][] = [];
	const fetch = (async (url: string, init: RequestInit = {}) => {
		const { signal, ...rest } = init;
		asked.push([url, rest]);
		const answer = answers.length > 1 ? answers.shift() : answers[0];
		if (answer) return new Response(answer.body, { status: answer.status ?? 200 });
		return await new Promise<Response>((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason as Error)));
	}) as typeof globalThis.fetch;
	return { asked, supervisor: new Supervisor({ token: "sv-token", fetch, timeoutMs: 20 }) };
}

const info = (slug: unknown) => ({ body: JSON.stringify({ result: "ok", data: { slug } }) });
const auth = { Authorization: "Bearer sv-token" };

describe("the app's own slug", () => {
	it("is asked once, with the token", async () => {
		const s = standIn(info("a1b2c3d4_jeffi"));
		expect(await s.supervisor.ownSlug()).toBe("a1b2c3d4_jeffi");
		expect(await s.supervisor.ownSlug()).toBe("a1b2c3d4_jeffi");
		expect(s.asked).toEqual([["http://supervisor/addons/self/info", { headers: auth }]]);
	});

	it("stays unknown, and is asked again, while the answer is not a slug", async () => {
		const s = standIn({ status: 500, body: "{}" }, { status: 403, body: JSON.stringify({ data: { slug: "not_this" } }) }, { body: "<html>" }, { body: "null" }, info("../config"), info(7), null, info("local_jeffi"));
		for (let i = 0; i < 7; i++) expect(await s.supervisor.ownSlug()).toBeUndefined();
		expect(await s.supervisor.ownSlug()).toBe("local_jeffi");
		expect(s.asked).toHaveLength(8);
	});
});

describe("a restart", () => {
	it("is asked of the Supervisor, which says whether it will", async () => {
		const s = standIn({ body: "{}" }, { status: 403, body: "{}" });
		expect((await s.supervisor.restart()).ok).toBe(true);
		expect(await s.supervisor.restart()).toMatchObject({ ok: false, status: 403 });
		expect(s.asked[0]).toEqual(["http://supervisor/addons/self/restart", { method: "POST", headers: auth }]);
	});
});
