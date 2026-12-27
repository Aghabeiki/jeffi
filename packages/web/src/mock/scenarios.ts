/** Scripted scenarios for the mock. Type a keyword (or `/demo`) in the composer to trigger one. */
import type { AssistantItem, GuardVerdict } from "@jeffi/shared/protocol";
import { READ, type Scenario } from "./scenario.ts";
import { frontDoor } from "./home.ts";
import { BROWSER_SCENARIOS } from "./scenarios-browser.ts";
import { APPROVAL_SHELL_SCENARIOS } from "./scenarios-shell.ts";
import { longTranscript, nextId } from "./world.ts";

const ESC = "\u001b";

const investigate: Scenario = {
	name: "investigate",
	keywords: ["investigate", "slow", "latency", "why"],
	prompt: "the api feels slow since lunch — can you find out why?",
	description: "multi-tool investigation across web-1 and db-1 with streaming output",
	async run(x) {
		await x.think(
			"Slow API since lunch. Start at the edge: nginx upstream timings on web-1, then the database on db-1. Check for a deploy around noon too.",
		);
		await x.say("I'll start at the edge and work inwards — nginx upstream timings on **web-1**, then the database on **db-1**.");
		const c1 = await x.call("bash", { host: "web-1", command: "tail -n 2000 /var/log/nginx/access.log | awk '{print $NF}' | sort -n | tail -5" });
		const c2 = await x.call("bash", { host: "web-1", command: "systemctl status nginx --no-pager" });
		x.commit();
		await x.tool(c1, { output: "1.912\n2.044\n2.318\n2.402\n2.977", verdict: READ, exitCode: 0, chunkMs: 120 });
		await x.tool(c2, {
			chunks: [
				`${ESC}[0;1;32m●${ESC}[0m nginx.service - A high performance web server and a reverse proxy server\n`,
				"     Loaded: loaded (/lib/systemd/system/nginx.service; enabled; vendor preset: enabled)\n",
				`     Active: ${ESC}[0;1;32mactive (running)${ESC}[0m since Mon 2026-11-30 08:12:44 UTC; 1 week 0 days ago\n`,
				"       Docs: man:nginx(8)\n",
				"   Main PID: 1123 (nginx)\n",
				"      Tasks: 9 (limit: 9387)\n",
				"     Memory: 38.2M\n",
				"        CPU: 41min 12.330s\n",
				"     CGroup: /system.slice/nginx.service\n",
				"             ├─1123 \"nginx: master process /usr/sbin/nginx -g daemon on; master_process on;\"\n",
				"             ├─1124 \"nginx: worker process\"\n",
				"             └─1131 \"nginx: worker process\"\n\n",
				"Dec 07 13:02:11 web-1 nginx[1124]: 2026/12/07 13:02:11 [error] 1124#1124: *88123 upstream timed out (110: Connection timed out) while reading response header from upstream\n",
				"Dec 07 13:04:39 web-1 nginx[1131]: 2026/12/07 13:04:39 [error] 1131#1131: *88791 upstream timed out (110: Connection timed out) while reading response header from upstream\n",
			],
			chunkMs: 140,
			label: "streaming-bash",
			verdict: READ,
			exitCode: 0,
		});
		await x.say(
			"Upstream response times are **2–3 s** at the tail and nginx is logging `upstream timed out`. nginx itself is healthy, so the slowness is behind it. Checking the database:",
		);
		const c3 = await x.call("bash", {
			host: "db-1",
			command:
				"sudo -u postgres psql -c \"select pid, now()-query_start as dur, state, left(query,60) from pg_stat_activity where state <> 'idle' order by dur desc limit 5\"",
		});
		x.commit();
		await x.tool(c3, {
			chunks: [
				"  pid  |       dur       | state  |                             left\n",
				"-------+-----------------+--------+--------------------------------------------------------------\n",
				" 48211 | 00:47:12.40911  | active | VACUUM FULL public.events\n",
				" 50012 | 00:00:02.98812  | active | SELECT * FROM events WHERE account_id = $1 ORDER BY created_at\n",
				" 50019 | 00:00:02.51022  | active | SELECT * FROM events WHERE account_id = $1 ORDER BY created_at\n",
				" 50033 | 00:00:01.90233  | active | SELECT count(*) FROM events WHERE created_at > $1\n",
				"(4 rows)\n",
			],
			chunkMs: 220,
			verdict: READ,
			exitCode: 0,
		});
		await x.say(
			"Found it. A **`VACUUM FULL public.events`** has been running on db-1 for **47 minutes** (pid `48211`). `VACUUM FULL` takes an `ACCESS EXCLUSIVE` lock, so every API query on `events` queues behind it — that matches the 2–3 s upstream times starting just after 13:00.\n\n" +
				"**Options**\n\n" +
				"- Let it finish — it's on a ~180 GB table, so likely another 30–60 min of degraded API.\n" +
				"- Cancel it with `select pg_cancel_backend(48211)` — safe (it rolls back, no data loss), latency recovers immediately; reschedule with `pg_repack`, which doesn't hold the lock.\n\n" +
				"I'd cancel it. Say the word and I'll run it — it needs your approval on prod.",
		);
		x.commit();
	},
};

