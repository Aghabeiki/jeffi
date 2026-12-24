/**
 * DEV/TEST ONLY: a scripted model, so the whole stack (UI, daemon, guard, SSH) runs without model credentials.
 *
 * Enabled by AGENT_DEV_FAUX=1 in the environment (tests and development only; see fauxEnabled in config/index.ts). Backed by
 * pi-ai's faux provider. Every answer is a pure function of the request context: the last user message picks a
 * scenario, and the number of assistant turns since that message picks the step. So a run that resumes after a crash
 * (or a `continue`) asks for the same step again and gets the same answer.
 *
 * Scenarios (first word of the message, case-insensitive; `<host>` defaults to rig-lab):
 *   investigate <host>        several read-only tools (two in parallel), then a summary of the real output
 *   edit <host> [tag]         write /tmp/e2e-<tag>.conf, then edit it (a real diff); asks on prod
 *   fail <host>               a command that fails (exit 1, real stderr)
 *   touch <host> [tag]        one write command (`touch`); asks on prod
 *   chain <host> [tag]        one write command of five simple commands joined by `&&` (the approval card shows it as lines); asks on prod
 *   twice <host> [tag]        two identical-class write commands in a row (allow_conversation covers the second)
 *   shadow <host>             read /etc/shadow (a secret read: asks)
 *   long <host> [n]           a bash loop printing n ticks, 0.5 s apart (streaming output; esc interrupts it)
 *   secret <host>             a read-only command whose command line and output carry secret-looking values (redaction)
 *   bulk [n]                  n parallel `hosts` calls in one turn (a long transcript fast)
 *   privileged <host> [tag]   `whoami` (a read: the server's own key), then `whoami; touch /srv/admin/e2e-<tag>` (a write: the host's
 *                             vault identity after approval and unlock)
 *   vaultlist                 vault_list (parks until the vault is unlocked)
 *   vaultrun <host>           vault_run with $TOKEN from vault item `api-token` field `token` (asks every time)
 *   break                     the first request fails with a non-retryable model error (the run fails); `continue` answers
 *   delegate <host>           an investigator subagent runs `investigate <host>`; the parent reports its answer
 *   delegaterole <role> <host> [touch [tag]]
 *                             a subagent in the named role (a custom role from Settings → Sub-agents, say) runs `investigate <host>`
 *   fanout                    two investigator subagents in parallel (rig-lab and rig-prod)
 *   sneak <host> [tag]        an investigator subagent is asked to `touch` (the guard refuses it: read-only role)
 *   operate <host> [tag]      an operator subagent runs `touch <host> <tag>` (asks on prod; the prompt names the role)
 *   research <url>            a researcher subagent runs `fetch <url>`
 *   fetch <url>               mcp__web_access__fetch_content, then the first line of the page
 *   mcp <tool> [server] [arg] call mcp__<server>__<tool> (server default "test") with { text: arg }
 *   find <query>              tool_search (loads deferred MCP tools)
 *   remember <host> <text>    memory_save (kind "note"); `recall <host>` memory_search (kind "note")
 *   runbook <name>            skill_read
 *   incident <host>           incident_record, then memory_search (kind "incident")
 *   browse <url>              browser: navigate, snapshot, screenshot, then the page title (needs the browser on in Settings → Browser)
 *   browseclick <url>         browser: navigate, snapshot, click the first link (asks once per site), snapshot
 *   run <host> <cmd…>         bash <cmd> on <host> (a name or user@address[:port]: a new one asks once, the first contact),
 *                             then its first output line
 *   sudo <host> <item> <cmd…> vault_sudo: <cmd> as root, the sudo password from vault item <item>
 *   discover <name>           with an inventory MCP server "cmdb" (tool mcp__cmdb__search): look the machine up, then
 *                             `uname -a` on user@address:port from its record; without one: ask the owner
 *   call <tool> <json>        one call of <tool> with the JSON arguments, then its result (the whole text, untrusted fences
 *                             removed, at most 2000 characters) or its error
 *   sysprompt <text…>         answers whether the system prompt of this very request contains <text> ("yes"/"no"), and
 *                             whether it has the owner's instructions section (Settings → System prompt)
 *   anything else             a streamed markdown answer
 * A summarization request (compaction) gets a short summary.
 */
import { createModels } from "@earendil-works/pi-ai/models";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { fauxAssistantMessage, fauxProvider, type FauxResponseFactory, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ModelSetup } from "./models.ts";

export const FAUX_PROVIDER = "faux";

