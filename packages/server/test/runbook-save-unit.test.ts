/** `runbook_save`: who may, what the card shows and refuses, and that only what the card showed is saved. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CALL_MEMO } from "../src/approvals/call-context.ts";
import { compileOwnerPolicy } from "../src/config/policy.ts";
import { createGuard } from "../src/guard/index.ts";
import { defaultPolicyDoc, type Policy } from "../src/guard/policy.ts";
import { redactText } from "../src/guard/redact.ts";
import type { ActorGuardPolicy, GuardInput } from "../src/guard/types.ts";
import { createRunbookSaveExtension, runbookCard } from "../src/memory/runbook-save.ts";
import { RUNBOOKS_SECTION, SkillsLibrary } from "../src/memory/skills.ts";
import { SettingsStore } from "../src/store/settings.ts";
import { saveRunbook } from "./library-helpers.ts";

const account = (userId: number, role: ActorGuardPolicy["role"], disabled = false): ActorGuardPolicy => ({ userId, role, disabled, allowedAreas: [], allowedDomains: [], canLocks: true, canAutomations: true });
const ACCOUNTS = [account(1, "admin"), account(2, "member"), account(3, "restricted"), account(4, "admin", true)];

const policy = (change: (doc: ReturnType<typeof defaultPolicyDoc>) => void = () => undefined): Policy => {
	const doc = defaultPolicyDoc();
	change(doc);
	return compileOwnerPolicy(doc);
};
function guardOn(active: Policy) {
	const guard = createGuard({ source: () => active, auditDir: join(mkdtempSync(join(tmpdir(), "runbook-guard-")), "audit") });
	guard.setActorPolicy!((id) => ACCOUNTS.find((a) => a.userId === id));
	return guard;
}
const input = (over: Partial<GuardInput> = {}): GuardInput => ({ tool: "runbook_save", arguments: {}, origin: "interactive", userId: 1, conversationId: "c", callId: "k", ...over });

describe("the guard asks for every save, and only of an admin's own chat", () => {
	const guard = guardOn(policy());

	it("asks an admin, as destructive", () => {
		expect(guard.evaluate(input())).toMatchObject({ action: "ask", class: "destructive", rule: "actor.runbook-save" });
	});

	it.each<[string, Partial<GuardInput>]>([
		["an unattended run", { origin: "unattended" }],
		["a sub-agent", { subagent: true }],
		["a household chat", { household: true }],
		["a room speaker", { satelliteAreaId: "kitchen" }],
		["a member", { userId: 2 }],
		["a restricted account", { userId: 3 }],
		["a disabled admin", { userId: 4 }],
		["an unknown account", { userId: 9 }],
		["no known person", { userId: undefined }],
	])("refuses %s", (_who, over) => {
		expect(guard.evaluate(input(over))).toMatchObject({ action: "deny", rule: "actor.tool" });
	});

	it("still asks where the owner's policy allows it, and stays denied where the policy denies it", () => {
		const allowing = policy((doc) => void (doc.interactive.destructive = { prod: "allow", staging: "allow", lab: "allow" }));
		expect(guardOn(allowing).evaluate(input())).toMatchObject({ action: "ask", rule: "actor.runbook-save" });
		const denying = policy((doc) => void (doc.interactive.destructive = { prod: "deny", staging: "deny", lab: "deny" }));
		expect(guardOn(denying).evaluate(input()).action).toBe("deny");
	});
});

let store: SettingsStore;
let skills: SkillsLibrary;
beforeEach(() => {
	store = SettingsStore.open(mkdtempSync(join(tmpdir(), "runbook-save-")));
	skills = new SkillsLibrary(store);
});
afterEach(() => store.close());

const book = (over: Record<string, unknown> = {}) => ({ name: "evening-check", description: "When the day ends.", body: "1. Look at the doors.", ...over });
const card = (over: Record<string, unknown> = {}) => runbookCard(skills, book(over), redactText);

describe("the card", () => {
	it("shows the whole description and text of a new runbook, as they will be saved", () => {
		expect(card({ description: "  When the\n day ends. ", body: "1. Look.\r\n2. Lock.\n\n" })).toMatchObject({
			summary: "New runbook evening-check",
			whole: true,
			seen: "new",
			changes: [
				{ where: "Description", after: "When the day ends." },
				{ where: "Text", after: "1. Look.\n2. Lock." },
			],
		});
	});

	it("shows before and after of a replacement, and marks what stays", () => {
		saveRunbook(store, book());
		const made = card({ body: "1. Look at the windows." });
		expect(made.summary).toBe("Replace runbook evening-check");
		expect(made.changes).toEqual([
			{ where: "Description", before: "When the day ends.", after: "When the day ends.", unchanged: true },
			{ where: "Text", before: "1. Look at the doors.", after: "1. Look at the windows." },
		]);
		expect(made.seen).not.toBe("new");
	});

	it.each<[string, Record<string, unknown>, RegExp]>([
		["a built-in's name", { name: "disk-full-triage" }, /built-in or package/],
		["a bad name", { name: "Evening Check" }, /lowercase/],
		["a long text", { body: "é".repeat(8 * 1024 + 1) }, /over 16 KB/],
		["a secret in the text", { body: "password=hunter2" }, /text holds something that reads as a secret/],
		["a secret in the description", { description: "Use token=abcdef123456" }, /description holds something that reads as a secret/],
		["a hidden character in the text", { body: "Look\u200b at the doors." }, /text holds invisible/],
		["a direction mark in the description", { description: "When \u202Ethe day ends." }, /description holds invisible/],
		["a byte order mark that trimming would drop", { body: "\uFEFFLook." }, /invisible/],
	])("refuses %s", (_what, over, reason) => {
		const made = card(over);
		expect(made.refuse).toMatch(reason);
		expect(made.changes).toBeUndefined();
	});

	it("takes exactly 16 KB, and refuses the name of a package's runbook", () => {
		expect(card({ body: "x".repeat(16 * 1024) }).refuse).toBeUndefined();
		skills.setPackageSkills([{ name: "from-package", description: "d", source: "package" }]);
		expect(card({ name: "from-package" }).refuse).toMatch(/built-in or package/);
	});

	it("refuses to replace a text that would not fit on the card, and a save that changes nothing", () => {
		saveRunbook(store, book({ body: "x".repeat(16 * 1024 + 1) }));
		expect(card().refuse).toMatch(/cannot be shown whole/);
		saveRunbook(store, book({ name: "same" }));
		expect(card({ name: "same" }).refuse).toMatch(/already says exactly this/);
	});
});

/** The tool with a call whose conversation, run and card the test sets. */
function tool(options: { meta?: Record<string, unknown>; run?: Record<string, unknown>; role?: string; seen?: string | null } = {}) {
	const audit: string[] = [];
	const extension = createRunbookSaveExtension({
		skills,
		actor: () => (options.role === "gone" ? undefined : { username: "ada", role: (options.role ?? "admin") as never }),
		redact: redactText,
		audit: (note) => audit.push(note),
	});
	const seen = options.seen === undefined ? "new" : options.seen;
	const memos: Record<string, unknown> = {
		[CALL_MEMO.run]: { entry: 1, userId: 1, ...options.run },
		...(seen === null ? {} : { [CALL_MEMO.request]: { seen } }),
	};
	const api = { conversationId: 7, callId: "k", snapshot: async () => ({ origin: "interactive", kind: "chat", ...options.meta }), memo: async (name: string) => memos[name] };
	const save = (args: Record<string, unknown> = book()) => extension.tools![0]!.execute!(args as never, api as never, {} as never);
	return { save, audit };
}

