/** Boot the server for brain-extension tests: the scripted dev model (a pure function of the context, so parent and child
 * conversations each get their own script), the real guard with the server's default tool labels, local "hosts". */
import { join } from "node:path";
import type { Item, ServerFrame } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { BrainOverrides } from "../src/agents/brain.ts";
import { type App, startApp } from "../src/app.ts";
import { GENERAL_SECTION } from "../src/config/general.ts";
import { livePolicy, POLICY_SECTION } from "../src/config/policy.ts";
import type { HostConfig } from "../src/config/index.ts";
import { SettingsStore } from "../src/store/settings.ts";
import { createGuard } from "../src/guard/index.ts";
import type { Guard } from "../src/guard/types.ts";
import { ConversationMetaDoc } from "../src/harness/docs.ts";
import { buildFauxModels } from "../src/harness/faux-script.ts";
import { policyWithDefaultLabels } from "./policy-labels-fixture.ts";
import { FAKE_WEB_ACCESS_MCP, localHosts, TEST_HOSTS, TestClient, testConfig, waitFor } from "./helpers.ts";

/**
 * The production guard shape: the live policy of Settings → Policy (with the server's own tool classes locked in). `policy`:
 * a document saved into the data dir's settings database first (what the Policy screen would store).
 */
export function realGuard(dataDir: string, policy?: Record<string, unknown>): Guard {
	if (policy !== undefined) seedPolicy(dataDir, policy);
	return createGuard({ auditDir: join(dataDir, "audit"), dataDir, source: livePolicy(SettingsStore.open(dataDir)) });
}

/** Save a policy document as Settings → Policy would (validated like a save from the screen). */
export function seedPolicy(dataDir: string, policy: Record<string, unknown>): void {
	const store = SettingsStore.open(dataDir);
	try {
		store.save(POLICY_SECTION, POLICY_SECTION.parse(policy));
	} finally {
		store.close();
	}
}

/** A fixed (non-live) guard with the server's default tool labels (tests that build a guard without a data dir policy). */
export function fixedGuard(dataDir: string, policy?: Record<string, unknown>): Guard {
	return createGuard({ auditDir: join(dataDir, "audit"), dataDir, policy: policyWithDefaultLabels(policy) });
}

export async function bootBrain(options: {
	dataDir: string;
	guard?: Guard;
	hosts?: HostConfig[];
	/** Settings to seed before start (the old shape, for the tests that still pass it). */
	agent?: { subagents?: { maxConcurrent?: number } };
	brain?: BrainOverrides;
	approvalTimeoutMs?: number;
	modelSetup?: import("../src/harness/models.ts").ModelSetup;
}): Promise<App> {
	const config = testConfig(options.dataDir, options.hosts ?? TEST_HOSTS);
	if (options.agent?.subagents?.maxConcurrent !== undefined) {
		const store = SettingsStore.open(options.dataDir);
		store.update(GENERAL_SECTION, (g) => ({ ...g, subagentsMaxConcurrent: options.agent!.subagents!.maxConcurrent! }));
		store.close();
	}
	const app = await startApp({
		config,
		guard: options.guard ?? realGuard(options.dataDir),

		port: 0,
		bind: "127.0.0.1",
		modelSetup: options.modelSetup ?? buildFauxModels("scripted-1"),
		envFactory: localHosts(options.dataDir),
		webDist: join(options.dataDir, "no-web"),
		brain: { webAccessBin: FAKE_WEB_ACCESS_MCP, mcp: { toolSearchAbove: 40, servers: [] }, ...options.brain },
		...(options.approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs: options.approvalTimeoutMs }),
		onReport: () => undefined,
	});
	await app.runtime.brain.mcp.ready();
	return app;
}

export function itemsOf(client: TestClient, conversationId: string): Item[] {
	const byId = new Map<string, Item>();
	for (const frame of client.frames) {
		if ((frame.type === "snapshot" || frame.type === "items") && frame.conversationId === conversationId) {
			for (const item of frame.items) byId.set(item.id, item);
		}
	}
	return [...byId.values()].sort((a, b) => Number(a.id) - Number(b.id));
}

export async function connect(app: App): Promise<{ client: TestClient; root: string }> {
	const client = await TestClient.connect(app.url);
	const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
	return { client, root: hello.rootConversationId };
}

/** Submit to the root and wait until the run is done; returns the final assistant text. */
export async function ask(app: App, text: string, conversationId: number = app.runtime.rootId as number, timeoutMs = 20_000): Promise<string> {
	const conversation = (await app.runtime.conversation(conversationId))!;
	const submission = await conversation.submit({ type: "input", content: text, requestId: `t-${Math.random()}` }, BACKGROUND_CONTEXT);
	const settled = await Promise.race([
		submission.wait(BACKGROUND_CONTEXT),
		new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no answer to "${text}"`)), timeoutMs)),
	]);
	if (settled.status !== "done" || settled.type !== "input") throw new Error(`run ended ${settled.status}: ${JSON.stringify(settled)}`);
	return lastAnswer(app, conversationId);
}

export async function lastAnswer(app: App, conversationId: number): Promise<string> {
	const view = await (await app.runtime.conversation(conversationId))!.watch(BACKGROUND_CONTEXT);
	const value = view.value;
	await view.stop();
	for (let i = value.entries.length - 1; i >= 0; i--) {
		const message = value.entries[i]?.model?.[0] as { role?: string; content?: { type: string; text?: string }[] } | undefined;
		if (value.entries[i]?.kind === "pi.assistant" && message?.role === "assistant") return (message.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("");
	}
	return "";
}

/** Child conversations (subagents) of `parent`. */
export async function children(app: App, parent: number = app.runtime.rootId as number): Promise<{ id: number; role?: string; origin: string; title: string }[]> {
	const out: { id: number; role?: string; origin: string; title: string }[] = [];
	for (const summary of await app.runtime.listConversations()) {
		if (summary.kind !== "subagent" || summary.parentId !== String(parent)) continue;
		const meta = await app.runtime.harness.snapshot(ConversationMetaDoc, Number(summary.id) as ConversationId, BACKGROUND_CONTEXT);
		out.push({ id: Number(summary.id), ...(meta?.role ? { role: meta.role } : {}), origin: meta?.origin ?? "?", title: summary.title });
	}
	return out.sort((a, b) => a.id - b.id);
}

/** Tool result messages of a conversation, from its raw entries. */
export async function toolResults(app: App, conversationId: number): Promise<{ toolName: string; isError: boolean; text: string; details: Record<string, unknown> }[]> {
	const view = await (await app.runtime.conversation(conversationId))!.watch(BACKGROUND_CONTEXT);
	const value = view.value;
	await view.stop();
	return value.entries
		.filter((e) => e.kind === "pi.tool-result")
		.map((e) => {
			const m = e.model?.[0] as { toolName: string; isError: boolean; content: { type: string; text?: string }[]; details?: Record<string, unknown> };
			return { toolName: m.toolName, isError: m.isError, text: m.content.map((c) => c.text ?? "").join(""), details: m.details ?? {} };
		});
}

export { waitFor };
