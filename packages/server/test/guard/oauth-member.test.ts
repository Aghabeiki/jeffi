/**
 * The member hook for MCP servers each person signs in to (guard.setOAuthMcpTool): admins and members who are identified may
 * call those tools, `mcp_output_read` and `tool_search` in personal chats, household chats and linked-speaker voice; nobody
 * else gets any other non-Home-Assistant tool, and `restricted` accounts get none of them.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Json } from "@jeffi/shared/protocol";
import { createGuard } from "../../src/guard/index.ts";
import type { ActorGuardPolicy, GuardInput } from "../../src/guard/types.ts";

const person = (id: number, over: Partial<ActorGuardPolicy> = {}): ActorGuardPolicy => ({ userId: id, role: "member", allowedAreas: [], allowedDomains: [], canLocks: false, canAutomations: false, ...over });
const actors = new Map<number, ActorGuardPolicy>([
	[1, person(1, { role: "admin" })],
	[2, person(2)],
	[3, person(3, { role: "restricted", allowedAreas: ["kitchen"] })],
	[4, person(4, { disabled: true })],
]);
const OAUTH_TOOLS = new Set(["mcp__notion__search", "mcp__notion__create_page"]);
const dir = mkdtempSync(join(tmpdir(), "oauth-member-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const options = { auditDir: join(dir, "audit"), policy: { tools: { "mcp__notion__search": "read", "mcp__github__list": "read" } } };

const wired = createGuard(options);
wired.setActorPolicy?.((id) => actors.get(id));
wired.setOAuthMcpTool?.((tool) => OAUTH_TOOLS.has(tool));
const unwired = createGuard(options);
unwired.setActorPolicy?.((id) => actors.get(id));

const input = (tool: string, over: Partial<GuardInput> = {}, args: Json = {}): GuardInput => ({ tool, arguments: args, origin: "interactive", conversationId: "c", callId: "k", ...over });
const verdict = (tool: string, over: Partial<GuardInput> = {}, guard = wired) => guard.evaluate(input(tool, over));

describe("OAuth MCP tools for people who are not admins", () => {
	it("a member may call a per-person OAuth tool in their own chat; a stdio or shared-credential MCP tool stays out", () => {
		expect(verdict("mcp__notion__search", { userId: 2 })).toMatchObject({ action: "allow", class: "read" });
		for (const tool of ["mcp__github__list", "mcp__other__tool", "bash", "memory_save"]) {
			expect(verdict(tool, { userId: 2 }), tool).toMatchObject({ action: "deny", rule: "actor.tool" });
		}
	});

	it("the helpers every OAuth tool needs are open too: mcp_output_read and tool_search", () => {
		for (const tool of ["mcp_output_read", "tool_search"]) expect(verdict(tool, { userId: 2 }).rule, tool).not.toMatch(/^actor\./);
	});

	it("works in a household chat and in a linked speaker's voice turn, for a member and for an admin", () => {
		for (const userId of [1, 2]) {
			expect(verdict("mcp__notion__search", { userId, household: true }), `household ${userId}`).toMatchObject({ action: "allow" });
			expect(verdict("mcp__notion__search", { userId, voice: true }), `voice ${userId}`).toMatchObject({ action: "allow" });
		}
		// the HA-only limit of those chats still holds for everything else
		expect(verdict("hosts", { userId: 1, household: true })).toMatchObject({ action: "deny", rule: "actor.tool" });
		expect(verdict("mcp__github__list", { userId: 2, voice: true })).toMatchObject({ action: "deny", rule: "actor.tool" });
	});

	it("restricted accounts never get them, nor does a disabled or unknown account", () => {
		for (const tool of ["mcp__notion__search", "mcp_output_read", "tool_search"]) expect(verdict(tool, { userId: 3 }), tool).toMatchObject({ action: "deny", rule: "actor.tool" });
		expect(verdict("mcp__notion__search", { userId: 4 }).rule).toBe("actor.disabled");
		expect(verdict("mcp__notion__search", { userId: 99 }).rule).toBe("actor.disabled");
	});

	it("a room satellite with no linked person (no userId) gets nothing beyond its own area's Home Assistant tools", () => {
		expect(verdict("mcp__notion__search", { satelliteAreaId: "kitchen", voice: true })).toMatchObject({ action: "deny", rule: "actor.tool" });
		expect(verdict("tool_search", { satelliteAreaId: "kitchen", voice: true })).toMatchObject({ action: "deny", rule: "actor.tool" });
	});

	it("approval classes are unchanged: the person gets the verdict the policy gives the tool, the same as an admin", () => {
		for (const tool of ["mcp__notion__search", "mcp__notion__create_page", "mcp_output_read"]) {
			const member = verdict(tool, { userId: 2 });
			const admin = verdict(tool, { userId: 1 });
			expect({ tool, ...member }).toEqual({ tool, ...admin });
		}
		// an unlabelled write-ish tool still asks (and is refused unattended), for a member as for an admin
		expect(verdict("mcp__notion__create_page", { userId: 2 })).toMatchObject({ action: "ask" });
		expect(verdict("mcp__notion__create_page", { userId: 2, origin: "unattended" })).toMatchObject({ action: "deny" });
	});

	it("without the hook wired (or with an unowned run) nothing opens: members are refused, and a run with no person is not sandboxed by the actor check", () => {
		expect(verdict("mcp__notion__search", { userId: 2 }, unwired)).toMatchObject({ action: "deny", rule: "actor.tool" });
		expect(verdict("mcp_output_read", { userId: 2 }, unwired)).toMatchObject({ action: "deny", rule: "actor.tool" });
		// no userId: the actor sandbox does not apply; the tool itself refuses a run with no person (src/mcp/manager.ts)
		expect(verdict("mcp__notion__search", {}).rule).not.toMatch(/^actor\./);
	});
});
