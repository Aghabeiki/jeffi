/** Seed data for the mock: hosts, conversations, a little history. */
import type { ConversationSummary, HostInfo, Item, Live } from "@jeffi/shared/protocol";

export const MOCK_MODEL = "claude-opus-5-6"; // the default model in mock/models.ts

export function seedHosts(): HostInfo[] {
	return [
		{ name: "web-1", target: "ops@10.0.1.11:22", tier: "prod", tags: ["nginx", "edge"], status: "connected", platform: "linux/amd64", address: "10.0.1.11", port: 22, user: "ops", identity: "none", provenance: "owner-ui", fingerprints: ["SHA256:7tq0mOQ4v1zY1yR3c8bPq2kLx9eHfA6sW5nJdG0uTiE"] },
		{ name: "db-1", notes: "Primary database\nPostgres 16, nightly backup", target: "ops@10.0.1.21:22", tier: "prod", tags: ["postgres"], status: "connected", platform: "linux/amd64", address: "10.0.1.21", port: 22, user: "ops", identity: "vault:ssh-infra", agentKeyReads: true, privilegedUser: "root", provenance: "mcp:cmdb:dev-12" },
		{ name: "stg-api", target: "deploy@10.0.8.5:22", tier: "staging", tags: ["api"], status: "connected", platform: "linux/amd64", address: "10.0.8.5", port: 22, user: "deploy", identity: "none", provenance: "owner-chat" },
		{ name: "lab-pi", target: "pi@192.168.1.40:22", tier: "lab", tags: ["homelab"], status: "unreachable", platform: "linux/arm64", lastError: "connect ETIMEDOUT 192.168.1.40:22", address: "192.168.1.40", port: 22, user: "pi", identity: "none", provenance: "owner-ui" },
		{ name: "new-box", target: "root@192.168.1.77:22", tier: "unclassified", tags: [], status: "untrusted", address: "192.168.1.77", port: 22, user: "root", identity: "none", provenance: "owner-chat" },
	];
}

export interface MockConversation {
	summary: ConversationSummary;
	items: Item[];
	live: Live;
}

export function emptyMockLive(): Live {
	return {
		status: "idle",
		tools: [],
		approvals: [],
		queue: [],
		usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
		model: MOCK_MODEL,
		contextUsed: 0.04,
	};
}

let seq = 1000;
export function nextId(): string {
	seq += 1;
	return `e${String(seq).padStart(7, "0")}`;
}

