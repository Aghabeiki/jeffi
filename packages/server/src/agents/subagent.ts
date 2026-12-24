/**
 * The `subagent` tool: delegate one self-contained task to a child conversation owned by this call, in a named role.
 *
 * Durable and replay-safe (pi-durable README, "Tools that park" and "Abort and Subagents"):
 * - One commit takes a concurrency slot (a session document), creates the child owned by this call's task, configures
 *   it (role tools, model, turn limit, instructions) and writes its meta (role, title, origin). A rerun after a crash
 *   finds the same child through the ownership index and the same submission through its request id.
 * - The call submits the task with `notify` and parks on `SubmissionSettled`: no process is held while the child works,
 *   and a restart runs no tool code while it is parked. The child's settled record wakes the call, which returns the
 *   child's answer and rolls its usage up into the parent.
 * - Aborting the call aborts the child (ownership); the parent stays busy until the child is idle.
 * - Depth 1: the child never gets this tool, and the tool refuses to run in a subagent conversation.
 * - Over the cap, the call parks on a timer and tries again.
 */
import type { ToolInfo } from "@jeffi/shared/protocol";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	type ConversationId,
	configure,
	defineDoc,
	defineExtension,
	defineTool,
	type Extension,
	type ModelRef,
	SubmissionSettled,
	type TaskId,
	type ToolExecutionApi,
	type ToolRegistration,
	UsageDoc,
	type UsageState,
} from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { USER_ENTRY_KIND } from "../api/mapping.ts";
import { CALL_MEMO } from "../approvals/call-context.ts";
import { ConversationMetaDoc, type RunRef } from "../harness/docs.ts";
import { type Role, type RoleLibrary, selectTools, SUBAGENT_EAGER_TOOLS_MAX } from "./roles.ts";

export const SUBAGENT_TOOL = "subagent";
export const DEFAULT_MAX_CONCURRENT = 3;
const SETTLED_KEY = "answered";
const QUEUE_POLL_MS = 2_000;

/** Children holding a slot, by the owning call's task id. Session-wide, so the cap spans conversations. */
export const SubagentSlotsDoc = defineDoc<{ active: Record<string, { at: number; conversationId: number }> }>({
	kind: "jeffi.subagent-slots",
	version: 1,
	scope: "session",
	initial: () => ({ active: {} }),
	checkpointWhen: () => true,
});

type SubagentDetails = { conversationId?: number; info: ToolInfo };

export interface SubagentOptions {
	roles: RoleLibrary;
	maxConcurrent?: () => number | undefined;
	/** Extra instruction lines per role, decided at start (e.g. that web_search is not configured). */
	roleNotes?: (role: Role) => string | undefined;
}

export function sumUsage(state: UsageState | undefined): Usage | undefined {
	if (state === undefined) return undefined;
	const total: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	let any = false;
	for (const bucket of [state.models, state.tools]) {
		for (const usage of Object.values(bucket ?? {}) as Usage[]) {
			any = true;
			total.input += usage.input ?? 0;
			total.output += usage.output ?? 0;
			total.cacheRead += usage.cacheRead ?? 0;
			total.cacheWrite += usage.cacheWrite ?? 0;
			total.totalTokens += usage.totalTokens ?? 0;
			total.cost.input += usage.cost?.input ?? 0;
			total.cost.output += usage.cost?.output ?? 0;
			total.cost.cacheRead += usage.cost?.cacheRead ?? 0;
			total.cost.cacheWrite += usage.cost?.cacheWrite ?? 0;
			total.cost.total += usage.cost?.total ?? 0;
		}
	}
	return any ? total : undefined;
}

/** "provider/id" or "id" (of `base`'s provider: the parent's), if the catalog has it. */
export function resolveRoleModel(api: Pick<ToolExecutionApi, "models">, spec: string | undefined, base: ModelRef | undefined): ModelRef | undefined {
	if (spec === undefined) return undefined;
	const slash = spec.indexOf("/");
	const ref = slash > 0 ? { provider: spec.slice(0, slash), modelId: spec.slice(slash + 1) } : base ? { provider: base.provider, modelId: spec } : undefined;
	if (ref === undefined) return undefined;
	return api.models.getModel(ref.provider, ref.modelId) === undefined ? undefined : ref;
}