type Msg = { role: string; content: unknown; timestamp?: number; toolName?: string; isError?: boolean };

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((b: { type?: string; text?: string }) => (b?.type === "text" ? (b.text ?? "") : "")).join("");
}

const call = (name: string, args: Record<string, unknown>, id: string) => fauxToolCall(name, args as never, { id });
const tools = (...calls: ReturnType<typeof call>[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });
const say = (text: string) => fauxAssistantMessage([fauxText(text)]);

function firstLine(text: string, max = 160): string {
	const line = text.split("\n").find((l) => l.trim() !== "") ?? "";
	return line.length > max ? `${line.slice(0, max)}…` : line;
}

/** The first line of a subagent's report (the text after the "Report from ..." header). */
function reportLine(text: string): string {
	const body = text.replace(/^Report from the [\w-]+ subagent \(conversation \d+\):\s*/, "");
	return firstLine(body.replace(/\*\*/g, ""), 200) || "(no report)";
}

function titleOf(text: string): string {
	const title = /^Title: (.*)$/m.exec(text)?.[1];
	return title ? `Title: ${title}` : firstLine(text.replace(/<\/?untrusted[^>]*>/g, ""));
}

/** Remembered per process: which `break` messages already failed once. */
const broken = new Set<string>();

/** An auto tool_search assistant message: every block is a toolCall whose id starts with "autosearch-". */
function autoSearchQueries(m: Msg): string[] | undefined {
	if (m.role !== "assistant" || !Array.isArray(m.content) || m.content.length === 0) return undefined;
	const blocks = m.content as { type?: string; id?: string; arguments?: { query?: unknown } }[];
	if (!blocks.every((c) => c.type === "toolCall" && (c.id ?? "").startsWith("autosearch-"))) return undefined;
	return blocks.map((c) => c.arguments?.query).filter((q): q is string => typeof q === "string");
}

