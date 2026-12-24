import { describe, expect, it } from "vitest";
import { authorsFor, CallIndex, entryToItem, USER_ENTRY_KIND } from "../src/api/mapping.ts";
import type { EntryRecord } from "@earendil-works/pi-durable";

const guard = { redact: (t: string) => t } as never;
const userEntry = (data: Record<string, unknown>, text = "lights off"): EntryRecord => ({ id: 7, kind: USER_ENTRY_KIND, data, model: [{ role: "user", content: text, timestamp: 5 }] }) as unknown as EntryRecord;
const people = new Map([[1, { username: "alex", displayName: "Alex" }], [2, { username: "ben", displayName: "" }]]);
const auth = { actorById: (id: number) => people.get(id) };

describe("a household message carries its author", () => {
	it("a household chat's message has the sender's display name, the username when there is none, and \"former member\" once the account is gone", () => {
		const authors = authorsFor({ visibility: "household" }, auth);
		const of = (userId: number) => entryToItem(userEntry({ source: "owner", userId }), new CallIndex(), guard, authors);
		expect(of(1)).toMatchObject({ type: "user", text: "lights off", author: { userId: 1, name: "Alex" } });
		expect(of(2)).toMatchObject({ author: { userId: 2, name: "ben" } });
		expect(of(99)).toMatchObject({ author: { userId: 99, name: "former member" } });
	});

	it("a private chat, and a message from Assist or a sub-agent, has none", () => {
		expect(authorsFor({ visibility: "private" }, auth)).toBeUndefined();
		expect(authorsFor(undefined, auth)).toBeUndefined();
		expect(entryToItem(userEntry({ source: "owner", userId: 1 }), new CallIndex(), guard, authorsFor({ visibility: "private" }, auth))).not.toHaveProperty("author");
		for (const source of ["assist", "subagent:3"]) {
			expect(entryToItem(userEntry({ source, userId: 1 }), new CallIndex(), guard, authorsFor({ visibility: "household" }, auth)), source).not.toHaveProperty("author");
		}
	});
});
