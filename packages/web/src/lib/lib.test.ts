import type { ApprovalRequest, Item, Live } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { emptyLive } from "../state/conv-state.ts";
import { parseAnsi } from "./ansi.ts";

/** The text of `parseAnsi`, every escape sequence and control char removed. */
const stripAnsi = (text: string): string => parseAnsi(text).map((line) => line.map((s) => s.text).join("")).join("\n");
import { appPath, appWsUrl, basePrefix } from "./base-url.ts";
import { diffStats, parseUnifiedDiff } from "./diff.ts";
import { costOutsideModels, countLines, formatCost, formatCountdown, formatDuration, formatTokens, grantEndsText, grantOfferText } from "./format.ts";
import { InputHistory } from "./history.ts";
import { SLASH_COMMANDS, isKnownSlash, parseSlash, slashCommandsFor, slashMatches } from "./slash.ts";
import { toolLabel, toolSummary } from "./tools.ts";
import { buildRows } from "./transcript.ts";

describe("ansi", () => {
	it("turns SGR codes into styled spans", () => {
		const [line] = parseAnsi("\u001b[1;31mERR\u001b[0m ok \u001b[32mgreen\u001b[39m");
		expect(line).toEqual([
			{ text: "ERR", style: { bold: true, fg: "var(--ansi-red)" } },
			{ text: " ok " },
			{ text: "green", style: { fg: "var(--ansi-green)" } },
		]);
	});

	it("supports 256 and truecolour, clamped", () => {
		const [line] = parseAnsi("\u001b[38;5;196mA\u001b[48;2;10;20;999mB");
		expect(line?.[0]?.style?.fg).toBe("rgb(255,0,0)");
		expect(line?.[1]?.style?.bg).toBe("rgb(10,20,255)");
	});

	it("strips cursor moves, OSC titles/hyperlinks and other controls", () => {
		const s = "\u001b]0;title\u0007a\u001b[2K\u001b[1Gb\u001b]8;;http://x\u001b\\link\u001b]8;;\u001b\\\u0007c\u0000";
		expect(stripAnsi(s)).toBe("ablinkc");
	});

	it("treats a lone CR as a line overwrite and CRLF as a newline", () => {
		expect(stripAnsi("10%\r50%\r100%\ndone\r\nnext")).toBe("100%\ndone\nnext");
	});

	it("never produces markup: angle brackets stay text", () => {
		expect(stripAnsi("<img src=x onerror=alert(1)>")).toBe("<img src=x onerror=alert(1)>");
	});
});

describe("diff", () => {
	const d = [
		"--- a/etc/nginx/nginx.conf",
		"+++ b/etc/nginx/nginx.conf",
		"@@ -10,3 +10,4 @@ http {",
		"     sendfile on;",
		"-    keepalive_timeout 65;",
		"+    keepalive_timeout 30;",
		"+    client_max_body_size 20m;",
		"     gzip on;",
		"--- a/b.txt",
		"+++ b/b.txt",
		"@@ -1 +1 @@",
		"--- old dashes",
		"+new",
		"\\ No newline at end of file",
	].join("\n");

	it("parses files, hunks and line numbers", () => {
		const files = parseUnifiedDiff(d);
		expect(files).toHaveLength(2);
		const f = files[0]!;
		expect(f.oldPath).toBe("etc/nginx/nginx.conf");
		expect(f.hunks[0]?.section).toBe("http {");
		expect(f.hunks[0]?.lines.map((l) => [l.kind, l.oldNo, l.newNo])).toEqual([
			["ctx", 10, 10],
			["del", 11, undefined],
			["add", undefined, 11],
			["add", undefined, 12],
			["ctx", 12, 13],
		]);
		expect(diffStats(files)).toEqual({ added: 3, removed: 2 });
	});

	it("a removed line starting with dashes is not taken for a file header", () => {
		const f = parseUnifiedDiff(d)[1]!;
		expect(f.hunks[0]?.lines[0]).toMatchObject({ kind: "del", text: "-- old dashes" });
		expect(f.hunks[0]?.lines[2]?.kind).toBe("note");
	});

	it("handles new files", () => {
		const f = parseUnifiedDiff("--- /dev/null\n+++ b/new.sh\n@@ -0,0 +1,2 @@\n+#!/bin/sh\n+echo hi\n")[0]!;
		expect(f.oldPath).toBeUndefined();
		expect(f.newPath).toBe("new.sh");
		expect(f.added).toBe(2);
	});
});