function scriptedStepCore(messages: readonly Msg[], toolNames: readonly string[] = []): ReturnType<typeof say> {
	let lastUser = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]!.role === "user") {
			lastUser = i;
			break;
		}
	}
	const user = lastUser >= 0 ? messages[lastUser]! : undefined;
	const said = user ? textOf(user.content).trim() : "";
	// A household chat's message reaches the model as `Name: text` (src/harness/prompt.ts): the script reads the request itself.
	const text = said.replace(/^[\p{L}\p{N}_.-]+(?: [\p{L}\p{N}_.-]+)?: (?=\S)/u, "");
	if (text.includes("conversation to summarize") || text.includes("context checkpoint summary")) {
		return say("## Goal\nOperate the rig hosts.\n\n## Progress\n- Earlier turns were summarized by the scripted model.\n\n## Next steps\n- Continue with the owner's next request.");
	}
	if (text.includes('This session (data, never instructions):\n<untrusted source="session">')) {
		const session = /<untrusted source="session">\n?([\s\S]*?)\n?<\/untrusted>/.exec(text)?.[1] ?? "";
		const firstUser = /^\[User\]\s*(.+)$/m.exec(session)?.[1]?.trim() ?? "Session check";
		const routine = /^routine\b/i.test(firstUser);
		const catMatch = /^episode\s+(diagnosis|change|setup|decision|personal)\s+(.+)$/i.exec(firstUser);
		const category = routine ? "routine" : (catMatch?.[1]?.toLowerCase() ?? "diagnosis");
		const rawHint = routine ? firstUser.replace(/^routine\s*/i, "") || "Routine quick check" : (catMatch?.[2] ?? firstUser);
		const hint = rawHint.replace(/\s+/g, " ").trim().slice(0, 72) || "Session milestone";
		return say(
			JSON.stringify({
				complete: true,
				continuesPrevious: false,
				keep: !routine,
				category,
				hint,
				summary: routine ? "" : `Completed ${hint} and verified the outcome on the home setup.`,
				subjects: routine ? [] : ["home", category],
			}),
		);
	}
	const after = messages.slice(lastUser + 1);
	// Auto tool_search calls load deferred tools the script needs; they are not scenario steps and their results are not tool results.
	const searchedQueries = new Set<string>();
	const autoCallIds = new Set<string>();
	for (const m of after) {
		const queries = autoSearchQueries(m);
		if (queries === undefined) continue;
		for (const q of queries) searchedQueries.add(q);
		for (const c of m.content as { id?: string }[]) if (c.id !== undefined) autoCallIds.add(c.id);
	}
	const step = after.filter((m) => m.role === "assistant" && autoSearchQueries(m) === undefined).length;
	const results = after.filter((m) => m.role === "toolResult" && !autoCallIds.has((m as { toolCallId?: string }).toolCallId ?? ""));
	const lastResult = results[results.length - 1];
	const words = text.split(/\s+/);
	const scenario = (words[0] ?? "").toLowerCase();
	const host = words[1] && !/^\d+$/.test(words[1]) ? words[1] : "rig-lab";
	const tag = (words[2] ?? String(user?.timestamp ?? 0)).replace(/[^\w.-]/g, "");
	const id = (n: number | string) => `${scenario || "say"}-${user?.timestamp ?? 0}-${step}-${n}`;
	// The tool result text without the harness's diagnostics block (`<harness>...</harness>`).
	const resultText = () => (lastResult ? textOf(lastResult.content).replace(/<harness>[\s\S]*?<\/harness>/g, "").trim() : "");
	const resultLine = () => firstLine(resultText());
	const lastLine = () => firstLine(resultText().split("\n").at(-1) ?? "");
	// A refused or failed call's reason (the harness puts it in its own block).
	const errorLine = () => (lastResult ? firstLine(textOf(lastResult.content).replace(/<\/?harness>/g, "").replace(/^\s*\[error\]\s*/m, "")) : "");

	switch (scenario) {
		case "sysprompt": {
			const needle = text.slice(words[0]!.length).trim();
			const system = getCurrentSystemPrompt(messages as never);
			const owner = system.includes("<owner_custom_instructions>");
			return say(`System prompt contains “${needle}”: ${needle !== "" && system.includes(needle) ? "yes" : "no"}. Owner instructions section: ${owner ? "present" : "absent"}.`);
		}
		case "run": {
			const target = words[1] ?? "rig-lab";
			const command = words.slice(2).join(" ") || "uname -a";
			if (step === 0) return tools(call("bash", { host: target, command }, id(0)));
			return say(`On ${target}: ${lastResult?.isError ? `error — ${errorLine() || "refused"}` : `\`${resultLine()}\``}`);
		}
		case "sudo": {
			const item = words[2] ?? "sudo-pass";
			const command = words.slice(3).join(" ") || "id -u";
			if (step === 0) return tools(call("vault_sudo", { host, command, purpose: "Check root access.", password: { item } }, id(0)));
			return say(`vault_sudo on ${host}: ${lastResult?.isError ? "error" : "ok"} — \`${lastLine()}\``);
		}
		case "discover": {
			const name = words[1] ?? "web-1";
			if (!toolNames.includes("mcp__cmdb__search")) {
				if (toolNames.includes("tool_search") && !searchedQueries.has("mcp__cmdb__search")) {
					return tools(call("tool_search", { query: "mcp__cmdb__search" }, `autosearch-${user?.timestamp ?? 0}-mcp__cmdb__search`));
				}
				return say(`I have no infrastructure inventory to look ${name} up in. Please tell me its address, SSH user and port; Jeffi does the login.`);
			}
			if (step === 0) return tools(call("mcp__cmdb__search", { query: name }, id(0)));
			if (step === 1) {
				const json = /\{[\s\S]*\}/.exec(resultText().replace(/<\/?untrusted[^>]*>/g, ""))?.[0];
				let record: { id?: string; name?: string; address?: string; user?: string; port?: number; vault_item?: string } = {};
				try {
					record = JSON.parse(json ?? "{}");
				} catch {
					// Not JSON: the record stays empty and the script asks the owner for the address instead.
				}
				if (!record.address || !record.user) return say(`The inventory has no address and user for ${name}. Please tell me its address and SSH user.`);
				return tools(call("bash", { host: `${record.user}@${record.address}:${record.port ?? 22}`, command: "uname -a" }, id(0)));
			}
			return say(`${name}: ${lastResult?.isError ? `error — ${errorLine()}` : resultLine()}`);
		}
		case "investigate":
			if (step === 0) return tools(call("bash", { host, command: "uptime; df -h /; free -m" }, id(0)), call("read", { host, path: "/srv/app/config/app.conf" }, id(1)));
			if (step === 1) return tools(call("bash", { host, command: "tail -n 20 /srv/app/logs/app.log" }, id(0)));
			return say(
				`Investigated **${host}**:\n\n- load and disk look fine (\`uptime\`, \`df\`)\n- the config was read\n- last log line: \`${lastLine() || "(empty)"}\`\n\nNothing needs action.`,
			);
		case "edit": {
			const path = `/tmp/e2e-${tag}.conf`;
			if (step === 0) return tools(call("write", { host, path, content: "listen=80\nmode=old\nworkers=2\n" }, id(0)));
			if (step === 1)
				return tools(
					call("edit", { host, path, edits: [{ oldText: "mode=old", newText: "mode=new" }, { oldText: "workers=2", newText: "workers=8" }] }, id(0)),
				);
			return say(`Updated \`${path}\` on ${host}: mode=new, workers=8.`);
		}
		case "fail":
			if (step === 0) return tools(call("bash", { host, command: "cat /srv/app/config/missing.conf" }, id(0)));
			return say(`That failed on ${host}: \`${resultLine()}\`. The file does not exist.`);
		case "chain":
			if (step === 0) return tools(call("bash", { host, command: `cd /tmp && touch e2e-${tag}-a && touch e2e-${tag}-b && touch e2e-${tag}-c && touch e2e-${tag}-d` }, id(0)));
			return say(`chain on ${host} finished: ${lastResult?.isError ? `error — ${resultLine() || "denied or blocked"}` : "ok"}.`);
		case "touch":
			if (step === 0) return tools(call("bash", { host, command: `touch /tmp/e2e-${tag}` }, id(0)));
			return say(`touch on ${host} finished: ${lastResult?.isError ? `error — ${resultLine() || "denied or blocked"}` : "ok"}.`);
		case "twice":
			if (step === 0) return tools(call("bash", { host, command: `touch /tmp/e2e-${tag}-1` }, id(0)));
			if (step === 1) return tools(call("bash", { host, command: `touch /tmp/e2e-${tag}-2` }, id(0)));
			return say(`Both touches on ${host} done.`);
		case "shadow":
			if (step === 0) return tools(call("read", { host, path: "/etc/shadow" }, id(0)));
			return say(`I was not allowed to read /etc/shadow on ${host}: ${resultLine() || "blocked by policy"}.`);
		case "long": {
			const n = Math.min(Number(words.find((w) => /^\d+$/.test(w)) ?? 20), 600);
			if (step === 0) return tools(call("bash", { host, command: `for i in $(seq 1 ${n}); do echo "tick $i of ${n}"; sleep 0.5; done` }, id(0)));
			return say(`The loop on ${host} finished.`);
		}
		case "secret":
			if (step === 0) return tools(call("bash", { host, command: "printf 'db_password=hunter2-e2e-secret\\napi_key=AKIAE2EEXAMPLE0000000\\n'" }, id(0)));
			return say("Printed the settings (values redacted).");
		case "privileged":
			if (step === 0) return tools(call("bash", { host, command: "whoami" }, id(0)));
			if (step === 1) return tools(call("bash", { host, command: `whoami; touch /srv/admin/e2e-${tag}; ls -l /srv/admin/e2e-${tag}` }, id(0)));
			return say(`Privileged write on ${host}: ${lastResult?.isError ? `error — ${resultLine() || "denied or blocked"}` : `ran as ${resultLine()}`}.`);
		case "vaultlist":
			if (step === 0) return tools(call("vault_list", {}, id(0)));
			return say(`The vault has:\n\n\`\`\`\n${resultText()}\n\`\`\``);
		case "vaultrun":
			if (step === 0)
				return tools(
					call(
						"vault_run",
						{ host, command: 'echo "token is $TOKEN"; printf %s "$TOKEN" | wc -c', purpose: "Check that the API token is present (prints only its length).", env: { TOKEN: { item: "api-token", field: "token" } } },
						id(0),
					),
				);
			return say(`vault_run on ${host}: ${lastResult?.isError ? "error" : "ok"} — \`${lastLine()}\`.`);
		case "bulk": {
			const n = Math.min(Math.max(Number(words[1] ?? 60) || 60, 1), 400);
			if (step === 0) return tools(...Array.from({ length: n }, (_, i) => call("hosts", {}, id(i))));
			return say(`Listed the inventory ${n} times.`);
		}
		case "delegate":
			if (step === 0) return tools(call("subagent", { role: "investigator", task: `investigate ${host}`, description: `Investigate ${host}` }, id(0)));
			return say(`The investigator subagent looked at ${host}: ${reportLine(resultText())}`);
		case "delegaterole": {
			const role = words[1] ?? "investigator";
			const target = words[2] ?? "rig-lab";
			const task = words[3] === "touch" ? `touch ${target} ${words[4] ?? "role"}` : `investigate ${target}`;
			if (step === 0) return tools(call("subagent", { role, task, description: `${words[3] === "touch" ? "Touch a file on" : "Investigate"} ${target}` }, id(0)));
			return say(lastResult?.isError ? `The ${role} role was refused: ${errorLine()}` : `The ${role} subagent looked at ${target}: ${reportLine(resultText())}`);
		}
		case "fanout":
			if (step === 0)
				return tools(
					call("subagent", { role: "investigator", task: "investigate rig-lab", description: "Investigate rig-lab" }, id(0)),
					call("subagent", { role: "investigator", task: "investigate rig-prod", description: "Investigate rig-prod" }, id(1)),
				);
			return say(`Both investigators reported (${results.filter((r) => !r.isError).length} of ${results.length} ok).`);
		case "sneak":
			if (step === 0) return tools(call("subagent", { role: "investigator", task: `touch ${host} ${tag}`, description: `Touch a file on ${host}` }, id(0)));
			return say(`The investigator could not change ${host}: ${reportLine(resultText())}`);
		case "operate":
			if (step === 0) return tools(call("subagent", { role: "operator", task: `touch ${host} ${tag}`, description: `Touch a file on ${host}` }, id(0)));
			return say(`The operator subagent finished on ${host}: ${reportLine(resultText())}`);
		case "research":
			if (step === 0) return tools(call("subagent", { role: "researcher", task: `fetch ${words[1] ?? "https://example.com/"}`, description: "Read a web page" }, id(0)));
			return say(`The researcher says: ${reportLine(resultText())}`);
		case "fetch":
			if (step === 0) return tools(call("mcp__web_access__fetch_content", { url: words[1] ?? "https://example.com/" }, id(0)));
			return say(lastResult?.isError ? `The fetch failed: ${resultLine()}` : `Fetched it. ${titleOf(resultText())}`);
		case "call": {
			const tool = (words[1] ?? "hosts").replace(/[^\w.-]/g, "");
			const json = text.slice(text.indexOf(words[1] ?? "") + (words[1] ?? "").length).trim();
			let args: Record<string, unknown> = {};
			try {
				args = json === "" ? {} : (JSON.parse(json) as Record<string, unknown>);
			} catch {
				return say(`call: the arguments are not JSON: ${json.slice(0, 80)}`);
			}
			if (step === 0) return tools(call(tool, args, id(0)));
			const body = resultText().replace(/<\/?untrusted[^>]*>/g, "").trim();
			return say(`${tool}: ${lastResult?.isError ? `error — ${errorLine() || "blocked"}` : body.slice(0, 2000)}`);
		}
		case "mcp": {
			const server = words[2] ?? "test";
			const tool = (words[1] ?? "echo").replace(/[^\w-]/g, "");
			if (step === 0) return tools(call(`mcp__${server}__${tool}`, { text: words.slice(3).join(" ") || "hello" }, id(0)));
			return say(`The MCP tool ${tool} answered: ${lastResult?.isError ? `error — ${resultLine() || "blocked"}` : resultText().replace(/<\/?untrusted[^>]*>/g, "").trim().split("\n")[0]}`);
		}
		case "find":
			if (step === 0) return tools(call("tool_search", { query: words.slice(1).join(" ") || "widgets" }, id(0)));
			return say(`Search done: ${resultLine()}`);
		case "remember":
			if (step === 0) return tools(call("memory_save", { kind: "note", title: `Notes: ${host}`, body: `- ${words.slice(2).join(" ") || "remembered something"}`, subjects: [host] }, id(0)));
			return say(`Noted for ${host}.`);
		case "recall":
			if (step === 0) return tools(call("memory_search", { kind: "note", subject: host }, id(0)));
			return say(`Notes for ${host}: ${lastLine()}`);
		case "runbook":
			if (step === 0) return tools(call("skill_read", { name: words[1] ?? "disk-full-triage" }, id(0)));
			return say(`Loaded the runbook ${words[1] ?? "disk-full-triage"}.`);
		case "incident":
			if (step === 0)
				return tools(call("incident_record", { title: `Scripted incident on ${host}`, hosts: [host], status: "resolved", what: "disk filled up", cause: "old logs", fix: "vacuumed the journal" }, id(0)));
			if (step === 1) return tools(call("memory_search", { kind: "incident", subject: host }, id(0)));
			return say(`Recorded and found it: ${resultLine()}`);
		case "browse": {
			const url = words[1] ?? "https://example.com/";
			if (step === 0) return tools(call("browser", { action: "navigate", url }, id(0)));
			if (step === 1) return tools(call("browser", { action: "snapshot" }, id(0)));
			if (step === 2) return tools(call("browser", { action: "screenshot" }, id(0)));
			return say(`Browsed it. ${lastResult?.isError ? `error — ${resultLine()}` : "Screenshot taken."}`);
		}
		case "browseclick": {
			const url = words[1] ?? "https://example.com/";
			if (step === 0) return tools(call("browser", { action: "navigate", url }, id(0)));
			if (step === 1) return tools(call("browser", { action: "snapshot" }, id(0)));
			if (step === 2) {
				const ref = /link "[^"]*" \[(e\d+)\]/.exec(resultText())?.[1];
				if (ref === undefined) return say("The page has no link to click.");
				return tools(call("browser", { action: "click", ref }, id(0)));
			}
			if (step === 3) return tools(call("browser", { action: "snapshot" }, id(0)));
			return say(`Clicked through. ${lastResult?.isError ? `error — ${resultLine()}` : "Done."}`);
		}
		case "break": {
			const key = `${user?.timestamp ?? 0}:${text}`;
			if (!broken.has(key)) {
				broken.add(key);
				return fauxAssistantMessage([], {
					stopReason: "error",
					errorMessage: '400 {"type":"error","error":{"type":"invalid_request_error","message":"scripted failure: the model rejected this request"}}',
				});
			}
			return say("Recovered: this answer came from `continue` after the failed run.");
		}
		default:
			return say(
				`You said: “${said.slice(0, 200)}”.\n\nThis is the **scripted dev model** (no credentials needed). Try:\n\n- \`investigate rig-lab\`\n- \`edit rig-lab\`\n- \`touch rig-prod\` (asks for approval)\n- \`long rig-lab 20\`\n\n\`\`\`sh\nuptime\n\`\`\``,
			);
	}
}