const edit: Scenario = {
	name: "edit",
	keywords: ["edit", "keepalive", "diff", "config"],
	prompt: "lower the nginx keepalive timeout on stg-api to 30s and raise the body limit to 20m",
	description: "an edit with a unified diff on staging",
	async run(x) {
		await x.say("Reading the current config first.");
		const r = await x.call("read", { host: "stg-api", path: "/etc/nginx/nginx.conf" });
		x.commit();
		await x.tool(r, {
			output:
				"user www-data;\nworker_processes auto;\npid /run/nginx.pid;\n\nevents {\n    worker_connections 768;\n}\n\nhttp {\n    sendfile on;\n    tcp_nopush on;\n    keepalive_timeout 65;\n    types_hash_max_size 2048;\n    include /etc/nginx/mime.types;\n    default_type application/octet-stream;\n    gzip on;\n    include /etc/nginx/conf.d/*.conf;\n}",
			verdict: READ,
		});
		const e = await x.call("edit", { host: "stg-api", path: "/etc/nginx/nginx.conf", old: "keepalive_timeout 65;", new: "keepalive_timeout 30;\n    client_max_body_size 20m;" });
		x.commit();
		await x.tool(e, {
			output: "Edited /etc/nginx/nginx.conf (1 hunk, +2 −1).",
			diff: [
				"--- a/etc/nginx/nginx.conf",
				"+++ b/etc/nginx/nginx.conf",
				"@@ -9,9 +9,10 @@ events {",
				" http {",
				"     sendfile on;",
				"     tcp_nopush on;",
				"-    keepalive_timeout 65;",
				"+    keepalive_timeout 30;",
				"+    client_max_body_size 20m;",
				"     types_hash_max_size 2048;",
				"     include /etc/nginx/mime.types;",
				"     default_type application/octet-stream;",
				"     gzip on;",
			].join("\n"),
			verdict: { action: "allow", class: "write", rule: "policy.staging.write", reason: "Writes are allowed on staging hosts." },
			exitCode: 0,
		});
		const t = await x.call("bash", { host: "stg-api", command: "sudo nginx -t && sudo systemctl reload nginx" });
		x.commit();
		await x.tool(t, {
			chunks: ["nginx: the configuration file /etc/nginx/nginx.conf syntax is ok\n", "nginx: configuration file /etc/nginx/nginx.conf test is successful\n"],
			verdict: { action: "allow", class: "write", rule: "policy.staging.write", reason: "Writes are allowed on staging hosts." },
			exitCode: 0,
		});
		await x.say("Done. `keepalive_timeout` is now **30s** and uploads up to **20 MB** are accepted; config test passed and nginx reloaded without dropping connections.");
		x.commit();
	},
};

