/**
 * The `afterTool` half of the durable approval gate (`gate.ts`): redacts model/UI-visible output, diagnostics and
 * details, attaches the memoized verdict and approval decision, and emits one outcome audit record.
 */
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { HookApi, JsonObject, SignalToken, ToolExecutionResult, ToolHookCall } from "@earendil-works/pi-durable";
import { isCodeText, redactJson } from "../guard/redact.ts";
import type { Guard } from "../guard/types.ts";
import { CALL_MEMO } from "./call-context.ts";
import type { ApprovalInfo, StoredApprovalRequest } from "./gate.ts";

export function createAfterToolHook(deps: {
	guard: Guard;
	approvalSignal: SignalToken<{ decision: "allow_once" | "allow_conversation" | "deny"; note?: string; choice?: string; at: number }>;
	approvalKey: string;
	once: (api: HookApi, name: string, context: Context) => Promise<boolean>;
}) {
	const { guard, approvalSignal, approvalKey, once } = deps;
	const redact = (text: string) => guard.redact(text);
	return async (call: ToolHookCall, result: ToolExecutionResult, api: HookApi, context: Context): Promise<ToolExecutionResult> => {
		let final: ToolExecutionResult = result;
		// Redact what the model, the transcript and the UI will see. Keep the same output object when nothing changed, so
		// the Harness's truncation note survives.
		const output = result.output;
		if (output !== undefined) {
			let changed = false;
			const redacted = output.map((item) => {
				if (item.type !== "text") return item;
				// The server's own code (a built-in guide, an applet) keeps names such as `key`: the agent writes from it.
				const text = isCodeText(item) ? guard.redactCode(item.text) : guard.redact(item.text);
				if (text !== item.text) changed = true;
				return text === item.text ? item : { ...item, text };
			});
			if (changed) final = { ...final, output: redacted };
		}
		if (result.structuredOutput !== undefined) {
			final = { ...final, structuredOutput: redactJson(result.structuredOutput, redact) as JsonValue };
		}
		if (result.diagnostics !== undefined) {
			final = { ...final, diagnostics: result.diagnostics.map((d) => ({ ...d, message: guard.redact(d.message) })) };
		}
		const details: Record<string, JsonValue> =
			result.details !== null && typeof result.details === "object" && !Array.isArray(result.details)
				? { ...(redactJson(result.details, redact) as Record<string, JsonValue>) }
				: {};
		const args = (call.arguments ?? {}) as JsonObject;
		if (typeof args.host === "string" && details.host === undefined) details.host = args.host;
		const exitCode = (result.structuredOutput as { exitCode?: unknown } | undefined)?.exitCode;
		if (typeof exitCode === "number") details.exitCode = exitCode;
		try {
			const verdict = await api.memo<JsonValue>(CALL_MEMO.verdict, context);
			if (verdict !== undefined) details.verdict = verdict;
			const state = await api.readSignal(approvalSignal, approvalKey, context);
			const grant = await api.memo<JsonValue>(CALL_MEMO.grant, context);
			const request = (await api.memo<JsonValue>(CALL_MEMO.request, context)) as unknown as StoredApprovalRequest | undefined;
			if (state?.kind === "value") {
				const approval: ApprovalInfo = {
					decision: state.value.decision,
					at: state.value.at,
					...(state.value.note ? { note: guard.redact(state.value.note) } : {}),
				};
				details.approval = approval;
			} else if (state?.kind === "expired") {
				details.approval = { decision: "deny", at: request?.expiresAt ?? api.now(), note: "expired" };
			} else if (grant !== undefined) {
				details.approval = grant;
			}
			const diagnostic = result.diagnostics?.find((d) => d.severity === "error" && d.code !== undefined && d.code !== "exit_code")?.code;
			if (await once(api, CALL_MEMO.outcomeAudited, context)) {
				guard.audit({
					kind: "outcome",
					at: api.now(),
					callId: call.id,
					conversationId: String(api.conversationId),
					isError: result.isError === true,
					...(typeof exitCode === "number" ? { exitCode } : {}),
					...(diagnostic === undefined ? {} : { diagnostic }),
				});
			}
		} catch {
			// Memos are unavailable in some abort paths; the redacted result still stands.
		}
		return { ...final, details };
	};
}