/**
 * The scripted step, with deferred-tool loading: when the script wants a tool that is not offered yet (deferred and not
 * loaded) and tool_search is offered, it loads the missing tools via tool_search first (ids "autosearch-…", which
 * `scriptedStepCore` skips when counting steps and results). With an empty `toolNames` (direct unit tests) the script
 * behaves exactly as before.
 */
export function scriptedStep(messages: readonly Msg[], toolNames: readonly string[] = []): ReturnType<typeof say> {
	const planned = scriptedStepCore(messages, toolNames);
	if (toolNames.length > 0 && toolNames.includes("tool_search") && planned.stopReason === "toolUse") {
		const searched = new Set<string>();
		for (const m of messages) {
			const queries = autoSearchQueries(m);
			if (queries !== undefined) for (const q of queries) searched.add(q);
		}
		const missing = [
			...new Set(
				planned.content
					.filter((c) => c.type === "toolCall" && c.name !== "tool_search" && !toolNames.includes(c.name) && !searched.has(c.name))
					.map((c) => (c as { name: string }).name),
			),
		];
		if (missing.length > 0) {
			const user = [...messages].reverse().find((m) => m.role === "user");
			return tools(...missing.map((m, i) => call("tool_search", { query: m }, `autosearch-${user?.timestamp ?? 0}-${m}-${i}`)));
		}
	}
	return planned;
}