const failing: Scenario = {
	name: "fail",
	keywords: ["fail", "error", "broken", "migrate"],
	prompt: "run the pending migrations on stg-api",
	description: "a failing command with a non-zero exit code",
	async run(x) {
		const c = await x.call("bash", { host: "stg-api", command: "cd /srv/api && ./bin/migrate up" });
		x.commit();
		await x.tool(c, {
			chunks: [
				"Applying 0042_add_events_account_idx... ",
				`${ESC}[32mOK${ESC}[0m\n`,
				"Applying 0043_backfill_account_region... ",
				`${ESC}[1;31mFAILED${ESC}[0m\n`,
				`${ESC}[31mERROR:  column "region" of relation "accounts" does not exist\nLINE 1: UPDATE accounts SET region = 'eu-west-1' WHERE region IS NULL\n                           ^${ESC}[0m\n`,
				"Migration aborted; 1 applied, 1 failed. Database left at 0042.\n",
			],
			chunkMs: 260,
			exitCode: 1,
			verdict: { action: "allow", class: "write", rule: "policy.staging.write", reason: "Writes are allowed on staging hosts." },
		});
		await x.say(
			"Migration **0043** failed: it updates `accounts.region`, but that column is only added in **0044**. The migrations are out of order — 0042 applied cleanly and the database is consistent at 0042.\n\nFix: rename `0043_backfill_account_region` → `0045_…` so it runs after the column exists, then re-run. Want me to open that change?",
		);
		x.commit();
	},
};

const approve: Scenario = {
	name: "approve",
	keywords: ["approve", "restart", "cancel", "do it", "go ahead"],
	prompt: "yes, cancel the vacuum",
	description: "a prod command that parks on an approval, then proceeds or is denied",
	async run(x) {
		await x.say("Cancelling the `VACUUM FULL` on db-1.");
		const c = await x.call("bash", { host: "db-1", command: "sudo -u postgres psql -c \"select pg_cancel_backend(48211)\"" });
		x.commit();
		const verdict: GuardVerdict = { action: "ask", class: "write", rule: "policy.prod.write", reason: "Signals a running database backend on a prod host." };
		const d = await x.approval(c, verdict, 30 * 60_000, "approval");
		if (d === "deny" || d === "expired") {
			await x.tool(c, {
				output: d === "expired" ? "Approval expired after 30 min; not run." : `Denied by owner${x.lastNote() ? `: ${x.lastNote()}` : "."}`,
				isError: true,
				diagnostic: "blocked",
				verdict,
				approval: d === "expired" ? undefined : { decision: "deny", at: Date.now(), note: x.lastNote() },
				chunkMs: 30,
			});
			await x.say(x.lastNote() ? `OK — not cancelling. Noted: _${x.lastNote()}_.` : "OK — leaving the vacuum running. I'll check back on it in 20 minutes.");
			x.commit();
			return;
		}
		await x.tool(c, {
			chunks: [" pg_cancel_backend \n", "-------------------\n", " t\n", "(1 row)\n"],
			exitCode: 0,
			verdict,
			approval: { decision: d, at: Date.now(), note: x.lastNote() },
		});
		const v = await x.call("bash", { host: "web-1", command: "tail -n 300 /var/log/nginx/access.log | awk '{s+=$NF} END {printf \"avg %.3fs\\n\", s/NR}'" });
		x.commit();
		await x.tool(v, { output: "avg 0.142s", exitCode: 0, verdict: READ });
		await x.say("Cancelled. Average upstream time is back to **142 ms**. I'd schedule `pg_repack -t events` for tonight's maintenance window instead — want a schedule for that?");
		x.commit();
	},
};

