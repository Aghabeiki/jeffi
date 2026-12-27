/**
 * Security-critical server wiring unit tests (< 1000 ms, hermetic):
 * - Boot order: actor, HA entity, and OAuth MCP guard hooks wired BEFORE `harness.resume()`.
 * - Member sandbox (`AgentState.tools`): `tool_search` in a member chat never sees `vault_*`, `admin_*`, `skill_read`,
 *   stdio MCP, shared-credential HTTP MCP, or `web_access` tools, yet finds the person's OAuth tool and `mcp_output_read`;
 *   `tool_search`-loaded OAuth tools survive `touch()`, and disappear when the server is removed or the user is demoted;
 *   `restricted` accounts and unlinked room satellites never get `tool_search`, `mcp_output_read`, or OAuth tools.
 * - Member-mode `mcp_guidance`: lists only OAuth servers (never stdio, shared HTTP, or `web_access`), and omits guidance
 *   for `restricted` users and unlinked satellites.
 * - `KnownSecrets` redaction refreshes immediately when `McpOAuthStore` saves OAuth tokens.
 * - OAuth tool calls without a run user are refused.
 * - Guard protected paths include `<data>/mcp/config` (`readForbidden: true`) and `<data>/mcp` (write-protected).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import type { Tool as McpTool } from "@earendil-works/pi-mcp";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { AuthStore } from "../src/auth/store.ts";
import { builtinProtectedPaths, loadGuard } from "../src/config/guard.ts";
import { createPromptExtension } from "../src/harness/prompt.ts";
import { AgentRuntime } from "../src/harness/runtime.ts";
import { oauthTarget } from "../src/mcp/oauth-tools.ts";
import { VAULT_SECTION } from "../src/vault/settings.ts";
import { fauxModels, localHosts, testConfig } from "./helpers.ts";

const mcpTool = (name: string, description: string): McpTool =>
	({ name, description, inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }) as McpTool;

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeDir(): string {
	const d = mkdtempSync(join(tmpdir(), "jeffi-sec-wiring-"));
	dirs.push(d);
	return d;
}

describe("security-critical runtime, guard and member sandbox wiring", () => {
	it("protects <data>/mcp/config (readForbidden) and <data>/mcp against writes", async () => {
		const dataDir = makeDir();
		const paths = builtinProtectedPaths({ dataDir, hosts: [] });
		expect(paths).toContainEqual(expect.objectContaining({ path: join(dataDir, "mcp", "config"), readForbidden: true }));
		expect(paths).toContainEqual(expect.objectContaining({ path: join(dataDir, "mcp") }));
		const guard = await loadGuard({ dataDir, hosts: [] });
		const host = { name: "local", tier: "lab" as const, tags: [] };
		expect(guard.evaluate({ tool: "read", arguments: { path: join(dataDir, "mcp", "config", "web_access", "web-search.json") }, host, origin: "interactive", conversationId: "1", callId: "c1" }).action).toBe("ask");
		expect(guard.evaluate({ tool: "write", arguments: { path: join(dataDir, "mcp", "installed", "srv", "index.js"), content: "x" }, host, origin: "interactive", conversationId: "1", callId: "c2" }).action).toBe("ask");
	});

	it("refuses an OAuth tool call that has no signed-in person (an unattended run, or a satellite with no linked person)", async () => {
		const fakePool = { clientFor: async () => ({}) as never, mayUse: () => true, forget: async () => undefined };
		const res = await oauthTarget(fakePool, { name: "linear", url: "https://mcp.linear.example/mcp" }, undefined);
		expect("refusal" in res && res.refusal).toContain("signs in per person, and this run has no signed-in person");
	});

	it("filters member-mode mcp_guidance strictly to OAuth servers and omits it for restricted users and unlinked satellites", async () => {
		const roles = new Map<number, "admin" | "member" | "restricted">([
			[1, "admin"],
			[2, "member"],
			[3, "restricted"],
		]);
		const ext = createPromptExtension({
			hosts: () => [],
			ownerOf: (id) => (roles.has(id) ? { role: roles.get(id)!, canAutomations: false } : undefined),
			mcpInstructions: () => [
				{ server: "linear", text: "Linear personal OAuth guidance", oauth: true },
				{ server: "cmdb", text: "Shared CMDB admin guidance" },
				{ server: "web_access", text: "Built-in web access guidance" },
			],
		});
		const sec = ext.sections!.find((s) => s.key === "mcp_guidance")!;
		const renderFor = (meta: Record<string, unknown>) =>
			sec.render(
				{
					conversationId: 1 as never,
					agent: {} as never,
					env: undefined,
					shown: {},
					read: { snapshot: async () => meta, snapshotAsOf: async () => meta } as never,
				},
				BACKGROUND_CONTEXT,
			);

		// Admin chat sees all connected servers' guidance.
		const adminText = await renderFor({ kind: "chat", title: "Main", origin: "interactive", createdAt: 1, updatedAt: 1, ownerUserId: 1 });
		expect(adminText).toContain('server="linear"');
		expect(adminText).toContain('server="cmdb"');
		expect(adminText).toContain('server="web_access"');

		// Member private chat, household chat, and linked-speaker voice see ONLY OAuth guidance.
		for (const meta of [
			{ kind: "chat", title: "Home", origin: "interactive", createdAt: 1, updatedAt: 1, ownerUserId: 2 },
			{ kind: "chat", title: "Family", origin: "interactive", createdAt: 1, updatedAt: 1, ownerUserId: 1, visibility: "household" },
			{ kind: "chat", title: "Voice", origin: "interactive", createdAt: 1, updatedAt: 1, ownerUserId: 2, source: "assist" },
		]) {
			const text = await renderFor(meta);
			expect(text).toContain('server="linear"');
			expect(text).not.toContain("cmdb");
			expect(text).not.toContain("web_access");
		}

		// Restricted user and unlinked room satellite see no MCP guidance at all.
		expect(await renderFor({ kind: "chat", title: "Tablet", origin: "interactive", createdAt: 1, updatedAt: 1, ownerUserId: 3 })).toBeUndefined();
		expect(await renderFor({ kind: "chat", title: "Kitchen Satellite", origin: "interactive", createdAt: 1, updatedAt: 1, source: "assist" })).toBeUndefined();

		// Member-mode operating_rules tells eligible conversations to call tool_search for enabled OAuth services (sorted, byte-stable).
		let order = ["linear", "calendar", "linear"];
		const extWithOAuth = createPromptExtension({
			hosts: () => [],
			ownerOf: (id) => (roles.has(id) ? { role: roles.get(id)!, canAutomations: false } : undefined),
			oauthServerNames: () => order,
		});
		const rulesSec = extWithOAuth.sections!.find((s) => s.key === "operating_rules")!;
		const renderRules = (meta: Record<string, unknown>) =>
			rulesSec.render(
				{
					conversationId: 1 as never,
					agent: {} as never,
					env: undefined,
					shown: {},
					read: { snapshot: async () => meta, snapshotAsOf: async () => meta } as never,
				},
				BACKGROUND_CONTEXT,
			);

		for (const meta of [
			{ kind: "chat", title: "Home", origin: "interactive", createdAt: 1, updatedAt: 1, ownerUserId: 2, slot: "primary" },
			{ kind: "chat", title: "Family", origin: "interactive", createdAt: 1, updatedAt: 1, ownerUserId: 1, visibility: "household" },
			{ kind: "chat", title: "Voice", origin: "interactive", createdAt: 1, updatedAt: 1, ownerUserId: 2, source: "assist" },
		]) {
			order = ["linear", "calendar", "linear"];
			const first = await renderRules(meta);
			order = ["calendar", "linear"];
			const second = await renderRules(meta);
			expect(first).toBe(second); // byte-stable regardless of input order
			expect(first).toContain("Connected services (calendar, linear):");
			expect(first).toContain("tool_search");
		}
		// Restricted user, unlinked room satellite, and admin private chat do not get the member OAuth rule.
		expect(await renderRules({ kind: "chat", title: "Tablet", origin: "interactive", createdAt: 1, updatedAt: 1, ownerUserId: 3 })).not.toContain("Connected services");
		expect(await renderRules({ kind: "chat", title: "Kitchen", origin: "interactive", createdAt: 1, updatedAt: 1, source: "assist" })).not.toContain("Connected services");
		order = [];
		expect(await renderRules({ kind: "chat", title: "Home", origin: "interactive", createdAt: 1, updatedAt: 1, ownerUserId: 2 })).not.toContain("Connected services");
	});

	it("tells only a household chat about a server opened to household chats", async () => {
		const ext = createPromptExtension({
			hosts: () => [],
			ownerOf: () => ({ role: "member", canAutomations: false }),
			mcpInstructions: () => [{ server: "cmdb", text: "Shared CMDB guidance", household: true }],
			householdServerNames: () => ["cmdb"],
		});
		const render = async (key: string, visibility: "household" | "private") => {
			const meta = { kind: "chat", title: "t", origin: "interactive", createdAt: 1, updatedAt: 1, ownerUserId: 2, visibility };
			const read = { snapshot: async () => meta, snapshotAsOf: async () => meta } as never;
			return ext.sections!.find((s) => s.key === key)!.render({ conversationId: 1 as never, agent: {} as never, env: undefined, shown: {}, read }, BACKGROUND_CONTEXT);
		};
		expect(await render("mcp_guidance", "household")).toContain("Shared CMDB guidance");
		expect(await render("operating_rules", "household")).toContain("Household services (cmdb):");
		expect(await render("mcp_guidance", "private")).toBeUndefined();
		expect(await render("operating_rules", "private")).not.toContain("cmdb");
	});

	describe("shared runtime", () => {
		type Chat = Awaited<ReturnType<AgentRuntime["createConversation"]>>;
		let dataDir: string;
		let runtime: AgentRuntime;
		let member: { userId: number };
		let admin: { userId: number };
		let restricted: { userId: number };
		let memberChat: Chat;
		let preResumeOAuthVerdictRule = "";
		let preResumeSharedMcpVerdictRule = "";

		const toolNames = async (chat: Chat) => (await chat.agent(BACKGROUND_CONTEXT)).tools.map((t) => t.name);
		const deferredNames = async (chat: Chat) => (await chat.agent(BACKGROUND_CONTEXT)).deferred.map((t) => t.name);

		// Executes `tool_search` against the member chat's resolved agent.
		const execSearch = async (query: string) => {
			const toolSearch = (await memberChat.agent(BACKGROUND_CONTEXT)).tools.find((t) => t.name === "tool_search")!;
			const res = await toolSearch.execute({ query } as never, { agent: async () => await memberChat.agent(BACKGROUND_CONTEXT) } as never, BACKGROUND_CONTEXT);
			const added = [...((res as { control?: { addTools?: readonly string[] } }).control?.addTools ?? [])];
			const text = ((res.output ?? [])[0] as { text: string } | undefined)?.text ?? "";
			return { text, added };
		};

		beforeAll(async () => {
			dataDir = mkdtempSync(join(tmpdir(), "jeffi-sec-wiring-"));
			const authSeed = new AuthStore(dataDir);
			admin = authSeed.upsertHaUser({ haUserId: "ha-admin", username: "owner", displayName: "Owner", isHaAdmin: true });
			member = authSeed.upsertHaUser({ haUserId: "ha-member", username: "alex", displayName: "Alex", isHaAdmin: false });
			const restrictedBase = authSeed.upsertHaUser({ haUserId: "ha-tablet", username: "tablet", displayName: "Tablet", isHaAdmin: false });
			authSeed.updateUserPolicy(restrictedBase.userId, { role: "restricted" });
			restricted = authSeed.actor(restrictedBase.userId)!;
			authSeed.close();

			const config = testConfig(dataDir, []);
			const guard = await loadGuard(config);
			const faux = fauxModels();
			runtime = await AgentRuntime.open({
				config,
				guard,
				modelSetup: faux.setup,
				envFactory: localHosts(dataDir),
				extensions: () => [
					defineExtension({
						name: "test-admin-ext",
						tools: [
							defineTool({
								name: "admin_audit",
								deferred: true,
								description: "Admin-only audit",
								parameters: obj({}),
								execute: async () => ({ output: [{ type: "text", text: "audit" }] }),
							}) as never,
						],
					}),
				],
				brain: {
					webAccessBin: null,
					mcp: {
						toolSearchAbove: 40,
						servers: [
							{
								name: "personal_notes",
								kind: "http",
								enabled: true,
								auth: "oauth",
								trust: "readonly-hints",
								cachedTools: [mcpTool("find_note", "Find personal notes in OAuth service")],
								config: { url: "https://notes.example/mcp" } as never,
							},
							{
								name: "shared_admin",
								kind: "stdio",
								enabled: true,
								trust: "readonly-all",
								config: { command: process.execPath, args: [join(process.cwd(), "test", "fixtures", "mcp-test-server.mjs")] } as never,
							},
						],
					},
				},
				beforeResume: async () => {
					// Runs immediately BEFORE `harness.resume()`: actor policy, HA lookup and OAuth tool lookup must already be active.
					preResumeOAuthVerdictRule = guard.evaluate({
						tool: "mcp__personal_notes__find_note",
						arguments: {},
						origin: "interactive",
						userId: member.userId,
						conversationId: "1",
						callId: "pre-1",
					}).rule;
					preResumeSharedMcpVerdictRule = guard.evaluate({
						tool: "mcp__shared_admin__echo",
						arguments: {},
						origin: "interactive",
						userId: member.userId,
						conversationId: "1",
						callId: "pre-2",
					}).rule;
				},
			});

			await runtime.brain.mcp.ready(2_000);
			// Turn on vault tools and add a UI shared HTTP server + UI OAuth server so admin deferred tools exist in the registry.
			runtime.settings.save(VAULT_SECTION, { ...runtime.settings.value(VAULT_SECTION), enabled: true, folders: ["jeffi"] });
			await runtime.vaultRuntime.apply();
			const uiOAuth = runtime.brain.mcpUi.save(
				{ name: "calendar", transport: "http", url: "https://cal.example/mcp", auth: "oauth", trust: "readonly-hints" },
				runtime.brain.mcp.fixedNames(),
			);
			runtime.brain.mcpUi.setCachedTools("calendar", [mcpTool("list_events", "List personal calendar events")]);
			await runtime.brain.mcp.upsert(runtime.brain.mcpUi.spec(runtime.brain.mcpUi.get(uiOAuth.name)!));
			memberChat = await runtime.createConversation({
				kind: "chat",
				title: "Home",
				primary: true,
				owner: { userId: member.userId, role: "member", canAutomations: false, visibility: "private" },
			});
		});

		afterAll(async () => {
			await runtime.close();
			rmSync(dataDir, { recursive: true, force: true });
		});

		it("wires actor and OAuth guard hooks before harness.resume()", () => {
			expect(preResumeOAuthVerdictRule).not.toBe("actor.unconfigured");
			expect(preResumeOAuthVerdictRule).not.toBe("actor.tool");
			expect(preResumeSharedMcpVerdictRule).toBe("actor.tool");
		});

		it("redacts OAuth tokens saved into McpOAuthStore immediately via onChange", () => {
			const tokenValue = "oauth-access-tok-SUPER-SECRET-998877";
			runtime.mcpOAuthStore.save("calendar", member.userId, {
				serverUrl: "https://cal.example/mcp",
				tokens: { access_token: tokenValue, token_type: "Bearer", refresh_token: "oauth-refresh-tok-SECRET-554433" },
			});
			expect(runtime.guard.redact(`Authorization: Bearer ${tokenValue}`)).not.toContain(tokenValue);
			expect(runtime.guard.redact("refresh=oauth-refresh-tok-SECRET-554433")).not.toContain("oauth-refresh-tok-SECRET-554433");
		});

		it("gives the member chat only its OAuth tools and mcp_output_read as deferred tools", async () => {
			const immediate = await toolNames(memberChat);
			expect(immediate).toContain("ha_entities");
			expect(immediate).toContain("episode_recall");
			expect(immediate).toContain("tool_search");
			expect(immediate).not.toContain("bash");

			const deferred = await deferredNames(memberChat);
			expect(deferred).toContain("mcp__personal_notes__find_note");
			expect(deferred).toContain("mcp__calendar__list_events");
			expect(deferred).toContain("mcp_output_read");
			for (const forbidden of deferred) {
				expect(forbidden).not.toMatch(/^vault_|^admin_|^skill_read$|^incident_record$|^memory_|^mcp__shared_admin__|^mcp__web_access__/);
			}
		});

		it("tool_search in a member chat never surfaces admin tools", async () => {
			for (const adminQuery of ["vault", "admin", "skill", "echo", "shared_admin"]) {
				const attempt = await execSearch(adminQuery);
				expect(attempt.added, adminQuery).toEqual([]);
				expect(attempt.text, adminQuery).not.toMatch(/vault_|admin_|skill_read|mcp__shared_admin__/);
			}
			const exactSkillRead = await execSearch("skill_read");
			expect(exactSkillRead.added).not.toContain("skill_read");
			expect(exactSkillRead.text).not.toContain("skill_read");
		});

		it("tool_search, wired to the runtime's accounts and sign-ins, names a member only their own servers", async () => {
			const toolSearch = (await memberChat.agent(BACKGROUND_CONTEXT)).tools.find((t) => t.name === "tool_search")!;
			const api = {
				conversationId: memberChat.id,
				memo: async () => ({ entry: 1, userId: member.userId }),
				snapshot: (...args: Parameters<typeof runtime.harness.snapshot>) => runtime.harness.snapshot(...args),
				agent: async () => await memberChat.agent(BACKGROUND_CONTEXT),
			};
			const ask = async (query: string) => ((await toolSearch.execute({ query } as never, api as never, BACKGROUND_CONTEXT)) as { output: { text: string }[] }).output[0]!.text;
			expect(await ask("personal notes")).toMatch(/^personal_notes needs you to sign in/);
			expect(await ask("calendar")).toMatch(/^Loaded 1 tool\./);
			expect(await ask("shared_admin echo")).not.toContain("shared_admin");
		});

		it("tool_search finds the member's OAuth tool and keeps it loaded across touch()", async () => {
			const found = await execSearch("calendar");
			expect(found.added).toContain("mcp__calendar__list_events");

			// Simulate pi-durable applying `addTools` to `modelTools.add`, then verify `touch()` preserves it.
			const calReg = runtime.registry.snapshot().tools().find((t) => t.tool.name === "mcp__calendar__list_events")!.tool;
			await memberChat.configure({ modelTools: { add: [calReg] } }, BACKGROUND_CONTEXT);
			expect(await toolNames(memberChat)).toContain("mcp__calendar__list_events");

			await runtime.touch(memberChat.id, "what is on my calendar?", BACKGROUND_CONTEXT);
			expect(await toolNames(memberChat)).toContain("mcp__calendar__list_events");
		});

		it("household chats and linked chats get OAuth tools", async () => {
			const householdChat = await runtime.createConversation({
				kind: "chat",
				title: "Household",
				owner: { userId: admin.userId, role: "admin", canAutomations: true, visibility: "household" },
			});
			expect(await toolNames(householdChat)).toContain("tool_search");
			expect(await deferredNames(householdChat)).toContain("mcp__personal_notes__find_note");
		});

		it("restricted accounts never get tool_search or deferred tools", async () => {
			const restrictedChat = await runtime.createConversation({
				kind: "chat",
				title: "Tablet",
				owner: { userId: restricted.userId, role: "restricted", canAutomations: false, visibility: "private" },
			});
			expect(await toolNames(restrictedChat)).not.toContain("tool_search");
			expect(await deferredNames(restrictedChat)).toEqual([]);
		});

		it("unlinked room satellites never get tool_search or deferred tools", async () => {
			const unlinkedSatellite = await runtime.createConversation({
				kind: "chat",
				title: "Voice (Kitchen)",
				source: "assist",
				memberTools: true,
			});
			expect(await toolNames(unlinkedSatellite)).not.toContain("tool_search");
			expect(await deferredNames(unlinkedSatellite)).toEqual([]);
		});

		// Mutates the shared runtime: keep last.
		it("strips a removed OAuth server's tools from the member chat", async () => {
			runtime.brain.mcpUi.remove("calendar");
			await runtime.brain.mcp.remove("calendar");
			await runtime.syncMemberTools();
			expect(await toolNames(memberChat)).not.toContain("mcp__calendar__list_events");
			expect(await deferredNames(memberChat)).not.toContain("mcp__calendar__list_events");
		});
	});
});
