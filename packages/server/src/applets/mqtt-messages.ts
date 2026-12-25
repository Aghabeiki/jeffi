/**
 * What an applet looks like on MQTT, without sending anything: the topics, the one device message Home Assistant makes
 * the entities from (its MQTT discovery), the one state message they read, and the answer about a run.
 */
import type { HaApplet, HaEntity } from "./ha-entities.ts";
import { type FinishedData } from "./triggers.ts";

/** No message is larger: Home Assistant passes each one on to Jeffi, and one of 4 MB would close that connection. */
export const MESSAGE_MAX_BYTES = 32 * 1024;
export const NUMBER_LIMIT = 1_000_000_000;
export const TEXT_MAX = 255;

export function mqttTopics(install: string) {
	const base = `jeffi/${install}`;
	const node = `jeffi_${install}`;
	return {
		node,
		/** This install's own topic, above all of them. */
		base,
		/** Everything Jeffi and its callers write under. */
		all: `${base}/#`,
		devices: `homeassistant/device/${node}/+/config`,
		status: `${base}/status`,
		finished: `${base}/finished`,
		state: (slug: string) => `${base}/${slug}/state`,
		config: (slug: string) => `homeassistant/device/${node}/${slug}/config`,
		answer: (slug: string, id: string) => `${base}/${slug}/answer/${id}`,
		command: (slug: string, rest: string) => `${base}/${slug}/${rest}`,
		/** What a topic of ours is for; undefined for any other. */
		read(topic: string): { kind: "press" | "input" | "run"; slug: string; key: string } | { kind: "retained" } | undefined {
			if (topic === `${base}/status`) return { kind: "retained" };
			const device = /^homeassistant\/device\/([^/]+)\/[a-z0-9_]+\/config$/.exec(topic);
			if (device !== null) return device[1] === node ? { kind: "retained" } : undefined;
			if (!topic.startsWith(`${base}/`)) return undefined;
			const found = /^([a-z0-9_]{1,100})\/(?:(state)|(answer)\/[A-Za-z0-9_-]{1,64}|(run)|(press|input)\/([a-z0-9_]{1,40}))$/.exec(topic.slice(base.length + 1));
			if (found === null) return undefined;
			const [, slug, state, answer, run, kind, key] = found;
			if (state !== undefined || answer !== undefined) return { kind: "retained" };
			return run === undefined ? { kind: kind as "press" | "input", slug: slug!, key: key! } : { kind: "run", slug: slug!, key: "" };
		},
	};
}

export type MqttTopics = ReturnType<typeof mqttTopics>;

const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const componentOf = ({ kind, key }: HaEntity) => `${kind}_${key}`;

function componentConfig(topics: MqttTopics, slug: string, entity: HaEntity): Record<string, unknown> {
	const cid = componentOf(entity);
	const command = (rest: string) => ({ command_topic: topics.command(slug, rest) });
	/** A template only ever names our own key: what an applet wrote is data in the state message, never a template. */
	const value = { value_template: `{{ value_json.v.${cid} }}`, json_attributes_topic: topics.state(slug), json_attributes_template: `{{ value_json.a.${cid} | default({}) | tojson }}` };
	const common = { platform: entity.kind, unique_id: `${topics.node}_${entity.id}`, default_entity_id: entity.id, name: entity.name };
	switch (entity.kind) {
		case "button":
			return { ...common, ...command(`press/${entity.key}`), payload_press: "PRESS" };
		case "number":
			return { ...common, ...value, ...command(`input/${entity.key}`), min: -NUMBER_LIMIT, max: NUMBER_LIMIT, step: 0.001, mode: "box", ...(entity.unit === undefined ? {} : { unit_of_measurement: entity.unit }) };
		case "text":
			return { ...common, ...value, ...command(`input/${entity.key}`), max: TEXT_MAX };
		case "select":
			return { ...common, ...value, ...command(`input/${entity.key}`), options: entity.options };
		case "binary_sensor":
			// A boolean renders as Python writes it; a sensor never written renders "None", which reads as unknown.
			return { ...common, ...value, payload_on: "True", payload_off: "False", ...(entity.key === "problem" ? { device_class: "problem" } : {}) };
		default:
			return { ...common, ...value };
	}
}

/**
 * The two retained messages of one applet. A state that is too large goes out without its attributes; a message that
 * is still too large is undefined, and is not sent.
 */
export function deviceMessages(topics: MqttTopics, { slug, name, entities }: HaApplet): { config: string | undefined; state: string | undefined } {
	const config = JSON.stringify({
		device: { identifiers: [`${topics.node}_${slug}`], name: `Jeffi · ${name}`, manufacturer: "Jeffi" },
		origin: { name: "Jeffi" },
		availability_topic: topics.status,
		state_topic: topics.state(slug),
		components: Object.fromEntries(entities.map((entity) => [componentOf(entity), componentConfig(topics, slug, entity)])),
	});
	const v = Object.fromEntries(entities.filter((e) => e.kind !== "button").map((e) => [componentOf(e), e.value]));
	const a = Object.fromEntries(entities.flatMap((e) => (e.attributes === undefined ? [] : [[componentOf(e), e.attributes]])));
	let state = JSON.stringify({ v, a });
	if (bytes(state) > MESSAGE_MAX_BYTES) state = JSON.stringify({ v, a: {} });
	const fits = (text: string) => (bytes(text) > MESSAGE_MAX_BYTES ? undefined : text);
	return { config: fits(config), state: fits(state) };
}

/** A run that ended, or the refusal of a call; a result that is too large becomes an error that gives its size. */
export function runMessage(data: FinishedData | { applet: string; ok: false; error: string }): string {
	const message = JSON.stringify(data);
	const size = bytes(message);
	if (size <= MESSAGE_MAX_BYTES) return message;
	const { applet } = data;
	return JSON.stringify({ applet, ...("run_id" in data ? { run_id: data.run_id } : {}), ok: false, error: `the result is too large: ${size} bytes, at most ${MESSAGE_MAX_BYTES}` });
}
