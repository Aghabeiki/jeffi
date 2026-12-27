/** Which model an applet uses, and whether it can still run, without React. */
import type { AppletDetail, ChatModels, ModelPick, ModelThinkingLevel } from "@jeffi/shared/protocol";

export interface AppletModelView {
	name: string;
	/** Its own model, and that one cannot run any more. */
	gone: boolean;
	levels: ModelThinkingLevel[];
	/** What a run thinks with when the applet has no level of its own. */
	unset: string;
}

export function modelView({ ownModel }: Pick<AppletDetail, "ownModel">, chatModels: ChatModels): AppletModelView {
	const find = (pick: ModelPick) => chatModels.catalog.find((m) => m.provider === pick.provider && m.id === pick.modelId);
	const model = find(ownModel ?? chatModels.default);
	const levels = model?.thinkingLevels ?? [];
	// Only an applet on the default model follows its level; else nothing is asked for and the model does as it does.
	const followed = ownModel ? undefined : chatModels.default.thinking;
	const unset = followed ? `default (${followed})` : "Model default";
	if (!ownModel) return { name: `Default (${chatModels.default.name})`, gone: false, levels, unset };
	return { name: model?.name ?? ownModel.name, gone: model === undefined, levels, unset };
}

/** The own model that is gone, to say so above every tab of an applet that uses one. */
export const goneModel = (detail: Pick<AppletDetail, "ownModel" | "ai">, chatModels: ChatModels | undefined): string | undefined =>
	detail.ai && detail.ownModel && chatModels && modelView(detail, chatModels).gone ? detail.ownModel.name : undefined;