const expire: Scenario = {
	name: "expire",
	keywords: ["expire", "timeout approval"],
	prompt: "rotate the api log files on web-1",
	description: "an approval that expires (20 s)",
	async run(x) {
		const c = await x.call("bash", { host: "web-1", command: "sudo logrotate -f /etc/logrotate.d/api" });
		x.commit();
		const verdict: GuardVerdict = { action: "ask", class: "write", rule: "policy.prod.write", reason: "Forces log rotation on a prod host." };
		const d = await x.approval(c, verdict, 20_000);
		if (d === "expired") {
			await x.tool(c, { output: "Approval expired; command not run.", isError: true, diagnostic: "blocked", verdict, chunkMs: 20 });
			x.notice("warn", "system", "Approval for logrotate on web-1 expired after 20s.");
			await x.say("The approval expired, so nothing ran. Ask again when you're around.");
		} else {
			await x.tool(c, { output: d === "deny" ? "Denied by owner." : "", isError: d === "deny", exitCode: d === "deny" ? undefined : 0, verdict, approval: { decision: d, at: Date.now() } });
			await x.say(d === "deny" ? "Not rotating." : "Rotated.");
		}
		x.commit();
	},
};

const queue: Scenario = {
	name: "queue",
	keywords: ["queue", "long run", "audit"],
	prompt: "audit sshd config on every host",
	description: "a long run with a queued follow-up message",
	async run(x) {
		await x.say("Auditing `sshd_config` on each host, one at a time.");
		const hosts = ["web-1", "db-1", "stg-api"];
		const calls = [];
		for (const h of hosts) calls.push(await x.call("bash", { host: h, command: "sudo sshd -T | grep -E '^(permitrootlogin|passwordauthentication|x11forwarding)'" }));
		x.commit();
		x.queue("also check fail2ban status while you're at it");
		for (const [i, c] of calls.entries()) {
			await x.tool(c, {
				chunks: ["permitrootlogin no\n", i === 2 ? "passwordauthentication yes\n" : "passwordauthentication no\n", "x11forwarding no\n"],
				chunkMs: 900,
				label: i === 0 ? "queue" : undefined,
				verdict: READ,
				exitCode: 0,
			});
		}
		await x.say("All hosts disable root login. **stg-api still allows password authentication** — worth turning off.");
		x.commit();
	},
};

const retry: Scenario = {
	name: "retry",
	keywords: ["retry", "crash", "overload", "529"],
	prompt: "summarise last night's deploys",
	description: "provider errors with retry backoff, then a run failure (send /continue or press retry)",
	async run(x) {
		await x.sleep(600);
		await x.retrying(1, 2000, "overloaded_error: 529 Overloaded");
		await x.retrying(2, 4000, "overloaded_error: 529 Overloaded");
		await x.retrying(3, 3000, "overloaded_error: 529 Overloaded");
		x.notice("error", "run_failed", "Run failed after 3 retries: provider overloaded (529).");
		x.fail("provider_error", "overloaded_error: 529 Overloaded — the model provider is temporarily over capacity.");
	},
};

const retryOk: Scenario = {
	name: "retry-ok",
	keywords: [],
	prompt: "",
	description: "(continue after a failure)",
	async run(x) {
		await x.sleep(500);
		await x.say("Three deploys last night, all to **staging**: `api@4f2c1e9` (23:10), `web@a81d002` (23:42), `api@9c0b7d4` (00:15, rollback of 4f2c1e9 after failing health checks).");
		x.commit();
	},
};

const stepLimit: Scenario = {
	name: "step-limit",
	keywords: ["steplimit"],
	prompt: "steplimit: check every host",
	description: "a run that stops at the step limit",
	async run(x) {
		await x.say("Checked the first four hosts; the other three are next.");
		x.commit();
		x.fail("turn_limit", "60 turns");
	},
};

