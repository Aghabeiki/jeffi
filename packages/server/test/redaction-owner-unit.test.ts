/** One redaction owner (guard/redact.ts): the approval card, the chat history and the live prompts all go through it. */
import type { Json } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { CallIndex, entryToItem } from "../src/api/mapping.ts";
import { LivePrompts } from "../src/approvals/live.ts";
import { REDACTED, redactJson } from "../src/guard/redact.ts";
import type { Guard } from "../src/guard/types.ts";

const guard = { redact: (t: string) => t.replace("vault-secret", REDACTED) } as unknown as Guard;

describe("redactJson", () => {
	it("blanks credential-named keys, masks every string with the given function, drops undefined and caps the depth", () => {
		const out = redactJson({ password: "x", nested: { apiKey: "y", note: "has vault-secret" }, list: [{ token: "z" }], skip: undefined, n: 1 }, guard.redact);
		expect(out).toEqual({ password: REDACTED, nested: { apiKey: REDACTED, note: `has ${REDACTED}` }, list: [{ token: REDACTED }], n: 1 });
		let deep: Json = "leaf";
		for (let i = 0; i < 80; i++) deep = [deep];
		expect(JSON.stringify(redactJson(deep))).toContain(REDACTED);
	});
});

describe("tool calls shown to people", () => {
	it("a call with password \"x\" never shows x in the chat history", () => {
		const entry = { id: 5, kind: "pi.assistant", data: {}, model: [{ role: "assistant", model: "m", stopReason: "toolUse", content: [{ type: "toolCall", id: "c1", name: "http_request", arguments: { url: "https://a.example", password: "x" } }] }] };
		const item = entryToItem(entry as never, new CallIndex(), guard);
		expect(JSON.stringify(item)).not.toContain('"x"');
		expect(item).toMatchObject({ type: "assistant", toolCalls: [{ arguments: { password: REDACTED } }] });
	});

	it("an MCP result that needs a sign-in keeps authRequired for the chat's Sign in button", () => {
		const result = (mcp: Json) => ({ id: 6, kind: "pi.tool-result", data: {}, model: [{ role: "toolResult", toolCallId: "c2", toolName: "mcp__linear__list", isError: true, timestamp: 1, content: [{ type: "text", text: "sign in" }], details: { info: { mcp } } }] });
		const signedOut = entryToItem(result({ server: "linear", tool: "list", authRequired: true }) as never, new CallIndex(), guard);
		expect(signedOut).toMatchObject({ info: { mcp: { server: "linear", tool: "list", authRequired: true } } });
		const plain = entryToItem(result({ server: "linear", tool: "list" }) as never, new CallIndex(), guard);
		expect(plain).toMatchObject({ info: { mcp: { server: "linear", tool: "list" } } });
		expect(JSON.stringify(plain)).not.toContain("authRequired");
	});

	it("a live approval card redacts its arguments, verdict and the answer's note", async () => {
		const audit: { note?: string }[] = [];
		const live = new LivePrompts({ now: () => 1, ttlMs: () => 1000, redact: guard.redact, audit: (r) => audit.push(r as { note?: string }) });
		const pending = live.ask({ conversationId: "1", tool: "t", summary: "s", arguments: { password: "x", url: "u vault-secret" }, verdict: { action: "ask", class: "write", rule: "r", reason: "why vault-secret" } });
		const [card] = live.list();
		expect(JSON.stringify(card)).not.toMatch(/"x"|vault-secret/);
		live.answer(card!.id, "deny", "because vault-secret", undefined);
		await pending;
		expect(JSON.stringify(audit)).not.toContain("vault-secret");
	});
});