describe("format", () => {
	it("formats numbers for people", () => {
		expect(formatDuration(450)).toBe("450ms");
		expect(formatDuration(63_000)).toBe("1m 03s");
		expect(formatTokens(1234)).toBe("1.2k");
		expect(formatTokens(123_456)).toBe("123k");
		expect(formatCost(0.004)).toBe("$0.004");
		expect(formatCost(1.5)).toBe("$1.50");
		expect(formatCountdown(29 * 60_000 + 5000)).toBe("29:05");
		expect(formatCountdown(0)).toBe("expired");
	});

	it("states both limits of a standing approval, and which one ends it", () => {
		expect(grantOfferText({ minutes: 60, idleMinutes: 15, scope: "timed" })).toBe("for up to 60 min (ends after 15 min idle)");
		expect(grantOfferText({ minutes: 30, idleMinutes: 30, scope: "timed" })).toBe("for 30 min");
		expect(grantOfferText({ minutes: 60, scope: "timed" })).toBe("for 60 min");
		expect(grantOfferText({ minutes: 60, idleMinutes: 15, scope: "run" })).toBe("for the rest of this run");
		const min = 60_000;
		// Just given: the idle limit (15 min) is nearer than the time limit (60 min).
		expect(grantEndsText({ expiresAt: 15 * min, limitAt: 60 * min, idleMinutes: 15 }, 0)).toBe("ends in 15:00 if idle (idle limit 15 min; time limit in 1h 00m)");
		// Near the end: the time limit is nearer.
		expect(grantEndsText({ expiresAt: 60 * min, limitAt: 60 * min, idleMinutes: 15 }, 55 * min)).toBe("ends in 5:00 (time limit; idle limit 15 min)");
		expect(grantEndsText({ expiresAt: 90_000 }, 0)).toBe("ends in 1:30");
		expect(countLines("a\nb\n")).toBe(2);
		expect(countLines("")).toBe(0);
	});
});

describe("tools", () => {
	it("labels and summarises calls", () => {
		expect(toolLabel("bash")).toBe("Bash");
		expect(toolLabel("web_search")).toBe("Search");
		expect(toolLabel("custom_tool")).toBe("CustomTool");
		expect(toolSummary("bash", { host: "web-1", command: "systemctl status nginx" })).toBe("systemctl status nginx");
		expect(toolSummary("edit", { host: "web-1", path: "/etc/x" })).toBe("/etc/x");
		// A drawing's card names it; the row above does not repeat it.
		expect(toolSummary("show", { title: "Disk use", alt: "a chart" })).toBe("");
		expect(toolSummary("other", { host: "h", n: 1 })).toBe('{"n":1}');
	});
});

describe("slash", () => {
	it("parses and matches commands", () => {
		expect(parseSlash("/compact keep nginx")).toEqual({ name: "compact", rest: "keep nginx" });
		expect(parseSlash("not a command")).toBeNull();
		expect(slashMatches("/").length).toBe(SLASH_COMMANDS.length);
		expect(slashMatches("/vau").map((c) => c.name)).toEqual(["vault"]);
		expect(slashMatches("/re").map((c) => c.name)).toEqual(["reset"]);
		expect(slashMatches("/reset now")).toEqual([]);
	});

	it("gives members only /new, /approvals and /help", () => {
		const member = slashCommandsFor(false);
		expect(member.map((c) => c.name)).toEqual(["new", "approvals", "help"]);
		expect(slashCommandsFor(true, true)).toBe(SLASH_COMMANDS);
		expect(slashCommandsFor(true).some((c) => c.name === "fold")).toBe(false);
		expect(slashMatches("/", member)).toHaveLength(3);
		expect(slashMatches("/vau", member)).toEqual([]);
		for (const n of ["hosts", "vault", "model", "tour"]) expect(isKnownSlash(n, member)).toBe(false);
	});
});

describe("history", () => {
	it("browses like a shell and restores the draft", () => {
		const h = new InputHistory(["a", "b"]);
		expect(h.prev("draft")).toBe("b");
		expect(h.prev("b")).toBe("a");
		expect(h.prev("a")).toBeNull();
		expect(h.next()).toBe("b");
		expect(h.next()).toBe("draft");
		expect(h.next()).toBeNull();
		h.push("b");
		expect(h.all).toEqual(["a", "b"]);
		h.push("c");
		expect(h.all).toEqual(["a", "b", "c"]);
	});
});