function firstLine(text: string, max = 70): string {
	const line = text.trim().split("\n")[0] ?? "";
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

async function answerText(api: ToolExecutionApi, entryId: number, context: Context): Promise<string> {
	const entry = await api.commit((tx) => tx.entry(AssistantEntry, entryId as never), context);
	const message = entry?.model?.[0] as AssistantMessage | undefined;
	return message?.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("") ?? "";
}

async function release(api: ToolExecutionApi, context: Context): Promise<void> {
	await api.commit(async (tx) => {
		const slots = await tx.doc(SubagentSlotsDoc);
		if (slots.active[String(api.taskId)] !== undefined) delete slots.active[String(api.taskId)];
	}, context);
}

export function createSubagentTool(options: SubagentOptions): ToolRegistration {
	const { roles } = options;

	const tool = defineTool({
		name: SUBAGENT_TOOL,
		description: `Delegate one self-contained task to a subagent: a separate conversation that works in a role with its own tools and returns only its final report to you. Use it for focused investigations or research that would flood your context, and run several in one turn (parallel calls) for independent parts (e.g. one per host). The subagent sees none of this conversation: put every fact it needs (hosts, symptoms, what to check, what to report) in \`task\`. Subagents cannot start subagents. The roles you can use, with when to use each, are listed under subagent_roles in your instructions (the owner can add or remove roles at any time).`,
		parameters: obj({
			role: str({ description: "Role name, as listed under subagent_roles in your instructions" }),
			task: str({ description: "The complete, self-contained task: context, goal, hosts, and what the report must contain" }),
			description: opt(str({ description: "A short label (3-8 words) shown to the owner" })),
		}),
		replay: "safe",
		async execute(args, api, context) {
			// Roles are the owner's live settings: one deleted while its child runs must not fail this call when it wakes.
			// So an unknown role is refused only while no child exists for this call yet (checked below).
			const found = roles.get(args.role);
			const meta = await api.snapshot(ConversationMetaDoc, api.conversationId, context);
			if (meta?.kind === "subagent") throw new Error("Subagents cannot start subagents. Do the work with your own tools, or say in your report what else should be delegated.");

			// A role's own `model:` wins; otherwise the model and effort of the chat that asks.
			const parentAgent = await api.agent(context);
			const roleModel = resolveRoleModel(api, found?.model, parentAgent.model);
			const model = roleModel ?? parentAgent.model;
			const thinkingLevel = roleModel === undefined ? parentAgent.thinkingLevel : undefined;
			const modelId = model?.modelId;

			// Woken by the child's settled submission: the result.
			const settled = await api.readSignal(SubmissionSettled, SETTLED_KEY, context);
			if (settled?.kind === "value") return finish(api, found ?? removedRole(args.role), modelId, settled.value as SettledRecord, context);
			if (found === undefined) {
				const existing = (await api.commit((tx) => tx.scanConversations({ ownerTaskId: api.taskId }, 1), context)).items[0];
				if (existing === undefined) throw new Error(`Unknown role "${args.role}". Roles: ${roles.names().join(", ")}.`);
			}
			const role: Role = found ?? removedRole(args.role);

			const info = (status: "queued" | "running"): ToolInfo => ({
				subagent: { role: role.name, status, ...(modelId ? { model: modelId } : {}) },
			});

			// Drop slots whose owning call has ended (an abort that skipped `cancel`, a crash mid-release).
			const slotsNow = await api.snapshot(SubagentSlotsDoc, context);
			const stale: string[] = [];
			for (const key of Object.keys(slotsNow?.active ?? {})) {
				if (key === String(api.taskId)) continue;
				const task = await api.getTask(Number(key) as TaskId, context).catch(() => undefined);
				if (task === undefined || task.state.status === "terminal") stale.push(key);
			}

			const cap = Math.max(1, options.maxConcurrent?.() ?? DEFAULT_MAX_CONCURRENT);
			const allTools = api.registry.tools();
			const available = [...new Set(allTools.map((t) => t.tool.name))];
			const deferred = new Set(allTools.filter((t) => t.tool.deferred === true).map((t) => t.tool.name));
			let names = selectTools(role, available).filter((n) => n !== "tool_search");
			const eager = names.length <= SUBAGENT_EAGER_TOOLS_MAX;
			if (!eager && names.some((n) => deferred.has(n)) && available.includes("tool_search")) names = [...names, "tool_search"];
			const registrations = names.map((name) => allTools.find((t) => t.tool.name === name)!.tool);
			const notes = options.roleNotes?.(role);
			const instructions = [role.instructions, notes].filter((s) => s !== undefined && s !== "").join("\n\n");
			// Who the child acts for: the person whose message started this run (the gate memoized it), else the chat's
			// owner. Main has no owner, so without this an admin's standing grants and approvals would miss the child.
			const run = await api.memo<RunRef>(CALL_MEMO.run, context).catch(() => undefined);
			const userId = run?.userId ?? meta?.ownerUserId;

			const child = await api.commit(async (tx) => {
				const slots = await tx.doc(SubagentSlotsDoc);
				for (const key of stale) delete slots.active[key];
				const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
				if (existing !== undefined) return existing.id;
				const held = slots.active[String(api.taskId)] !== undefined;
				if (!held && Object.keys(slots.active).length >= cap) return undefined;
				const created = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
				slots.active[String(api.taskId)] = { at: api.now(), conversationId: created.id as number };
				await configure(tx, created.id, {
					tools: registrations,
					modelTools: eager ? registrations : null,
					instructions: instructions === "" ? null : instructions,
					...(model ? { model } : {}),
					thinkingLevel: thinkingLevel ?? null,
					...(role.maxTurns ? { maxTurns: role.maxTurns } : {}),
				});
				const childMeta = await tx.doc(ConversationMetaDoc, created.id);
				childMeta.kind = "subagent";
				childMeta.role = role.name;
				childMeta.title = `${role.name}: ${firstLine(args.description ?? args.task)}`;
				childMeta.parentId = api.conversationId as number;
				if (userId !== undefined) childMeta.ownerUserId = userId;
				if (meta?.visibility !== undefined) childMeta.visibility = meta.visibility;
				childMeta.source = `subagent:${api.conversationId}`;
				// read-only roles act as unattended: the guard refuses every non-read call, whatever the model tries.
				childMeta.origin = role.access === "read-only" ? "unattended" : meta?.origin === "interactive" ? "interactive" : "unattended";
				return created.id;
			}, context);

			if (child === undefined) {
				await api.details({ info: info("queued") } satisfies SubagentDetails as unknown as JsonValue, context);
				return { kind: "sleep", until: api.now() + QUEUE_POLL_MS };
			}

			await api.details({ conversationId: child as number, info: info("running") } satisfies SubagentDetails as unknown as JsonValue, context);
			const handle = await api.conversation(child as ConversationId, context);
			if (handle === undefined) throw new Error("the subagent conversation disappeared");
			await handle.submit(
				{
					type: "input",
					content: args.task,
					requestId: `subagent:${api.taskId}`,
					notify: { taskId: api.taskId, key: SETTLED_KEY },
					entry: { kind: USER_ENTRY_KIND, data: { source: `subagent:${api.conversationId}`, requestId: `subagent:${api.taskId}`, ...(userId === undefined ? {} : { userId }) } },
				},
				context,
			);
			return { kind: "sleep", signals: [SubmissionSettled.key(SETTLED_KEY)] };
		},
		async cancel(_args, api, context) {
			await release(api, context).catch(() => undefined);
		},
	});

	async function finish(api: ToolExecutionApi, role: Role, modelId: string | undefined, record: SettledRecord, context: Context) {
		const withModel = modelId ? { model: modelId } : {};
		await release(api, context);
		const childId = record.conversationId;
		const usage = sumUsage(await api.snapshot(UsageDoc, childId, context));
		const base = { conversationId: childId as number };
		if (record.status === "done" && record.answer !== undefined) {
			const text = await answerText(api, record.answer as number, context);
			const details: SubagentDetails = { ...base, info: { subagent: { role: role.name, ...withModel, status: "done" } } };
			return {
				output: [{ type: "text" as const, text: `Report from the ${role.name} subagent (conversation ${childId}):\n\n${text || "(empty answer)"}` }],
				details: details as unknown as JsonValue,
				...(usage ? { usage } : {}),
			};
		}
		const reason = record.reason ?? "unanswered";
		const details: SubagentDetails = { ...base, info: { subagent: { role: role.name, ...withModel, status: reason === "aborted" ? "aborted" : "failed" } } };
		return {
			output: [{ type: "text" as const, text: `The ${role.name} subagent (conversation ${childId}) ended without an answer: ${reason}. Its transcript is in conversation ${childId}.` }],
			isError: true,
			details: details as unknown as JsonValue,
			...(usage ? { usage } : {}),
		};
	}

	return tool as unknown as ToolRegistration;
}

/** Stand-in for a role the owner deleted while its child was running (the child keeps the configuration it was created with). */
function removedRole(name: string): Role {
	return { name, description: "", tools: [], access: "read-only", instructions: "", source: "custom" };
}

type SettledRecord = { conversationId: ConversationId; status: "done" | "unanswered"; answer?: unknown; reason?: string };

export function createSubagentExtension(options: SubagentOptions): Extension {
	return defineExtension({ name: "jeffi-subagents", tools: [createSubagentTool(options)] });
}
