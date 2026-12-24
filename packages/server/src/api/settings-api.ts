/**
 * Owner-only frame (the authenticated WebSocket) for the system prompt preview. "Your instructions" is the `instructions`
 * section of the generic settings RPC (src/api/settings-sections.ts). The agent has no tool for any of this.
 */
import type { ClientFrame, Json, PromptClientFrame } from "@jeffi/shared/protocol";
import { PROMPT_FRAME_TYPES } from "@jeffi/shared/protocol";
import { buildPromptView, PromptViewError } from "../harness/prompt-view.ts";
import type { AgentRuntime } from "../harness/runtime.ts";

export class SettingsApiError extends Error {
	override name = "SettingsApiError";
}

export function isPromptFrame(frame: ClientFrame): frame is PromptClientFrame {
	return PROMPT_FRAME_TYPES.has(frame.type);
}

export async function handlePromptFrame(runtime: AgentRuntime, frame: PromptClientFrame): Promise<Json | undefined> {
	try {
		switch (frame.type) {
			case "prompt_get": {
				const variant = typeof frame.variant === "string" && frame.variant !== "" ? frame.variant : "main";
				return (await buildPromptView(runtime, variant)) as unknown as Json;
			}
		}
	} catch (error) {
		if (error instanceof PromptViewError) throw new SettingsApiError(error.message);
		throw error;
	}
}