describe("transcript rows", () => {
	const call = (callId: string) => ({ callId, name: "bash", arguments: { host: "web-1", command: `cmd ${callId}` } });
	const items: Item[] = [
		{ type: "user", id: "1", at: 1, text: "check", source: "owner" },
		{ type: "assistant", id: "2", at: 2, text: "Looking.", toolCalls: [call("a"), call("b")] },
		{ type: "tool_result", id: "3", at: 3, callId: "a", name: "bash", arguments: call("a").arguments, host: "web-1", output: "ok", isError: false },
	];

	it("renders each call once with committed > live > streaming precedence", () => {
		const live: Live = {
			...emptyLive(),
			status: "running",
			streaming: { text: "", toolCalls: [call("a"), call("b"), call("c")] },
			tools: [
				{ ...call("a"), state: "running", output: "stale", startedAt: 1 },
				{ ...call("b"), state: "running", output: "partial", startedAt: 2, host: "web-1" },
			],
		};
		const rows = buildRows(items, live, [], []);
		const tools = rows.filter((r) => r.kind === "tool");
		expect(tools.map((r) => r.call.callId)).toEqual(["a", "b", "c"]);
		expect(tools[0]).toMatchObject({ phase: "done", live: undefined });
		expect(tools[0]?.result?.output).toBe("ok");
		expect(tools[1]).toMatchObject({ phase: "running" });
		expect(tools[1]?.live?.output).toBe("partial");
		expect(tools[2]).toMatchObject({ phase: "streaming" });
	});

	it("attaches approvals to their parked call, or shows them standalone", () => {
		const approval = (id: string, callId: string): ApprovalRequest => ({
			id,
			conversationId: "c",
			callId,
			tool: "bash",
			summary: "x",
			arguments: {},
			verdict: { action: "ask", class: "write", rule: "r", reason: "r" },
			createdAt: 0,
			expiresAt: 1,
		});
		const live: Live = { ...emptyLive(), status: "waiting_approval", tools: [{ ...call("b"), state: "sleeping", output: "", startedAt: 1 }] };
		const rows = buildRows(items, live, [approval("p1", "b"), approval("p2", "zzz")], []);
		const b = rows.find((r) => r.kind === "tool" && r.call.callId === "b");
		expect(b).toMatchObject({ phase: "sleeping", approval: { id: "p1" } });
		expect(rows.filter((r) => r.kind === "approval").map((r) => r.key)).toEqual(["approval:p2"]);
	});

	it("an orphan result still renders as a tool row", () => {
		const rows = buildRows([items[2]!], undefined, [], []);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ kind: "tool", phase: "done" });
	});

	it("an assistant message with only tool calls gets no text row", () => {
		const rows = buildRows([{ type: "assistant", id: "x", at: 1, text: "", toolCalls: [call("q")] }], undefined, [], []);
		expect(rows.map((r) => r.kind)).toEqual(["tool"]);
	});

	it("hides an optimistic message once the transcript or the queue shows its requestId", () => {
		const out = (requestId: string) => ({ requestId, reqId: `r-${requestId}`, conversationId: "c", text: requestId, mode: "follow_up" as const, at: 1, state: "sent" as const, attempts: 1 });
		const items = [{ type: "user" as const, id: "1", at: 1, text: "a", source: "owner", requestId: "a" }];
		const live = { status: "running" as const, tools: [], approvals: [], queue: [{ id: "9", text: "b", mode: "follow_up" as const, requestId: "b" }], usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 } };
		const rows = buildRows(items, live, [], [out("a"), out("b"), out("c")]);
		expect(rows.filter((r) => r.kind === "outgoing").map((r) => (r.kind === "outgoing" ? r.msg.requestId : ""))).toEqual(["c"]);
	});
});

describe("base-url", () => {
	const ingress = { protocol: "https:", host: "ha.example.net", pathname: "/api/hassio_ingress/tok123/" };
	it("finds the base path the page is mounted under", () => {
		expect(basePrefix({ pathname: "/" })).toBe("");
		expect(basePrefix({ pathname: "/index.html" })).toBe("");
		expect(basePrefix(undefined)).toBe("");
		expect(basePrefix(ingress)).toBe("/api/hassio_ingress/tok123");
		expect(basePrefix({ pathname: "/api/hassio_ingress/tok123/index.html" })).toBe("/api/hassio_ingress/tok123");
	});
	it("prefixes HTTP paths and WebSocket URLs", () => {
		expect(appPath("/api/auth/state", { pathname: "/" })).toBe("/api/auth/state");
		expect(appPath("/api/auth/state", ingress)).toBe("/api/hassio_ingress/tok123/api/auth/state");
		expect(appPath("/api/auth/ws-ticket")).toBe("/api/auth/ws-ticket");
		expect(appWsUrl("/ws", ingress)).toBe("wss://ha.example.net/api/hassio_ingress/tok123/ws");
		expect(appWsUrl("/ws", { protocol: "http:", host: "192.168.1.5:7420", pathname: "/" })).toBe("ws://192.168.1.5:7420/ws");
	});
});

describe("costOutsideModels", () => {
	it("is the part of the total that no model row carries (sub-agents and tools)", () => {
		expect(costOutsideModels(1.5, { a: { costUsd: 1 }, b: { costUsd: 0.2 } })).toBeCloseTo(0.3, 6);
		expect(costOutsideModels(1.2, { a: { costUsd: 1 }, b: { costUsd: 0.2 } })).toBe(0);
		expect(costOutsideModels(0.4, undefined)).toBe(0.4);
	});
});