describe("the tool", () => {
	it("saves what the card showed, leaves the others, tells the open pages and notes the person", async () => {
		saveRunbook(store, book({ name: "other" }), { now: 5 });
		let told = 0;
		skills.onSave(() => told++);
		const seen = card().seen!;
		const { save, audit } = tool({ seen });
		await save();
		expect(skills.custom().map((c) => [c.name, c.body])).toEqual([["other", "1. Look at the doors."], ["evening-check", "1. Look at the doors."]]);
		expect(skills.index()).toContain("- evening-check: When the day ends.");
		expect(audit).toEqual(["ada saved Runbooks settings from a chat (evening-check: new)"]);
		expect(told).toBe(1);

		const next = book({ name: "other", body: "Changed." });
		const replace = tool({ seen: runbookCard(skills, next, redactText).seen! });
		await replace.save(next);
		expect(skills.custom().map((c) => [c.name, c.body])).toEqual([["other", "Changed."], ["evening-check", "1. Look at the doors."]]);
		expect(replace.audit).toEqual(["ada saved Runbooks settings from a chat (other: replaced)"]);
	});

	it("saves nothing when the runbook changed while the card waited", async () => {
		const seen = card().seen!;
		saveRunbook(store, book({ body: "The owner's own text." }));
		await expect(tool({ seen }).save()).rejects.toThrow(/changed while the approval waited/);
		expect(skills.custom()[0]!.body).toBe("The owner's own text.");
		const replacing = runbookCard(skills, book(), redactText).seen!;
		saveRunbook(store, book({ body: "Edited again." }), { original: "evening-check" });
		await expect(tool({ seen: replacing }).save()).rejects.toThrow(/changed while the approval waited/);
	});

	it("saves nothing without a card", async () => {
		await expect(tool({ seen: null }).save()).rejects.toThrow(/Nobody was asked/);
		expect(store.revision(RUNBOOKS_SECTION)).toBe(0);
	});

	it.each<[string, Parameters<typeof tool>[0]]>([
		["an unattended run", { meta: { origin: "unattended" } }],
		["a sub-agent", { meta: { kind: "subagent" } }],
		["a household chat", { meta: { visibility: "household" } }],
		["a room speaker", { run: { satelliteAreaId: "kitchen" } }],
		["no known person", { run: { userId: undefined } }],
		["a member", { role: "member" }],
		["an account that is gone", { role: "gone" }],
	])("saves nothing for %s", async (_who, options) => {
		await expect(tool(options).save()).rejects.toThrow(/Only an admin's own chat/);
		expect(store.revision(RUNBOOKS_SECTION)).toBe(0);
	});

	it("checks the text again when it runs", async () => {
		await expect(tool().save(book({ body: "password=hunter2" }))).rejects.toThrow(/secret/);
		await expect(tool().save(book({ name: "jeffi-setup" }))).rejects.toThrow(/built-in/);
		expect(store.revision(RUNBOOKS_SECTION)).toBe(0);
	});
});
