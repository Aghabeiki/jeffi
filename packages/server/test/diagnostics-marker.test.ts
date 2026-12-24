/**
 * The privacy rule of the diagnostic logs, over every source of events: a marker is put wherever a person's words or a
 * secret can be, and must be in no event. Every new source of events belongs in this test.
 */
import { readdir, readFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type App, startApp } from "../src/app.ts";
import { captureConsole } from "../src/diagnostics/console.ts";
import { Diagnostics } from "../src/diagnostics/index.ts";
import { HA_SECTION, HA_TOKEN_SECRET } from "../src/ha/settings.ts";
import { parseTarget } from "../src/hosts/target.ts";
import { createScriptedGuard } from "./fallback-guard.ts";
import { answer, fauxModels, localHosts, removeDir, tempDir, testConfig, toolCall, waitFor } from "./helpers.ts";
import { parseMcpConfig } from "./mcp-config-fixture.ts";

const MARKER = "zzMARKERzz";
const SERVER = join(import.meta.dirname, "fixtures", "mcp-test-server.mjs");

type Event = Record<string, unknown> & { event: string };

let dir: string;
let app: App;
let events: Event[];
let text: string;
let chatId: number;

const providerFailure = (status: number, type: string) =>
	fauxAssistantMessage([], { stopReason: "error", errorMessage: `${status} ${JSON.stringify({ type: "error", error: { type, code: `the prompt said ${MARKER}`, message: `echo of the prompt: ${MARKER}` } })}` });

const closedPort = async () => {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	await new Promise((resolve) => server.close(resolve));
	return port;
};

beforeAll(async () => {
	dir = await tempDir();
	const diagnostics = new Diagnostics(dir);
	const restore = captureConsole(diagnostics);
	const { faux, setup } = fauxModels();
	const hosts = localHosts(dir);
	const mcp = parseMcpConfig({ toolSearchAbove: 500, servers: { test: { command: process.execPath, args: [SERVER] }, broken: { command: `/nonexistent/${MARKER}` }, away: { url: `http://127.0.0.1:${await closedPort()}/${MARKER}` } } }, "test servers");
	app = await startApp({
		config: testConfig(dir),
		guard: createScriptedGuard(),
		port: 0,
		bind: "127.0.0.1",
		modelSetup: setup,
		envFactory: (host) => {
			if (host.name === "prod") throw Object.assign(new Error(`cannot reach it: ${MARKER}`), { code: "EHOSTUNREACH" });
			return hosts(host);
		},
		webDist: join(dir, "no-web"),
		brain: { webAccessBin: null, mcp },
		harnessSettings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 }, compaction: { keepRecentTokens: 1 } },
		diagnostics,
	});
	await app.runtime.brain.mcp.serverReady("test", 10_000);
	chatId = app.runtime.rootId as number;
	const chat = (await app.runtime.conversation(chatId))!;
	const submit = async (content: string, requestId: string) => (await chat.submit({ type: "input", content, requestId }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);

	faux.setResponses([
		toolCall("bash", { host: "lab", command: `echo ${MARKER}; exit 3` }, "call-failed-command"),
		toolCall("bash", { host: MARKER, command: "true" }, "call-made-up-host"),
		toolCall(`${MARKER}_tool`, { text: MARKER }, "call-made-up-tool"),
		toolCall("mcp__test__echo", { text: `rpc-error: ${MARKER}` }, "call-mcp-error"),
		toolCall("bash", { host: "prod", command: "true" }, "call-unreachable"),
		answer(`done ${MARKER}`),
		providerFailure(529, "overloaded_error"),
		answer(`after a retry ${MARKER}`),
		providerFailure(400, `a sentence about ${MARKER}`),
	]);
	await submit(`please ${MARKER}`, "one");
	await submit(`again ${MARKER}`, "two");
	await submit(`and fail ${MARKER}`, "three");

	faux.setResponses([providerFailure(400, "invalid_request_error")]);
	const compaction = await chat.compact(`keep ${MARKER}`, BACKGROUND_CONTEXT);
	await app.runtime.harness.waitForTask(compaction, BACKGROUND_CONTEXT);

	// A direct target: its user and address are what the model asked for.
	const target = parseTarget(`${MARKER}@10.9.8.7`);
	if (!target.ok) throw new Error(target.problem);
	expect(await app.runtime.hosts.firstLogin(target.target, [{ id: "agent-key", label: "agent key" }], () => true)).toHaveProperty("ok");

	app.runtime.settings.secrets.set(HA_TOKEN_SECRET, `${MARKER}-token`);
	app.runtime.settings.save(HA_SECTION, { ...app.runtime.settings.value(HA_SECTION), mode: "external", url: "http://127.0.0.1:1" });
	await app.runtime.ha.reconfigure();

	console.error(new Error(`boom ${MARKER}\n    at ${MARKER} (${import.meta.filename}:1:1)`));
	console.error(`[jeffi] failed: ${MARKER}`, Object.assign(new Error("x"), { code: `the code is ${MARKER}` }));
	console.warn(`[jeffi] ${MARKER}`);

	const logs = join(dir, "logs");
	const read = async () => {
		await diagnostics.flush();
		text = (await Promise.all((await readdir(logs)).map((name) => readFile(join(logs, name), "utf8")))).join("");
		events = text.trim().split("\n").map((line) => JSON.parse(line) as Event);
		return events.some((e) => e.event === "warning") && events.filter((e) => e.event === "run_end").length === 3;
	};
	await waitFor(read, 10_000, "the events");
	restore();
}, 60_000);

