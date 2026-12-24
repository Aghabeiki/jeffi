/** Mock scenarios for the formatted shell view of an approval card: a pipeline, a long script and a batch with one long command. */
import type { FormattedShell, GuardVerdict, ShellToken } from "@jeffi/shared/protocol";
import type { Scenario } from "./scenario.ts";

/** Hand-written formatted views for the approval scenarios (the web never imports the server formatter). */
const tok = (kind: ShellToken["kind"], text: string): ShellToken => ({ kind, text });
const PIPELINE_CMD = "journalctl -u nginx --since '1 hour ago' -p err --no-pager | grep -v healthcheck | awk '{print $5}' | sort | uniq -c | sort -rn | head -20";
const PIPELINE: FormattedShell = {
	lines: [
		[tok("program", "journalctl"), tok("plain", " "), tok("option", "-u"), tok("plain", " nginx "), tok("option", "--since"), tok("plain", " "), tok("string", "'1 hour ago'"), tok("plain", " "), tok("option", "-p"), tok("plain", " err "), tok("option", "--no-pager")],
		[tok("plain", "  "), tok("operator", "|"), tok("plain", " "), tok("program", "grep"), tok("plain", " "), tok("option", "-v"), tok("plain", " healthcheck")],
		[tok("plain", "  "), tok("operator", "|"), tok("plain", " "), tok("program", "awk"), tok("plain", " "), tok("string", "'{print $5}'")],
		[tok("plain", "  "), tok("operator", "|"), tok("plain", " "), tok("program", "sort")],
		[tok("plain", "  "), tok("operator", "|"), tok("plain", " "), tok("program", "uniq"), tok("plain", " "), tok("option", "-c")],
		[tok("plain", "  "), tok("operator", "|"), tok("plain", " "), tok("program", "sort"), tok("plain", " "), tok("option", "-rn")],
		[tok("plain", "  "), tok("operator", "|"), tok("plain", " "), tok("program", "head"), tok("plain", " "), tok("option", "-20")],
	],
};
const SCRIPT_CMD = "cd /srv/app && git pull --ff-only && npm ci --omit=dev && systemctl restart app && curl -fsS http://localhost:8080/healthz || journalctl -u app -n 50 --no-pager; echo done $(date +%s)";
const SCRIPT: FormattedShell = {
	lines: [
		[tok("program", "cd"), tok("plain", " "), tok("path", "/srv/app")],
		[tok("plain", "  "), tok("operator", "&&"), tok("plain", " "), tok("program", "git"), tok("plain", " pull "), tok("option", "--ff-only")],
		[tok("plain", "  "), tok("operator", "&&"), tok("plain", " "), tok("program", "npm"), tok("plain", " ci "), tok("option", "--omit=dev")],
		[tok("plain", "  "), tok("operator", "&&"), tok("plain", " "), tok("program", "systemctl"), tok("plain", " restart app")],
		[tok("plain", "  "), tok("operator", "&&"), tok("plain", " "), tok("program", "curl"), tok("plain", " "), tok("option", "-fsS"), tok("plain", " "), tok("path", "http://localhost:8080/healthz")],
		[tok("plain", "  "), tok("operator", "||"), tok("plain", " "), tok("program", "journalctl"), tok("plain", " "), tok("option", "-u"), tok("plain", " app "), tok("option", "-n"), tok("plain", " 50 "), tok("option", "--no-pager")],
		[tok("plain", "  "), tok("operator", ";"), tok("plain", " "), tok("program", "echo"), tok("plain", " done "), tok("expansion", "$(date +%s)")],
	],
};

const prodWrite: GuardVerdict = { action: "ask", class: "write", rule: "policy.prod.write", reason: "Changes state on a prod host." };

const PYTHON_CMD = 'python3 -c "import json, urllib.request\nurl = \'http://localhost:8080/healthz\'\nbody = urllib.request.urlopen(url).read()\nprint(json.loads(body))\nprint(\'checked\', url)"';
const PYTHON: FormattedShell = {
	lines: [
		[tok("program", "python3"), tok("plain", " "), tok("option", "-c"), tok("plain", " "), tok("string", '"import json, urllib.request')],
		[tok("string", "url = 'http://localhost:8080/healthz'")],
		[tok("string", "body = urllib.request.urlopen(url).read()")],
		[tok("string", "print(json.loads(body))")],
		[tok("string", "print('checked', url)\"")],
	],
};

