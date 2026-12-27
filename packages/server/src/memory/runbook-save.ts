/**
 * `runbook_save`: the agent writes one of the owner's runbooks, only through its approval card. A runbook is a standing
 * instruction to the agent, so text from a page or a log must never become one unread: the guard asks every time and
 * only for an admin's own chat (guard/actor.ts), the card shows the whole text before and after, and what is saved is
 * what the card showed, or nothing.
 */
import { createHash } from "node:crypto";
import type { ActorView, ToolInfo } from "@jeffi/shared/protocol";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { CALL_MEMO } from "../approvals/call-context.ts";
import { holdsInvisible } from "../approvals/card-changes.ts";
import type { StoredApprovalRequest, ToolCard } from "../approvals/gate.ts";
import { memoizedRun } from "../approvals/run-ref.ts";
import { ConversationMetaDoc } from "../harness/docs.ts";
import { checkRunbook, type CustomRunbook, RunbookError, type SkillsLibrary } from "./skills.ts";

export const RUNBOOK_SAVE = "runbook_save";
/** Much less than Settings allows: a person has to read all of it on a card. */
const MAX_SAVED_BYTES = 16 * 1024;

interface Plan {
	book: Omit<CustomRunbook, "updatedAt">;
	/** The custom runbook it replaces. */
	old: CustomRunbook | undefined;
}

/** What identifies the runbook under a name as it is now, "new" without one: a change while a card waits is seen by it. */
function stateOf(book: CustomRunbook | undefined): string {
	return book === undefined ? "new" : createHash("sha256").update(JSON.stringify([book.description, book.body])).digest("hex");
}

/** Every refusal of a save, for the card and again for the call. */
function plan(skills: SkillsLibrary, raw: Record<string, unknown>, redact: (text: string) => string): Plan {
	const book = checkRunbook(raw);
	if (skills.ships(book.name)) throw new RunbookError(`"${book.name}" is the name of a built-in or package runbook; choose another name`);
	for (const [what, given] of [["description", raw.description], ["text", raw.body]] as const) {
		const text = String(given).replace(/\r\n/g, "\n");
		if (holdsInvisible(text)) throw new RunbookError(`the ${what} holds invisible or control characters; write it without them`);
		if (redact(text) !== text) throw new RunbookError(`the ${what} holds something that reads as a secret; a runbook must not hold one (say where to find it instead)`);
	}
	if (Buffer.byteLength(book.body, "utf8") > MAX_SAVED_BYTES) throw new RunbookError("the runbook text is over 16 KB, too long to approve on a card; the owner can write it in Settings → Runbooks");
	const old = skills.custom().find((c) => c.name === book.name);
	if (old !== undefined && Buffer.byteLength(old.body, "utf8") > MAX_SAVED_BYTES) throw new RunbookError(`the runbook "${book.name}" is over 16 KB, so it cannot be shown whole on a card; the owner can edit it in Settings → Runbooks`);
	if (old !== undefined && old.description === book.description && old.body === book.body) throw new RunbookError(`the runbook "${book.name}" already says exactly this`);
	return { book, old };
}

/** The approval card of a save: the whole description and text, before and after. */
export function runbookCard(skills: SkillsLibrary, args: Record<string, unknown>, redact: (text: string) => string): ToolCard {
	let made: Plan;
	try {
		made = plan(skills, args, redact);
	} catch (error) {
		if (!(error instanceof RunbookError)) throw error;
		return { refuse: `Not saved: ${error.message}.` };
	}
	const { book, old } = made;
	const change = (where: string, before: string | undefined, after: string) => ({
		where,
		...(before === undefined ? {} : { before }),
		after,
		...(before === after ? { unchanged: true as const } : {}),
	});
	return {
		summary: `${old === undefined ? "New runbook" : "Replace runbook"} ${book.name}`,
		changes: [change("Description", old?.description, book.description), change("Text", old?.body, book.body)],
		whole: true,
		seen: stateOf(old),
	};
}

export interface RunbookSaveOptions {
	skills: SkillsLibrary;
	/** The enabled account behind a user id. */
	actor: (userId: number) => Pick<ActorView, "username" | "role"> | undefined;
	redact: (text: string) => string;
	/** One line of the audit log, as a save in Settings writes it. */
	audit: (note: string, conversationId: string, callId: string) => void;
}

export function createRunbookSaveExtension(options: RunbookSaveOptions): Extension {
	const { skills } = options;
	const save = defineTool({
		name: RUNBOOK_SAVE,
		deferred: true,
		description:
			"Save one of the owner's runbooks (a new one, or replace the one of that name) when the owner asks for it or agrees. They read the whole text and approve it first. At most 16 KB of markdown; no secrets.",
		parameters: obj({
			name: str({ description: "Lowercase letters, digits and dashes; not a built-in's name" }),
			description: str({ description: "One line saying when to use it" }),
			body: str({ description: "The whole runbook, in markdown" }),
		}),
		async execute(args, api, context) {
			// The guard decides who may save; what can be seen from here is checked again.
			const meta = await api.snapshot(ConversationMetaDoc, api.conversationId, context);
			const run = await memoizedRun(api, context);
			const person = run?.userId === undefined ? undefined : options.actor(run.userId);
			if (meta?.origin !== "interactive" || meta.kind === "subagent" || meta.visibility === "household" || run?.satelliteAreaId !== undefined || person?.role !== "admin") {
				throw new RunbookError("Only an admin's own chat can save a runbook.");
			}
			const card = await api.memo<JsonValue>(CALL_MEMO.request, context);
			const seen = (card as unknown as StoredApprovalRequest | undefined)?.seen;
			if (seen === undefined) throw new RunbookError("Nobody was asked about this runbook, so it is not saved.");
			const { book, old } = plan(skills, args, options.redact);
			if (stateOf(old) !== seen) throw new RunbookError(`The runbook "${book.name}" changed while the approval waited, so nothing was saved. Read it again and ask anew.`);
			skills.save(book);
			const how = old === undefined ? "new" : "replaced";
			options.audit(`${person.username} saved Runbooks settings from a chat (${book.name}: ${how})`, String(api.conversationId), String(api.callId));
			const info: ToolInfo = { memory: { kind: "skill", skill: book.name, action: "save" } };
			return { output: [{ type: "text" as const, text: `Saved the runbook ${book.name} (${how}).` }], details: { info: info as unknown as JsonValue } };
		},
	});
	return defineExtension({ name: "jeffi-runbooks", tools: [save] });
}
