/**
 * A notification to a phone, the one `ha_control` call without an entity or area: `notify.mobile_app_<device>` with a
 * message and maybe a title. The Home Assistant app reads more than text in a notification (commands, buttons, links,
 * pictures), so nothing else is possible here. What is refused is the same before asking and when it runs.
 */
import type { ApprovalChange } from "@jeffi/shared/protocol";
import type { ToolCard } from "../approvals/gate.ts";
import type { HaClient } from "./client.ts";
import { type ControlArgs, fence, ids, notConnected, readService, Refusal } from "./tool-support.ts";

const MESSAGE_MAX = 1000;
const TITLE_MAX = 100;

export interface Notification {
	/** The service without its domain: `mobile_app_<device>`. */
	service: string;
	data: { message: string; title?: string };
}

/** A title or message: within its length, and the same after redaction, so the card never shows something else than is sent. */
function text(key: "message" | "title", value: unknown, min: number, max: number, redact: (text: string) => string): string {
	const length = typeof value === "string" ? [...value].length : -1;
	if (typeof value !== "string" || length < min || length > max) throw new Refusal(`\`data.${key}\` must be a text of ${min === 0 ? "at most" : `${min} to`} ${max} characters`);
	if (redact(value) !== value) throw new Refusal(`\`data.${key}\` holds something that reads as a secret, so it is not sent`);
	return value;
}

/** Everything that can be refused without asking Home Assistant. */
function readNotification(args: ControlArgs, redact: (text: string) => string): Notification {
	const { name } = readService(args);
	if (!/^mobile_app_[a-z0-9_]+$/.test(name)) throw new Refusal(`\`notify.${name}\` is not available here: only a phone's \`notify.mobile_app_<device>\`, or \`notify.send_message\` on a notify entity`);
	if (ids(args.entity_id).length > 0 || ids(args.area_id).length > 0) throw new Refusal(`\`notify.${name}\` takes no entity_id and no area_id`);
	const data = args.data ?? {};
	const extra = Object.keys(data).find((key) => key !== "message" && key !== "title");
	if (extra !== undefined) throw new Refusal(`\`data.${extra}\` is not possible: only \`message\` and \`title\` are possible here`);
	const message = text("message", data.message, 1, MESSAGE_MAX, redact);
	if (message.trim() === "") throw new Refusal("`data.message` is empty");
	if (/^(\S*_\S*|tts)$/i.test(message.trim())) throw new Refusal("the phone could take this message as a command; write it as a sentence");
	return { service: name, data: { message, ...(data.title === undefined ? {} : { title: text("title", data.title, 0, TITLE_MAX, redact) }) } };
}

/** The notification of a call, checked, with a service Home Assistant has now. */
export async function checkNotification(ha: HaClient, args: ControlArgs, redact: (text: string) => string): Promise<Notification> {
	const note = readNotification(args, redact);
	const has = () => ha.notifyServices().includes(note.service);
	if (!has()) await ha.loadServices();
	if (has()) return note;
	const phones = ha.notifyServices().filter((s) => s.startsWith("mobile_app_"));
	const there = phones.length === 0 ? "It has no phone to notify." : `The phones it has:\n${fence("services", phones.map((s) => `notify.${s}`).join("\n"))}`;
	throw new Refusal(`Home Assistant has no service \`notify.${note.service}\`. ${there}`);
}

/** The approval card: the phone in words, and the whole title and message. */
export async function notificationCard(ha: HaClient, args: ControlArgs, redact: (text: string) => string): Promise<ToolCard> {
	let note: Notification;
	try {
		if (!ha.status().connected) throw new Refusal(notConnected(ha));
		note = await checkNotification(ha, args, redact);
	} catch (error) {
		return { refuse: `Not sent: ${(error as Error).message}` };
	}
	const { title, message } = note.data;
	const phone = note.service.slice("mobile_app_".length).replace(/_/g, " ");
	const changes: ApprovalChange[] = [...(title === undefined ? [] : [{ where: "Title", after: title }]), { where: "Message", after: message }];
	return { home: { line: `Send a notification to the phone “${phone}” (notify.${note.service})`, always: "message" }, changes, whole: true };
}