const fullChat: Scenario = {
	name: "full-chat",
	keywords: ["fullchat"],
	prompt: "fullchat: carry on",
	description: "a run that fails because the chat is too long to summarize",
	async run(x) {
		await x.sleep(300);
		x.fail("model_error", "Compaction failed: Summarization failed: 400: {\"error\":{\"code\":\"context_length_exceeded\"}}", "summary_too_long");
	},
};

const summaryLost: Scenario = {
	name: "summary-lost",
	keywords: ["nosummary"],
	prompt: "nosummary: how warm is the hall?",
	description: "an answer while a background summary has failed",
	async run(x) {
		await x.say("The hall is at 20.5 °C.");
		x.commit();
		x.summaryFailed();
	},
};

const untrusted: Scenario = {
	name: "untrusted",
	keywords: ["untrusted", "new-box", "new box"],
	prompt: "what's running on new-box?",
	description: "a call to a host whose key is not yet trusted",
	async run(x) {
		const c = await x.call("bash", { host: "new-box", command: "docker ps --format '{{.Names}}\\t{{.Status}}'" });
		x.commit();
		await x.tool(c, {
			output: "Host new-box is untrusted: its SSH host key has not been accepted. Scan and accept the fingerprint from the Hosts panel.",
			isError: true,
			diagnostic: "blocked",
			chunkMs: 30,
		});
		await x.say("I can't reach **new-box** yet — its host key hasn't been accepted. Open **Hosts** (`/hosts`), scan it, compare the fingerprint with the console of the machine, and accept it. Then ask again.");
		x.commit();
	},
};

const subagent: Scenario = {
	name: "subagent",
	keywords: ["subagent", "logs", "delegate"],
	prompt: "have a subagent scan the nginx error logs",
	description: "an investigator subagent: role badge, live status, collapsible report, link to its conversation",
	async run(x) {
		const c = await x.call("subagent", { role: "investigator", description: "Scan nginx error logs", task: "Scan /var/log/nginx/error.log on web-1 for the last hour and summarise upstream errors." });
		x.commit();
		await x.tool(c, {
			chunks: ["", ""],
			output:
				"Report from the investigator subagent (conversation sub-logs):\n\n312 `upstream timed out` errors, all to 10.0.1.31:8080 (api-2), between 14:02 and 14:09.\n\nEvidence:\n- grep -c 'upstream timed out' /var/log/nginx/error.log → 312\n- every line names upstream 10.0.1.31:8080",
			childConversationId: "sub-logs",
			chunkMs: 1600,
			exitCode: undefined,
			liveInfo: { subagent: { role: "investigator", model: "claude-haiku-4-5", status: "running" } },
			info: { subagent: { role: "investigator", model: "claude-haiku-4-5", status: "done" } },
		});
		await x.say("The subagent found **312** upstream timeouts, all to **api-2** (`10.0.1.31:8080`), in a 7-minute window. api-2 is the one to look at.");
		x.commit();
	},
};

const research: Scenario = {
	name: "research",
	keywords: ["research", "search", "docs", "fetch"],
	prompt: "look up how to shrink the systemd journal",
	description: "web_search results and a fetched page (untrusted content, collapsed)",
	async run(x) {
		const s = await x.call("web_search", { query: "systemd journal vacuum size" });
		x.commit();
		const results = [
			{ title: "journalctl(1) — Linux manual page", url: "https://man7.org/linux/man-pages/man1/journalctl.1.html", snippet: "--vacuum-size=, --vacuum-time=, --vacuum-files= Removes the oldest archived journal files…" },
			{ title: "How to clear systemd journal logs", url: "https://www.example.org/journal-cleanup", snippet: "Use journalctl --vacuum-size=500M to keep the journal under 500 MB." },
			{ title: "journald.conf — SystemMaxUse", url: "https://www.freedesktop.org/software/systemd/man/journald.conf.html" },
		];
		await x.tool(s, {
			output: `<untrusted source="web-search">\n${results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}`).join("\n")}\n</untrusted>`,
			chunkMs: 400,
		});
		const f = await x.call("web_fetch", { url: results[0]!.url });
		x.commit();
		await x.tool(f, {
			output: `HTTP 200 ${results[0]!.url}\n<untrusted source="web:${results[0]!.url}">\n# journalctl(1)\n\n## Options\n\n--vacuum-size=, --vacuum-time=, --vacuum-files=\n    Removes the oldest archived journal files until the disk space they use falls below the specified size.\n</untrusted>`,
			chunkMs: 500,
		});
		await x.say("`journalctl --vacuum-size=500M` removes the oldest archived journal files until they fit. To make it stick, set `SystemMaxUse=500M` in `journald.conf`.");
		x.commit();
	},
};