/** `memberView`: the shared certs chat is mid-run, started by the owner (user 1), to show a member no Stop or steer. */
export function seedConversations(now: number, memberView = false): MockConversation[] {
	const t = (minAgo: number) => now - minAgo * 60_000;
	const conv = (summary: ConversationSummary, items: Item[] = []): MockConversation => ({ summary, items, live: emptyMockLive() });

	const main = conv(
		{ id: "main", kind: "chat", title: "Ops", status: "idle", updatedAt: t(3) },
		[
			{ type: "user", id: nextId(), at: t(9), text: "how full are the disks on the prod boxes?", source: "owner" },
			{
				type: "assistant",
				id: nextId(),
				at: t(9),
				text: "",
				toolCalls: [
					{ callId: "seed-1", name: "bash", arguments: { host: "web-1", command: "df -h / /var" } },
					{ callId: "seed-2", name: "bash", arguments: { host: "db-1", command: "df -h / /var/lib/postgresql" } },
				],
				model: MOCK_MODEL,
			},
			{
				type: "tool_result",
				id: nextId(),
				at: t(9),
				callId: "seed-1",
				name: "bash",
				arguments: { host: "web-1", command: "df -h / /var" },
				host: "web-1",
				output: "Filesystem      Size  Used Avail Use% Mounted on\n/dev/nvme0n1p1   40G   17G   21G  45% /\n/dev/nvme1n1    100G   61G   39G  61% /var",
				isError: false,
				exitCode: 0,
				durationMs: 412,
				verdict: { action: "allow", class: "read", rule: "policy.read", reason: "Read-only command." },
			},
			{
				type: "tool_result",
				id: nextId(),
				at: t(9),
				callId: "seed-2",
				name: "bash",
				arguments: { host: "db-1", command: "df -h / /var/lib/postgresql" },
				host: "db-1",
				output: "Filesystem      Size  Used Avail Use% Mounted on\n/dev/sda1        40G   12G   26G  32% /\n/dev/sdb1       500G  431G   69G  87% /var/lib/postgresql",
				isError: false,
				exitCode: 0,
				durationMs: 388,
				verdict: { action: "allow", class: "read", rule: "policy.read", reason: "Read-only command." },
			},
			{
				type: "assistant",
				id: nextId(),
				at: t(8),
				text: "| host | mount | used | free |\n|---|---|---|---|\n| web-1 | `/` | 45% | 21G |\n| web-1 | `/var` | 61% | 39G |\n| db-1 | `/` | 32% | 26G |\n| **db-1** | **`/var/lib/postgresql`** | **87%** | **69G** |\n\n`db-1`'s data volume is the one to watch — at the last 30 days' growth (~2.1 GB/day) it fills in about **a month**. Options:\n\n1. `VACUUM FULL` the two bloated tables (`events`, `audit_log`) — reclaims ~40 GB but locks them.\n2. Grow the volume to 750 GB (online with LVM).\n\nWant me to check table bloat first?",
				toolCalls: [],
				model: MOCK_MODEL,
			},
		],
	);
	// The total includes 0.012 of sub-agent and tool usage that no model row carries (the card shows it as its own row).
	main.live.usage = { inputTokens: 18_400, outputTokens: 1_250, cacheReadTokens: 12_000, cacheWriteTokens: 2_000, costUsd: 0.083 };
	main.live.contextUsed = 0.12;
	main.live.usageByModel = {
		"anthropic/claude-opus-5-6": { inputTokens: 14_900, outputTokens: 1_100, cacheReadTokens: 12_000, cacheWriteTokens: 2_000, costUsd: 0.058 },
		"anthropic/claude-haiku-5-5": { inputTokens: 3_500, outputTokens: 150, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.013 },
	};

	const latency = conv(
		{ id: "chat-latency", kind: "chat", title: "API latency on the web tier", status: "waiting_approval", updatedAt: t(2) },
		[{ type: "user", id: nextId(), at: t(2), text: "p99 on the api job is 2.4 s since 14:02: find out why.", source: "owner" }],
	);
	const deployFailed = conv(
		{ id: "chat-deploy", kind: "chat", title: "Deploy main → staging", status: "failed", updatedAt: t(40) },
		[{ type: "notice", id: nextId(), at: t(40), level: "error", code: "run_failed", text: "Run failed: provider overloaded (529) after 4 attempts." }],
	);
	const chat2 = conv(
		{ id: "chat-certs", kind: "chat", title: "Renew certs on stg-api", status: memberView ? "running" : "idle", updatedAt: t(60 * 26) },
		[
			{ type: "user", id: nextId(), at: t(60 * 26), text: "renew the letsencrypt certs on stg-api", source: "owner" },
			{ type: "assistant", id: nextId(), at: t(60 * 26), text: "Renewed `api.staging.example.net` — valid until **2027-03-07**. nginx reloaded cleanly.", toolCalls: [], model: MOCK_MODEL },
		],
	);
	// A chat shared with the household: two people talk to the agent, and each message carries its sender.
	const family = conv(
		{ id: "chat-family", kind: "chat", title: "Dinner and lights", status: "idle", updatedAt: t(20), ownerUserId: 2, visibility: "household" },
		[
			{ type: "user", id: nextId(), at: t(24), text: "turn off the kitchen lights", source: "owner", author: { userId: 2, name: "Robin" } },
			{ type: "assistant", id: nextId(), at: t(24), text: "Robin, the kitchen lights are off.", toolCalls: [], model: MOCK_MODEL },
			{ type: "user", id: nextId(), at: t(22), text: "and leave the porch light on, I am back at ten", source: "owner", author: { userId: 1, name: "admin" } },
			{ type: "assistant", id: nextId(), at: t(22), text: "Done: the porch light stays on. I did not touch the kitchen lights again.", toolCalls: [], model: MOCK_MODEL },
		],
	);
	// A chat its person locked so it can't be deleted by mistake (owned by whoever looks: the mock has one person at a time).
	const runbook = conv(
		{ id: "chat-runbook", kind: "chat", title: "Cutover runbook", status: "idle", updatedAt: t(60 * 30), ownerUserId: memberView ? 2 : 1, locked: true },
		[{ type: "user", id: nextId(), at: t(60 * 30), text: "write the db cutover runbook and keep it", source: "owner" }],
	);
	const sub = conv(
		{ id: "sub-logs", kind: "subagent", title: "Scan nginx error logs", status: "idle", updatedAt: t(5), parentId: "main" },
		[
			{ type: "user", id: nextId(), at: t(5), text: "Scan /var/log/nginx/error.log on web-1 for the last hour and summarise upstream errors.", source: "subagent:main" },
			{ type: "assistant", id: nextId(), at: t(5), text: "312 `upstream timed out` errors, all to `10.0.1.31:8080` (api-2), between 14:02 and 14:09.", toolCalls: [], model: MOCK_MODEL },
		],
	);
	if (memberView) chat2.live = { ...emptyMockLive(), status: "running", startedAt: now - 40_000, runOwner: "other" };
	return [main, chat2, family, latency, deployFailed, runbook, sub];
}

