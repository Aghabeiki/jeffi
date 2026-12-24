/** WebSocket frames of Settings → Models (packages/shared/src/models-protocol.ts), delegated from api/server.ts. */
import { type ClientFrame, type EndpointSaveAckData, type Json, MODEL_FRAME_TYPES, type ModelsClientFrame, type ModelsServerFrame } from "@jeffi/shared/protocol";
import type { AgentRuntime } from "../harness/runtime.ts";
import { ModelError } from "./providers.ts";

export function isModelFrame(frame: ClientFrame): frame is ModelsClientFrame {
	return (MODEL_FRAME_TYPES as readonly string[]).includes(frame.type);
}

const rev = (r: unknown): number | undefined => (typeof r === "number" && Number.isInteger(r) ? r : undefined);

/** Handles one frame; broadcasts the new view after a change. Throws ModelError for the owner to read. */
export async function handleModelFrame(runtime: AgentRuntime, frame: ModelsClientFrame, broadcast: (frame: ModelsServerFrame) => void): Promise<Json> {
	const m = runtime.modelSetup;
	const changed = async (): Promise<Json> => {
		const view = await m.view();
		broadcast({ type: "models", models: view });
		return view as unknown as Json;
	};
	switch (frame.type) {
		case "models_get":
			return (await m.view()) as unknown as Json;
		case "model_key":
			if (typeof frame.provider !== "string") throw new ModelError("provider is required");
			if (frame.key !== null && typeof frame.key !== "string") throw new ModelError("key must be a string or null");
			await m.setProviderKey(frame.provider, frame.key, rev(frame.revision));
			return changed();
		case "endpoint_save": {
			if (typeof frame.endpoint !== "object" || frame.endpoint === null) throw new ModelError("endpoint is required");
			const result = await m.saveEndpoint(frame.endpoint, rev(frame.revision));
			const view = await m.view();
			broadcast({ type: "models", models: view });
			const data: EndpointSaveAckData = { view, ...result };
			return data as unknown as Json;
		}
		case "endpoint_limits":
			await m.setEndpointLimits(String(frame.endpointId), frame.pins, rev(frame.revision));
			return changed();
		case "endpoint_delete":
			await m.deleteEndpoint(String(frame.endpointId), rev(frame.revision));
			return changed();
		case "model_select":
			await m.select(frame.choice, rev(frame.revision));
			// Ack only once the chats on the default run it: the next message uses the new model.
			await runtime.followDefaultModel();
			return changed();
		case "model_test":
			if (typeof frame.provider !== "string") throw new ModelError("provider is required");
			return (await m.test(frame.provider, typeof frame.modelId === "string" && frame.modelId ? frame.modelId : undefined)) as unknown as Json;
	}
}