const pipeline: Scenario = {
	name: "approve-pipeline",
	keywords: ["pipeline"],
	prompt: "summarise the nginx errors from the last hour",
	description: "a multi-line pipeline on prod that parks on an approval (formatted view, 7 lines)",
	async run(x) {
		await x.say("Pulling the nginx errors of the last hour on web-1.");
		const c = await x.call("bash", { host: "web-1", command: PIPELINE_CMD });
		x.commit();
		const d = await x.approval(c, prodWrite, 30 * 60_000, "approval", undefined, undefined, PIPELINE);
		await x.tool(c, { output: d === "deny" ? "Denied by owner." : "     41 upstream\n      3 client\n", isError: d === "deny", exitCode: d === "deny" ? undefined : 0, verdict: prodWrite, approval: { decision: d === "expired" ? "deny" : d, at: Date.now() } });
		x.commit();
	},
};

const script: Scenario = {
	name: "approve-script",
	keywords: ["deploy script"],
	prompt: "deploy the latest app build",
	description: "a long deploy command (more than 3 lines, collapsed) that parks on an approval",
	async run(x) {
		await x.say("Deploying the latest build on web-1.");
		const c = await x.call("bash", { host: "web-1", command: SCRIPT_CMD });
		x.commit();
		const d = await x.approval(c, prodWrite, 30 * 60_000, "approval", undefined, undefined, SCRIPT);
		await x.tool(c, { output: d === "deny" ? "Denied by owner." : "ok\ndone 1767225600\n", isError: d === "deny", exitCode: d === "deny" ? undefined : 0, verdict: prodWrite, approval: { decision: d === "expired" ? "deny" : d, at: Date.now() } });
		x.commit();
	},
};

const python: Scenario = {
	name: "approve-python",
	keywords: ["python check"],
	prompt: "check the health endpoint with a python one-liner on web-1",
	description: "a python3 -c command with a multi-line argument (5 lines, collapsed) that parks on an approval",
	async run(x) {
		await x.say("Checking the health endpoint on web-1.");
		const c = await x.call("bash", { host: "web-1", command: PYTHON_CMD });
		x.commit();
		const d = await x.approval(c, prodWrite, 30 * 60_000, "approval", undefined, undefined, PYTHON);
		await x.tool(c, { output: d === "deny" ? "Denied by owner." : "{'ok': True}\nchecked http://localhost:8080/healthz\n", isError: d === "deny", exitCode: d === "deny" ? undefined : 0, verdict: prodWrite, approval: { decision: d === "expired" ? "deny" : d, at: Date.now() } });
		x.commit();
	},
};

const batchLong: Scenario = {
	name: "approve-batch-long",
	keywords: ["batch long"],
	prompt: "restart and verify the app on web-1",
	description: "three parked calls on one host, two of them long commands (a batch card with a per-row toggle)",
	async run(x) {
		await x.say("Restarting the app on web-1 and checking it.");
		const a = await x.call("bash", { host: "web-1", command: "systemctl restart app" });
		const b = await x.call("bash", { host: "web-1", command: SCRIPT_CMD });
		const e = await x.call("bash", { host: "web-1", command: PYTHON_CMD });
		x.commit();
		await Promise.all([a, b, e].map(async (c) => {
			const d = await x.approval(c, prodWrite, 30 * 60_000, "approval", undefined, undefined, c === b ? SCRIPT : c === e ? PYTHON : undefined);
			await x.tool(c, { output: d === "deny" ? "Denied by owner." : "ok\n", isError: d === "deny", exitCode: d === "deny" ? undefined : 0, verdict: prodWrite, approval: { decision: d === "expired" ? "deny" : d, at: Date.now() } });
		}));
		x.commit();
	},
};

export const APPROVAL_SHELL_SCENARIOS: Scenario[] = [pipeline, script, python, batchLong];