/** 600+ items for the performance scenario (and `?seed=long`). */
export function longTranscript(now: number, count = 620): Item[] {
	const items: Item[] = [];
	const hosts = ["web-1", "db-1", "stg-api"];
	for (let i = 0; items.length < count; i++) {
		const at = now - (count - items.length) * 20_000;
		const host = hosts[i % hosts.length]!;
		items.push({ type: "user", id: nextId(), at, text: `check #${i}: is ${host} healthy?`, source: "owner" });
		const callId = `long-${i}`;
		const args = { host, command: i % 2 ? "uptime && free -m" : "systemctl --failed --no-pager" };
		items.push({ type: "assistant", id: nextId(), at, text: "", toolCalls: [{ callId, name: "bash", arguments: args }], model: MOCK_MODEL });
		items.push({
			type: "tool_result",
			id: nextId(),
			at,
			callId,
			name: "bash",
			arguments: args,
			host,
			output:
				i % 2
					? ` 14:${String(i % 60).padStart(2, "0")}:01 up 41 days,  3:12,  1 user,  load average: 0.${i % 9}1, 0.33, 0.28\n               total        used        free      shared  buff/cache   available\nMem:            7951        3120         802         112        4028        4410\nSwap:           2047          10        2037`
					: "  UNIT LOAD ACTIVE SUB DESCRIPTION\n0 loaded units listed.",
			isError: false,
			exitCode: 0,
			durationMs: 200 + ((i * 37) % 600),
		});
		items.push({
			type: "assistant",
			id: nextId(),
			at,
			text: i % 7 === 3 ? `**${host}** looks fine, but load crept up to 0.${i % 9}1 — still well below the 4 cores. Nothing to do.` : `${host} is healthy: no failed units, memory and load normal.`,
			toolCalls: [],
			model: MOCK_MODEL,
		});
	}
	// A closing answer without tools: it makes the last snapshot page (120 items) start on a tool result, whose call
	// lies on the previous page (the shape that used to stop the scroll-up paging).
	items.push({ type: "user", id: nextId(), at: now, text: "Thanks, anything else I should look at?", source: "owner" });
	items.push({ type: "assistant", id: nextId(), at: now, text: "No, all three hosts are healthy.", toolCalls: [], model: MOCK_MODEL });
	return items;
}


/** `?seed=copy`, `copy-busy` and `copy-fails` (fork and rewind): a chat with a few typed requests whose actions are done. */
export function copyChat(now: number, ownerUserId: number, busy: boolean): MockConversation {
	const at = (min: number) => now - min * 60_000;
	const say = (min: number, text: string): Item => ({ type: "assistant", id: nextId(), at: at(min), text, toolCalls: [], model: MOCK_MODEL });
	const ask = (min: number, text: string): Item => ({ type: "user", id: nextId(), at: at(min), text, source: "owner" });
	return {
		summary: { id: "chat-evening", kind: "chat", title: "Evening lights", status: busy ? "running" : "idle", updatedAt: at(4), ownerUserId },
		items: [
			ask(18, "which lights are still on downstairs?"),
			say(18, "Three: **kitchen**, **hallway** and the **reading lamp** in the living room."),
			ask(12, "turn off the kitchen and the hallway"),
			say(12, "Both are off. The reading lamp is still on at 40%."),
			ask(4, "make a scene “Evening” with the reading lamp at 40%, the hallway at 10% and everything else off, and start it every day at sunset"),
			say(4, "Done. The scene **Evening** is saved and an automation starts it at sunset. Today that is at 16:21."),
		],
		live: { ...emptyMockLive(), contextUsed: 0.09, ...(busy ? { status: "running" as const, startedAt: now - 12_000 } : {}) },
	};
}
