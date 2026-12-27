/**
 * One MCP tool as a registry tool: the description, schema and `replay: "unsafe"` (an MCP tool's effects are unknown), the
 * run on the caller's connection, and the result — redacted, long output saved for `mcp_output_read`, text fenced as untrusted.
 */
import type { ToolInfo } from "@jeffi/shared/protocol";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineTool, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import { limitMcpContent, normalizeMcpInputSchema, type Tool as McpTool, toMcpModelContent } from "@earendil-works/pi-mcp";
import { memoizedRun } from "../approvals/run-ref.ts";
import type { McpFailure } from "../diagnostics/events.ts";
import { redactedPiece } from "../guard/redact.ts";
import { wrapUntrusted } from "../guard/untrusted.ts";
import { isSignInRequired, type OAuthTarget, signInRefusal } from "./oauth-tools.ts";
import { MCP_OUTPUT_TOOL, outputSaver, READ_MAX_CHARS } from "./outputs.ts";

export interface ToolAdapterDeps {
	server: string;
	outputsDir: string | undefined;
	/** The guard's redaction (built-in patterns and the vault's mask). */
	redact: (text: string) => string;
	/** A call that did not reach a result (the diagnostic logs). */
	report?: ((failure: McpFailure) => void) | undefined;
	/** The connection a call runs on: the server's own, or for an OAuth server the caller's. */
	connection: (userId: number | undefined, context: Context) => Promise<OAuthTarget>;
}

export function adaptTool(deps: ToolAdapterDeps, tool: McpTool, name: string, deferred: boolean): ToolRegistration {
	const { server, outputsDir } = deps;
	const info: ToolInfo = { mcp: { server, tool: tool.name } };
	// Search shows the first line only: it must carry the server's name and the text's first words.
	const description = `[MCP server "${server}"] ${tool.description?.trim() || tool.title?.trim() || tool.name}`.slice(0, 2000);
	const { connection } = deps;
	const refuse = (refusal: string, authRequired?: boolean) => ({
		output: [{ type: "text" as const, text: refusal }],
		isError: true,
		details: authRequired ? { info: { mcp: { ...info.mcp!, authRequired: true } } as unknown as JsonValue } : { info: info as unknown as JsonValue },
	});
	return defineTool({
		name,
		description,
		parameters: normalizeMcpInputSchema((tool.inputSchema ?? {}) as Record<string, unknown>) as never,
		...(deferred ? { deferred: true as const } : {}),
		replay: "unsafe",
		// A long result is already cut to 20 KB; the harness's 2000 lines would drop its end and the "Full output" note.
		outputLimits: { maxBytes: 128 * 1024, maxLines: 25_000 },
		async execute(args: unknown, api, context) {
			// A failed lookup fails the call: guessing "no person" would save a person's output where an unowned run reads it.
			const run = await memoizedRun(api as Partial<ToolExecutionApi> | undefined, context);
			const failed = (how: Pick<McpFailure, "signIn" | "error">) => {
				const call = api as ToolExecutionApi;
				deps.report?.({ chatId: call.conversationId, toolCallId: call.callId, server, tool: tool.name, ...how });
			};
			let result;
			try {
				const target = await connection(run?.userId, context);
				if ("refusal" in target) {
					failed(target.authRequired ? { signIn: "needed" } : {});
					return refuse(target.refusal, target.authRequired);
				}
				result = await target.client.callTool(tool.name, (args ?? {}) as Record<string, unknown>, context.abortSignal ? { signal: context.abortSignal } : {});
			} catch (error) {
				const signIn = isSignInRequired(error);
				failed({ ...(signIn ? { signIn: "rejected" as const } : {}), error });
				if (signIn) return refuse(signInRefusal(server).refusal, true);
				throw error;
			}
			const content = await toMcpModelContent(server, result);
			const saveOutput = outputsDir === undefined ? undefined : outputSaver(outputsDir, run?.userId);
			// Redacted as one text, before it is cut and saved: a piece of a secret no longer shows that it is one. The text
			// blocks are joined as `limitMcpContent` joins them, so none hides from the other what it is.
			const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
			const redacted = [...(text === "" ? [] : [{ type: "text" as const, text: deps.redact(text) }]), ...content.filter((block) => block.type === "image")];
			const limited = await limitMcpContent(redacted, saveOutput);
			// A cut result was redacted whole, above: the gate after the tool must not take its notes for values.
			const fenced = limited.content === redacted ? (body: string) => ({ type: "text" as const, text: body }) : redactedPiece;
			const output = limited.content.map((item) =>
				item.type === "text" ? fenced(wrapUntrusted(`mcp:${server}/${tool.name}`, item.text.replace("(read it with offset/limit)", `(read it in parts with ${MCP_OUTPUT_TOOL}: path, offset = first character (0-based), limit = characters, at most ${READ_MAX_CHARS})`))) : item,
			);
			return {
				output: output.length > 0 ? output : [{ type: "text" as const, text: wrapUntrusted(`mcp:${server}/${tool.name}`, "(no content)") }],
				isError: result.isError === true,
				details: { info: info as unknown as JsonValue },
			};
		},
	}) as unknown as ToolRegistration;
}