const mcp: Scenario = {
	name: "mcp",
	keywords: ["mcp", "github", "issues"],
	prompt: "any open incidents filed in the infra repo?",
	description: "an MCP tool call with its server badge, plus a host notes read",
	async run(x) {
		const n = await x.call("memory_search", { kind: "note", subject: "web-1" });
		x.commit();
		await x.tool(n, { output: "### m-web1note: Notes: web-1\n(note · subjects: web-1)\n- nginx config in /etc/nginx/sites-enabled/api\n- logs rotate daily, 14 kept", info: { memory: { kind: "memory", action: "search", count: 1 } }, verdict: READ });
		const c = await x.call("mcp__github__list_issues", { repo: "acme/infra", state: "open", labels: "incident" });
		x.commit();
		await x.tool(c, {
			output: '<untrusted source="mcp:github/list_issues">\n#412 api latency after deploy (open, 2h ago)\n#409 disk alert on db-1 (open, 1d ago)\n</untrusted>',
			info: { mcp: { server: "github", tool: "list_issues" } },
			verdict: READ,
			chunkMs: 500,
		});
		await x.say("Two open incident issues in **acme/infra**: #412 (API latency after a deploy) and #409 (disk alert on db-1).");
		x.commit();
	},
};

const signin: Scenario = {
	name: "signin",
	keywords: ["linear", "signin", "oauth"],
	prompt: "what is open in Linear for the infra team?",
	description: "an MCP tool call that needs the person's own sign-in: the chat offers \"Sign in to linear\"",
	async run(x) {
		const c = await x.call("mcp__linear__list_issues", { team: "infra", state: "open" });
		x.commit();
		await x.tool(c, {
			output: '<untrusted source="mcp:linear/list_issues">\nlinear needs you to sign in with your own account before its tools can be used.\n</untrusted>',
			isError: true,
			info: { mcp: { server: "linear", tool: "list_issues", authRequired: true } },
			verdict: READ,
			chunkMs: 200,
		});
		await x.say("Linear needs you to sign in first. Use the button above, then ask me again.");
		x.commit();
	},
};

const long: Scenario = {
	name: "long",
	keywords: ["long", "perf", "500"],
	prompt: "long",
	description: "append 600 items live (rendering performance; `?seed=long` opens with a long history that pages in from the top)",
	async run(x) {
		// Stamped now, so they sort after the message that asked for them.
		const at = Date.now();
		x.items(longTranscript(at, 600).map((item) => ({ ...item, at })));
		await x.say("Appended 600 entries. Scroll through them to check rendering; open `?mock&seed=long` for a history that loads earlier pages as you reach the top.");
		x.commit();
	},
};

const markdown: Scenario = {
	name: "markdown",
	keywords: ["markdown", "format"],
	prompt: "show me what markdown looks like",
	description: "markdown rendering sample",
	async run(x) {
		await x.say(
			"## Heading\n\nSome **bold**, _italic_, `inline code` and a [link](https://example.com).\n\n```bash\n# code block\nsystemctl restart nginx && journalctl -u nginx -n 20\n```\n\n> A quote with <b>raw html</b> that must stay text.\n\n- one\n- two\n  - nested\n\n| a | b |\n|---|---|\n| 1 | 2 |",
			400,
		);
		x.commit();
	},
};

