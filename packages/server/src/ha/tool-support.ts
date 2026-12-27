/**
 * What the Home Assistant tools share: the refusal error (shown to the model as `Failed: …`), the untrusted fence around
 * what Home Assistant says, the result shape, and the id patterns.
 */
import type { JsonValue } from "@earendil-works/chord/json";
import type { Json } from "@jeffi/shared/protocol";
import { serviceOf } from "../guard/actor.ts";
import { wrapUntrusted } from "../guard/untrusted.ts";
import type { HaClient } from "./client.ts";

export const ENTITY_ID = /^[a-z0-9_]+\.[a-z0-9_]+$/;
export const CONFIG_ID = /^[A-Za-z0-9_-]{1,128}$/;
export const CONFIG_KINDS = { automation: "automation", script: "script", scene: "scene" } as const;
export type ConfigKind = keyof typeof CONFIG_KINDS;

export const TEXT_MAX = 14_000;

export class Refusal extends Error {}

/** Why Home Assistant cannot be used now. */
export function notConnected(ha: Pick<HaClient, "status"> | undefined): string {
	const error = ha?.status().error;
	return `Home Assistant is not connected${error === undefined ? "" : ` (${error})`}. Ask an admin to check Settings → Home Assistant.`;
}

export const infoOf = (ha: Record<string, unknown>) => ({ info: { ha } as unknown as JsonValue });

/** Home Assistant's own text inside the untrusted fence; the cut notice is the harness's, outside it. */
export function fence(kind: string, body: string): string {
	const fenced = wrapUntrusted(`home-assistant:${kind}`, body.length > TEXT_MAX ? body.slice(0, TEXT_MAX) : body);
	return body.length > TEXT_MAX ? `${fenced}\n(cut at ${TEXT_MAX} characters; narrow the request)` : fenced;
}

export type ToolExtra = { isError?: boolean; image?: { data: string; mimeType: string } };

const NAME = /^[a-z0-9_]+$/;
/** Targets and their ids are never taken from `data`. */
const FORBIDDEN_DATA_KEYS = ["device_id", "floor_id", "label_id", "entity_id", "area_id"];

export const ids = (value: string | string[] | undefined): string[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

export interface ControlArgs {
	domain?: string | undefined;
	service: string;
	entity_id?: string | string[] | undefined;
	area_id?: string | string[] | undefined;
	data?: Record<string, unknown> | undefined;
}

/** The domain and service of an `ha_control` call, or why they are none. */
export function readService(args: ControlArgs): { domain: string; name: string } {
	const { domain, name, prefix } = serviceOf(args as unknown as Json);
	if (prefix !== undefined && args.domain !== undefined && prefix !== domain) throw new Refusal("`domain` and the domain in `service` differ");
	if (!NAME.test(domain) || !NAME.test(name) || args.service.trim().startsWith(".")) throw new Refusal("give a domain and a service, e.g. domain `light`, service `turn_on`");
	return { domain, name };
}

/** What an `ha_control` call calls and on what: the one reading of its arguments, for the tool and for its approval card. */
export function parseControl(args: ControlArgs): { domain: string; name: string; entityIds: string[]; areaIds: string[] } {
	const { domain, name } = readService(args);
	const entityIds = ids(args.entity_id).map((id) => id.trim().toLowerCase());
	const areaIds = ids(args.area_id).map((id) => id.trim().toLowerCase());
	if (entityIds.some((id) => !ENTITY_ID.test(id))) throw new Refusal("entity_id must look like `light.kitchen`");
	if (entityIds.length === 0 && areaIds.length === 0) throw new Refusal("name an entity_id or an area_id");
	const badKey = Object.keys(args.data ?? {}).find((k) => FORBIDDEN_DATA_KEYS.includes(k));
	if (badKey !== undefined) throw new Refusal(`\`data.${badKey}\` is not allowed: name targets in \`entity_id\` / \`area_id\` only`);
	return { domain, name, entityIds, areaIds };
}

/** The tool result builder: the text is redacted, the details ride along. */
export function makeResult(redact: (text: string) => string) {
	return (text: string, details: Record<string, JsonValue> = {}, extra: ToolExtra = {}) => ({
		output: [{ type: "text" as const, text: redact(text) }, ...(extra.image === undefined ? [] : [{ type: "image" as const, ...extra.image }])],
		details: details as JsonValue,
		...(extra.isError ? { isError: true } : {}),
	});
}

export type ResultFn = ReturnType<typeof makeResult>;
export type ToolResult = ReturnType<ResultFn>;