afterAll(async () => {
	await app?.close();
	await removeDir(dir);
});

const of = (name: string) => events.filter((e) => e.event === name);

describe("diagnostic events", () => {
	it("never carry a message, an answer, a command, an argument, a result, a secret or an error text", () => {
		expect(text).not.toContain(MARKER);
	});

	it("record each run's start and end under the run's id", () => {
		const starts = of("run_start").filter((e) => e.chatId === chatId);
		const ends = of("run_end").filter((e) => e.chatId === chatId);
		expect(starts).toHaveLength(3);
		expect(ends.map((e) => [e.runId, e.result, e.reason, e.level])).toEqual([
			[starts[0]!.runId, "answered", undefined, "info"],
			[starts[1]!.runId, "answered", undefined, "info"],
			[starts[2]!.runId, "unanswered", "model_error", "error"],
		]);
		for (const end of ends) expect(end.durationMs).toBeGreaterThanOrEqual(0);
		expect(starts[0]!.runId).toBeTypeOf("number");
		for (const event of [...of("model_request"), ...of("tool_call")]) expect(starts.map((e) => e.runId)).toContain(event.runId);
	});

	it("record each model request with its attempt, tokens and the provider's status and type", () => {
		const requests = of("model_request");
		expect(requests[0]).toMatchObject({ chatId, provider: "faux", model: "faux-1", attempt: 1, stopReason: "toolUse", level: "info" });
		expect(requests[0]!.entryId).toBeTypeOf("number");
		expect(requests[0]!.inputTokens).toBeTypeOf("number");
		const retried = requests.findIndex((e) => e.errorStatus === 529);
		expect(requests[retried]).toMatchObject({ attempt: 1, stopReason: "error", errorType: "overloaded_error", level: "error" });
		expect(requests[retried + 1]).toMatchObject({ attempt: 2, stopReason: "stop" });
		expect(requests.at(-1)).toMatchObject({ errorStatus: 400, attempt: 1 });
		expect(requests.at(-1)!.errorType).toBeUndefined();
		expect(requests.at(-1)!.errorCode).toBeUndefined();
	});

	it("record each tool call with its result, and a host only from the inventory", () => {
		const call = (id: string) => of("tool_call").find((e) => e.toolCallId === id);
		expect(call("call-failed-command")).toMatchObject({ tool: "bash", host: "lab", ok: false, exitCode: 3, level: "warn" });
		expect(call("call-failed-command")!.durationMs).toBeTypeOf("number");
		expect(call("call-made-up-host")).toMatchObject({ tool: "bash", ok: false });
		expect(call("call-made-up-host")!.host).toBeUndefined();
		expect(call("call-made-up-tool")).toMatchObject({ ok: false, codes: ["tool_unavailable"] });
		expect(call("call-made-up-tool")!.tool).toBeUndefined();
	});

	it("record a failed MCP call and connection changes with the error's fields", () => {
		expect(of("mcp_call")[0]).toMatchObject({ chatId, server: "test", tool: "echo", toolCallId: "call-mcp-error", errorCode: "-32000" });
		const connection = (kind: string, name: string) => of("connection").filter((e) => e.kind === kind && e.name === name);
		expect(connection("mcp", "test")[0]).toMatchObject({ from: "connecting", to: "connected", level: "info" });
		expect(connection("mcp", "broken")[0]).toMatchObject({ from: "connecting", to: "failed", errorClass: "McpConfigError", level: "warn" });
		expect(connection("mcp", "away")[0]).toMatchObject({ from: "connecting", to: "reconnecting", errorNetCode: "ECONNREFUSED", level: "warn" });
		expect(connection("ssh_host", "prod").map((e) => e.to)).toEqual(["connecting", "unreachable"]);
		expect(connection("ssh_host", "prod")[1]).toMatchObject({ errorNetCode: "EHOSTUNREACH" });
		expect(connection("home_assistant", "external").map((e) => e.to)).toEqual(["connecting", "disconnected"]);
		expect(connection("home_assistant", "external")[1]).toMatchObject({ errorNetCode: "ECONNREFUSED" });
	});

	it("never name a direct SSH target", () => {
		const unnamed = of("connection").filter((e) => e.kind === "ssh_host" && e.name === undefined);
		expect(unnamed.map((e) => e.to)).toEqual(["connecting", "connected"]);
	});

	it("record a failed compaction", () => {
		expect(of("compaction")).toEqual([expect.objectContaining({ chatId, trigger: "manual", result: "failed", attempt: 1, reason: "model_error", errorStatus: 400, errorType: "invalid_request_error", level: "error" })]);
	});

	it("record console errors and warnings with the calling line and the error's fields only", () => {
		const own = of("error").filter((e) => String(e.file).endsWith("diagnostics-marker.test.ts"));
		expect(own).toHaveLength(2);
		expect(own[0]).toMatchObject({ errorClass: "Error", level: "error" });
		expect(own[0]!.line).toBeTypeOf("number");
		expect(own[0]!.errorStack).toContain("diagnostics-marker.test.ts");
		expect(own[1]!.errorCode).toBeUndefined();
		expect(of("warning").some((e) => String(e.file).endsWith("diagnostics-marker.test.ts"))).toBe(true);
	});
});