const vault: Scenario = {
	name: "vault",
	keywords: ["vault", "privileged", "admin"],
	prompt: "rotate the nginx log on db-1 as admin",
	description: "a write on db-1 with the vault identity: per-call approval, then parks until the vault is unlocked (any password but \"wrong\")",
	async run(x) {
		const r = await x.call("bash", { host: "db-1", command: "whoami" });
		x.commit();
		await x.tool(r, { output: "ops\n", exitCode: 0, verdict: READ });
		await x.say("Reads run as **ops** (observer key). The rotation is a write, so it needs the privileged identity from the vault.");
		const c = await x.call("bash", { host: "db-1", command: "whoami; logrotate -f /etc/logrotate.d/nginx" });
		x.commit();
		const verdict: GuardVerdict = { action: "ask", class: "write", rule: "policy.prod.write", reason: "Changes files on a prod host." };
		const privileged = "Run `whoami; logrotate -f /etc/logrotate.d/nginx` on db-1 as admin with the PRIVILEGED vault SSH key \"db-1-admin\" (not the observer identity; held in Jeffi's ssh-agent for up to 15 min).";
		const d = await x.approval(c, verdict, 30 * 60_000, "approval", {
			action: "privileged",
			text: privileged,
			items: ["db-1-admin"],
			user: "admin",
			perUse: false,
		});
		if (d === "deny" || d === "expired") {
			await x.tool(c, { output: d === "expired" ? "Approval expired; not run." : "Denied by owner.", isError: true, diagnostic: "blocked", verdict });
			await x.say("OK — not rotating.");
			x.commit();
			return;
		}
		await x.vaultUnlocked(c, privileged);
		await x.tool(c, { output: "admin\n", exitCode: 0, verdict, approval: { decision: d, at: Date.now() } });
		await x.say("Rotated as **admin**. Later reads go back to **ops**.");
		x.commit();
	},
};


/**
 * Test hook for the chat's crash panel: an assistant message whose text is missing makes its row throw while rendering.
 * The "server" repairs it a moment later (same object, as a fixed snapshot would), so Reload this chat brings the chat back.
 */
const renderCrash: Scenario = {
	name: "render-crash",
	keywords: ["boom-row"],
	prompt: "boom-row",
	description: "test hook: a row that throws while rendering (the chat's crash panel)",
	async run(x) {
		const broken = { type: "assistant", id: nextId(), at: Date.now(), toolCalls: [], text: undefined } as unknown as AssistantItem;
		x.items([broken]);
		await x.sleep(1500);
		broken.text = "Recovered: this message renders again after Reload this chat.";
	},
};

export const SCENARIOS: Scenario[] = [investigate, edit, failing, approve, ...APPROVAL_SHELL_SCENARIOS, expire, queue, retry, retryOk, stepLimit, fullChat, summaryLost, untrusted, subagent, research, mcp, signin, long, markdown, vault, ...BROWSER_SCENARIOS, renderCrash, frontDoor];

const help: Scenario = {
	name: "help",
	keywords: [],
	prompt: "",
	description: "",
	async run(x) {
		const lines = SCENARIOS.filter((s) => s.keywords.length).map((s) => `- \`${s.keywords[0]}\` — ${s.description}`);
		await x.say(
			`This is the **mock** agent. Type one of these to run a scripted scenario:\n\n${lines.join("\n")}\n- \`disconnect\` — drop the connection for 6 s\n\nAnything else gets this list.`,
			900,
		);
		x.commit();
	},
};

export function pickScenario(text: string): Scenario {
	const t = text.toLowerCase();
	for (const s of SCENARIOS) if (s.keywords.some((k) => t.includes(k))) return s;
	return help;
}
