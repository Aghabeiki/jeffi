/** Which model an applet uses, and whether it can still run, without React. */
import type { AppletDetail, ChatModels, ModelPick, ThinkingLevelName } from "@jeffi/shared/protocol";

export interface AppletModelView {
	name: string;
	/** Its own model, and that one cannot run any more. */
	gone: boolean;
	levels: ThinkingLevelName[];
}

export function modelView({ ownModel }: Pick<AppletDetail, "ownModel">, chatModels: ChatModels): AppletModelView {
	const find = (pick: ModelPick) => chatModels.catalog.find((m) => m.provider === pick.provider && m.id === pick.modelId);
	const model = find(ownModel ?? chatModels.default);
	const levels = model?.thinkingLevels ?? [];
	if (!ownModel) return { name: `Default (${chatModels.default.name})`, gone: false, levels };
	return { name: model?.name ?? ownModel.name, gone: model === undefined, levels };
}

/** The own model that is gone, to say so above every tab of an applet that uses one. */
export const goneModel = (detail: Pick<AppletDetail, "ownModel" | "ai">, chatModels: ChatModels | undefined): string | undefined =>
	detail.ai && detail.ownModel && chatModels && modelView(detail, chatModels).gone ? detail.ownModel.name : undefined;

/** What the row's effort select sends: the effort alone, so the model stays as it is. */
export const effortChange = (value: string): { thinking: ThinkingLevelName | null } => ({ thinking: (value || null) as ThinkingLevelName | null });