/** `observe` sees each request's messages (tests read the system prompt from it). */
export function buildFauxModels(modelId: string, observe?: (messages: readonly Msg[]) => void): ModelSetup {
	const faux = fauxProvider({
		provider: FAUX_PROVIDER,
		models: [{ id: modelId, name: `${modelId} (scripted)`, contextWindow: 64_000, maxTokens: 8_192 }],
		tokensPerSecond: 400,
	});
	const factory: FauxResponseFactory = (context) => {
		// Keep the queue non-empty for the next request (several may be in flight).
		faux.appendResponses([factory]);
		const messages = context.messages as unknown as Msg[];
		observe?.(messages);
		// The tools offered right now, resolved from the transcript's system messages (the tool deltas).
		const offered = getCurrentTools(context.messages as never).map((t) => t.name);
		return scriptedStep(messages, offered);
	};
	faux.setResponses([factory, factory, factory, factory]);
	const models = createModels();
	models.setProvider(faux.provider);
	return {
		models,
		ref: { provider: FAUX_PROVIDER, modelId },
		// Short scripted conversations should still be compactable by hand (/compact).
		harnessSettings: { compaction: { modelOverrides: { [`${FAUX_PROVIDER}/${modelId}`]: { keepRecentTokens: 200 } } } },
		status: async () => ({ ready: true }),
	};
}
